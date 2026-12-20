import type { FastifyPluginAsync } from 'fastify';
import { decryptSecret, isEncryptedSecret } from '../lib/crypto.js';

const EMBEDDING_DIMENSIONS = 768;
const RRF_K = 60;
const SERVICE_MATCH_BOOST = 0.005;

interface SearchQuery {
    q?: string;
    service?: string;
    limit?: string;
}

interface VectorSearchRow {
    id: string;
    external_id: string;
    title: string;
    service_name: string | null;
    file_path: string | null;
    content: string;
    vector_score: number | string;
}

interface FtsSearchRow {
    id: string;
    external_id: string;
    title: string;
    service_name: string | null;
    file_path: string | null;
    content: string;
    fts_score: number | string;
}

function validateVector(values: unknown): number[] {
    if (!Array.isArray(values) || values.length !== EMBEDDING_DIMENSIONS) {
        throw new Error(
            `Expected ${EMBEDDING_DIMENSIONS}-dimensional embedding, got ${
                Array.isArray(values) ? values.length : typeof values
            }`
        );
    }

    let sumSquares = 0;
    const out: number[] = new Array(EMBEDDING_DIMENSIONS);
    for (let i = 0; i < EMBEDDING_DIMENSIONS; i++) {
        const val = values[i];
        if (typeof val !== 'number' || !Number.isFinite(val)) {
            throw new Error(`Invalid embedding value at index ${i}`);
        }
        out[i] = val;
        sumSquares += val * val;
    }

    if (sumSquares <= 1e-12) {
        throw new Error('All-zero embedding vector is not allowed');
    }

    return out;
}

async function generateQueryEmbedding(apiKey: string, queryText: string): Promise<string> {
    const response = await fetch(
        'https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-001:embedContent',
        {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'x-goog-api-key': apiKey,
            },
            body: JSON.stringify({
                model: 'models/gemini-embedding-001',
                content: { parts: [{ text: queryText }] },
                taskType: 'RETRIEVAL_QUERY',
                outputDimensionality: EMBEDDING_DIMENSIONS,
            }),
            signal: AbortSignal.timeout(15_000),
        }
    );

    if (!response.ok) {
        const body = await response.text().catch(() => '');
        throw new Error(`Gemini embedContent failed (${response.status}): ${body.slice(0, 200)}`);
    }

    const payload = (await response.json()) as { embedding?: { values?: unknown } };
    const validated = validateVector(payload.embedding?.values);
    return `[${validated.join(',')}]`;
}

const runbooksRoutes: FastifyPluginAsync = async (fastify) => {
    fastify.get(
        '/runbooks/search',
        {
            preHandler: [fastify.authenticate],
            schema: {
                description:
                    'Searches organization-scoped runbooks using pgvector semantic similarity and PostgreSQL tsvector full-text search with Reciprocal Rank Fusion (RRF). Falls back to org-scoped tsvector full-text search when no Gemini API key is configured.',
                tags: ['Runbooks'],
                querystring: {
                    type: 'object',
                    properties: {
                        q: { type: 'string', description: 'Search query text' },
                        service: { type: 'string', description: 'Optional service name boost' },
                        limit: { type: 'string', description: 'Max results to return (default: 5, max: 20)' },
                    },
                },
                response: {
                    200: {
                        type: 'object',
                        properties: {
                            success: { type: 'boolean' },
                            mode: { type: 'string', enum: ['hybrid', 'keyword'] },
                            query: { type: 'string' },
                            results: {
                                type: 'array',
                                items: {
                                    type: 'object',
                                    properties: {
                                        id: { type: 'string' },
                                        external_id: { type: 'string' },
                                        title: { type: 'string' },
                                        service_name: { type: 'string', nullable: true },
                                        file_path: { type: 'string', nullable: true },
                                        content: { type: 'string' },
                                        rrf_score: { type: 'number' },
                                        vector_similarity: { type: 'number' },
                                        fts_score: { type: 'number' },
                                    },
                                },
                            },
                        },
                    },
                    401: {
                        type: 'object',
                        properties: { error: { type: 'string' } },
                    },
                    404: {
                        type: 'object',
                        properties: { error: { type: 'string' } },
                    },
                    500: {
                        type: 'object',
                        properties: { error: { type: 'string' } },
                    },
                },
            },
        },
        async (request, reply) => {
            const orgId = request.user.org_id;
            if (!orgId) {
                return reply.status(401).send({
                    error: 'Unauthorized: Active organization is required to search runbooks',
                });
            }

            const queryParams = request.query as SearchQuery;
            const queryText = (queryParams.q ?? '').trim();
            const serviceBoostTarget = queryParams.service?.trim().toLowerCase() || null;
            const parsedLimit = Number.parseInt(queryParams.limit ?? '5', 10);
            const topK = Number.isFinite(parsedLimit)
                ? Math.min(Math.max(parsedLimit, 1), 20)
                : 5;
            const candidateLimit = Math.max(topK * 4, 20);

            if (!queryText) {
                return reply.send({
                    success: true,
                    mode: 'keyword',
                    query: '',
                    results: [],
                });
            }

            try {
                const org = await fastify.prisma.organization.findUnique({
                    where: { id: orgId },
                    select: { id: true, gemini_api_key: true },
                });

                if (!org) {
                    return reply.status(404).send({ error: 'Organization not found' });
                }

                let decryptedGeminiKey: string | null = null;
                if (org.gemini_api_key && isEncryptedSecret(org.gemini_api_key)) {
                    try {
                        decryptedGeminiKey = decryptSecret(org.gemini_api_key);
                    } catch (err) {
                        request.log.warn(
                            { orgId, err },
                            'Failed to decrypt org gemini_api_key; falling back to keyword search'
                        );
                    }
                }

                let vecLiteral: string | null = null;
                if (decryptedGeminiKey) {
                    try {
                        vecLiteral = await generateQueryEmbedding(decryptedGeminiKey, queryText);
                    } catch (err) {
                        request.log.warn(
                            { orgId, err },
                            'Gemini query embedding failed; falling back to org-scoped keyword search'
                        );
                    }
                }

                const vectorRows: VectorSearchRow[] = vecLiteral
                    ? await fastify.prisma.$queryRaw<VectorSearchRow[]>`
                          SELECT id, external_id, title, service_name, file_path, content,
                                 (1 - (embedding <=> ${vecLiteral}::vector(768)))::float8 AS vector_score
                          FROM runbooks
                          WHERE org_id = ${orgId}::uuid
                            AND embedding IS NOT NULL
                          ORDER BY embedding <=> ${vecLiteral}::vector(768) ASC
                          LIMIT ${candidateLimit}
                      `
                    : [];

                let ftsRows: FtsSearchRow[] = [];
                try {
                    ftsRows = await fastify.prisma.$queryRaw<FtsSearchRow[]>`
                        SELECT id, external_id, title, service_name, file_path, content,
                               ts_rank_cd(search_vector, q, 32)::float8 AS fts_score
                        FROM runbooks,
                             websearch_to_tsquery('english', ${queryText}) AS q
                        WHERE org_id = ${orgId}::uuid
                          AND search_vector @@ q
                        ORDER BY fts_score DESC
                        LIMIT ${candidateLimit}
                    `;
                } catch {
                    ftsRows = [];
                }

                if (ftsRows.length === 0) {
                    ftsRows = await fastify.prisma.$queryRaw<FtsSearchRow[]>`
                        SELECT id, external_id, title, service_name, file_path, content,
                               ts_rank_cd(search_vector, q, 32)::float8 AS fts_score
                        FROM runbooks,
                             plainto_tsquery('english', ${queryText}) AS q
                        WHERE org_id = ${orgId}::uuid
                          AND search_vector @@ q
                        ORDER BY fts_score DESC
                        LIMIT ${candidateLimit}
                    `;
                }

                interface MergedRow {
                    id: string;
                    external_id: string;
                    title: string;
                    service_name: string | null;
                    file_path: string | null;
                    content: string;
                    vectorRank?: number;
                    ftsRank?: number;
                    vector_similarity: number;
                    fts_score: number;
                }

                const merged = new Map<string, MergedRow>();

                vectorRows.forEach((row, idx) => {
                    merged.set(row.id, {
                        id: row.id,
                        external_id: row.external_id,
                        title: row.title,
                        service_name: row.service_name,
                        file_path: row.file_path,
                        content: row.content,
                        vectorRank: idx + 1,
                        vector_similarity: Number(row.vector_score) || 0,
                        fts_score: 0,
                    });
                });

                ftsRows.forEach((row, idx) => {
                    const ftsScore = Number(row.fts_score) || 0;
                    const existing = merged.get(row.id);
                    if (existing) {
                        existing.ftsRank = idx + 1;
                        existing.fts_score = ftsScore;
                    } else {
                        merged.set(row.id, {
                            id: row.id,
                            external_id: row.external_id,
                            title: row.title,
                            service_name: row.service_name,
                            file_path: row.file_path,
                            content: row.content,
                            ftsRank: idx + 1,
                            vector_similarity: 0,
                            fts_score: ftsScore,
                        });
                    }
                });

                const results = Array.from(merged.values()).map((entry) => {
                    const vPart = entry.vectorRank !== undefined ? 1 / (RRF_K + entry.vectorRank) : 0;
                    const fPart = entry.ftsRank !== undefined ? 1 / (RRF_K + entry.ftsRank) : 0;
                    const boost =
                        serviceBoostTarget &&
                        entry.service_name &&
                        entry.service_name.toLowerCase() === serviceBoostTarget
                            ? SERVICE_MATCH_BOOST
                            : 0;
                    const rrf_score = vPart + fPart + boost;

                    return {
                        id: entry.id,
                        external_id: entry.external_id,
                        title: entry.title,
                        service_name: entry.service_name,
                        file_path: entry.file_path,
                        content: entry.content,
                        rrf_score,
                        vector_similarity: entry.vector_similarity,
                        fts_score: entry.fts_score,
                    };
                });

                results.sort((a, b) => {
                    if (b.rrf_score !== a.rrf_score) return b.rrf_score - a.rrf_score;
                    if (b.vector_similarity !== a.vector_similarity) {
                        return b.vector_similarity - a.vector_similarity;
                    }
                    if (b.fts_score !== a.fts_score) return b.fts_score - a.fts_score;
                    return a.external_id.localeCompare(b.external_id);
                });

                return reply.send({
                    success: true,
                    mode: vecLiteral ? 'hybrid' : 'keyword',
                    query: queryText,
                    results: results.slice(0, topK),
                });
            } catch (err) {
                request.log.error(err, 'Failed to search runbooks');
                return reply.status(500).send({ error: 'Internal Server Error' });
            }
        }
    );
};

export default runbooksRoutes;
