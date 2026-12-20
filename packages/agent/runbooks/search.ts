import { logger } from '../../shared/index.js';

const log = logger.child({ context: 'runbooks:search' });

export const EMBEDDING_DIMENSIONS = 768 as const;
const RRF_K = 60;
const SERVICE_MATCH_BOOST = 0.005;

export interface EmbeddingProvider {
    readonly dimensions: 768;
    embedDocument(text: string): Promise<number[]>;
    embedQuery(text: string): Promise<number[]>;
}

export interface Queryable {
    query<T = Record<string, unknown>>(
        sql: string,
        params?: unknown[]
    ): Promise<{ rows: T[] }>;
}

export interface RunbookInput {
    externalId: string;
    title: string;
    serviceName?: string | null;
    filePath?: string | null;
    content: string;
}

export type RunbookSearchMode = 'hybrid' | 'vector' | 'keyword';

export interface IngestRunbooksOptions {
    orgId: string;
    embedder: EmbeddingProvider;
    db?: Queryable;
}

export interface QueryRunbooksOptions {
    orgId: string;
    serviceName?: string | undefined;
    topK?: number | undefined;
    mode?: RunbookSearchMode | undefined;
    embedder?: EmbeddingProvider | undefined;
    db?: Queryable | undefined;
}

export interface RunbookSearchResult {
    id: string;
    externalId: string;
    title: string;
    serviceName: string | null;
    filePath: string | null;
    content: string;
    rrfScore: number;
    vectorSimilarity: number;
    ftsScore: number;
}

export function validateEmbeddingVector(
    values: unknown,
    expectedDimensions = EMBEDDING_DIMENSIONS
): number[] {
    if (!Array.isArray(values) || values.length !== expectedDimensions) {
        throw new Error(
            `Invalid embedding vector: expected ${expectedDimensions} dimensions, got ${
                Array.isArray(values) ? values.length : typeof values
            }`
        );
    }

    let sumSquares = 0;
    const result: number[] = new Array(expectedDimensions);
    for (let i = 0; i < expectedDimensions; i++) {
        const v = values[i];
        if (typeof v !== 'number' || !Number.isFinite(v)) {
            throw new Error(`Invalid embedding element at index ${i}: expected finite number`);
        }
        result[i] = v;
        sumSquares += v * v;
    }

    if (sumSquares <= 1e-12) {
        throw new Error('Invalid embedding vector: all-zero vector is not permitted');
    }

    return result;
}

export function toPgVectorLiteral(values: number[]): string {
    const validated = validateEmbeddingVector(values, EMBEDDING_DIMENSIONS);
    return `[${validated.join(',')}]`;
}

export class GeminiEmbeddingProvider implements EmbeddingProvider {
    readonly dimensions = EMBEDDING_DIMENSIONS;
    private readonly apiKey: string;
    private readonly model: string;

    constructor(apiKey: string, model = 'gemini-embedding-001') {
        if (!apiKey || !apiKey.trim()) {
            throw new Error('GeminiEmbeddingProvider requires a non-empty per-org Gemini API key');
        }
        this.apiKey = apiKey.trim();
        this.model = model;
    }

    async embedDocument(text: string): Promise<number[]> {
        return this.embed(text, 'RETRIEVAL_DOCUMENT');
    }

    async embedQuery(text: string): Promise<number[]> {
        return this.embed(text, 'RETRIEVAL_QUERY');
    }

    private async embed(
        text: string,
        taskType: 'RETRIEVAL_DOCUMENT' | 'RETRIEVAL_QUERY'
    ): Promise<number[]> {
        const cleaned = text.trim();
        if (!cleaned) {
            throw new Error('Cannot generate embedding for empty text');
        }

        const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
            this.model
        )}:embedContent`;

        const response = await fetch(url, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'x-goog-api-key': this.apiKey,
            },
            body: JSON.stringify({
                model: `models/${this.model}`,
                content: {
                    parts: [{ text: cleaned }],
                },
                taskType,
                outputDimensionality: this.dimensions,
            }),
            signal: AbortSignal.timeout(15_000),
        });

        if (!response.ok) {
            const errBody = await response.text().catch(() => '');
            throw new Error(
                `Gemini embedContent failed (${response.status}): ${errBody.slice(0, 300)}`
            );
        }

        const data = (await response.json()) as {
            embedding?: { values?: unknown };
        };

        return validateEmbeddingVector(data.embedding?.values, this.dimensions);
    }
}

async function resolveDefaultQueryable(): Promise<Queryable> {
    const { prisma } = await import('../prisma.js');
    return {
        async query<T = Record<string, unknown>>(
            sql: string,
            params: unknown[] = []
        ): Promise<{ rows: T[] }> {
            const rows = await prisma.$queryRawUnsafe<T[]>(sql, ...params);
            return { rows };
        },
    };
}

function buildDocumentEmbeddingText(runbook: RunbookInput): string {
    return [
        runbook.title,
        runbook.serviceName ? `Service: ${runbook.serviceName}` : '',
        runbook.content,
    ]
        .filter((part) => part && part.trim().length > 0)
        .join('\n\n');
}

export async function ingestRunbooks(
    runbooks: RunbookInput[],
    options: IngestRunbooksOptions
): Promise<void> {
    const orgId = options.orgId?.trim();
    if (!orgId) {
        throw new Error('orgId is required for ingestRunbooks');
    }
    if (!options.embedder || options.embedder.dimensions !== EMBEDDING_DIMENSIONS) {
        throw new Error('A 768-dimensional EmbeddingProvider is required for ingestRunbooks');
    }
    if (runbooks.length === 0) {
        return;
    }

    const db = options.db ?? (await resolveDefaultQueryable());

    for (const rb of runbooks) {
        const textToEmbed = buildDocumentEmbeddingText(rb);
        const vector = await options.embedder.embedDocument(textToEmbed);
        const vecLiteral = toPgVectorLiteral(vector);

        await db.query(
            `INSERT INTO runbooks (org_id, external_id, title, service_name, file_path, content, embedding, updated_at)
             VALUES ($1::uuid, $2, $3, $4, $5, $6, $7::vector(768), NOW())
             ON CONFLICT (org_id, external_id) DO UPDATE SET
                 title = EXCLUDED.title,
                 service_name = EXCLUDED.service_name,
                 file_path = EXCLUDED.file_path,
                 content = EXCLUDED.content,
                 embedding = EXCLUDED.embedding,
                 updated_at = NOW()`,
            [
                orgId,
                rb.externalId,
                rb.title,
                rb.serviceName ?? null,
                rb.filePath ?? null,
                rb.content,
                vecLiteral,
            ]
        );
    }

    log.info({ orgId, count: runbooks.length }, 'Ingested runbooks with pgvector embeddings');
}

interface VectorDbRow {
    id: string;
    external_id: string;
    title: string;
    service_name: string | null;
    file_path: string | null;
    content: string;
    vector_score: number | string;
}

interface FtsDbRow {
    id: string;
    external_id: string;
    title: string;
    service_name: string | null;
    file_path: string | null;
    content: string;
    fts_score: number | string;
}

async function runKeywordBranch(
    db: Queryable,
    orgId: string,
    queryText: string,
    limit: number
): Promise<FtsDbRow[]> {
    const websearchSql = `
        SELECT id, external_id, title, service_name, file_path, content,
               ts_rank_cd(search_vector, q, 32)::float8 AS fts_score
        FROM runbooks,
             websearch_to_tsquery('english', $2) AS q
        WHERE org_id = $1::uuid
          AND search_vector @@ q
        ORDER BY fts_score DESC
        LIMIT $3
    `;

    try {
        const res = await db.query<FtsDbRow>(websearchSql, [orgId, queryText, limit]);
        if (res.rows.length > 0) {
            return res.rows;
        }
    } catch (err) {
        log.debug({ err }, 'websearch_to_tsquery failed; falling back to plainto_tsquery');
    }

    const plainSql = `
        SELECT id, external_id, title, service_name, file_path, content,
               ts_rank_cd(search_vector, q, 32)::float8 AS fts_score
        FROM runbooks,
             plainto_tsquery('english', $2) AS q
        WHERE org_id = $1::uuid
          AND search_vector @@ q
        ORDER BY fts_score DESC
        LIMIT $3
    `;
    const fallbackRes = await db.query<FtsDbRow>(plainSql, [orgId, queryText, limit]);
    return fallbackRes.rows;
}

export async function queryRunbooks(
    incidentContext: string,
    options: QueryRunbooksOptions
): Promise<RunbookSearchResult[]> {
    const orgId = options.orgId?.trim();
    if (!orgId) {
        throw new Error('orgId is required for queryRunbooks');
    }

    const mode: RunbookSearchMode = options.mode ?? 'hybrid';
    if (mode !== 'hybrid' && mode !== 'vector' && mode !== 'keyword') {
        throw new Error(`Unsupported search mode: ${String(mode)}`);
    }

    const cleanedQuery = incidentContext.trim();
    if (!cleanedQuery) {
        return [];
    }

    if ((mode === 'hybrid' || mode === 'vector') && !options.embedder) {
        throw new Error(`EmbeddingProvider is required for '${mode}' search mode`);
    }

    const topK = Math.max(1, Math.min(options.topK ?? 3, 50));
    const candidateLimit = Math.max(topK * 4, 20);
    const db = options.db ?? (await resolveDefaultQueryable());

    let vectorRows: VectorDbRow[] = [];
    if (mode === 'hybrid' || mode === 'vector') {
        const queryVec = await options.embedder!.embedQuery(cleanedQuery);
        const vecLiteral = toPgVectorLiteral(queryVec);
        const vectorSql = `
            SELECT id, external_id, title, service_name, file_path, content,
                   (1 - (embedding <=> $2::vector(768)))::float8 AS vector_score
            FROM runbooks
            WHERE org_id = $1::uuid
              AND embedding IS NOT NULL
            ORDER BY embedding <=> $2::vector(768) ASC
            LIMIT $3
        `;
        const res = await db.query<VectorDbRow>(vectorSql, [orgId, vecLiteral, candidateLimit]);
        vectorRows = res.rows;
    }

    let ftsRows: FtsDbRow[] = [];
    if (mode === 'hybrid' || mode === 'keyword') {
        ftsRows = await runKeywordBranch(db, orgId, cleanedQuery, candidateLimit);
    }

    interface MergedEntry {
        id: string;
        externalId: string;
        title: string;
        serviceName: string | null;
        filePath: string | null;
        content: string;
        vectorRank?: number;
        ftsRank?: number;
        vectorSimilarity: number;
        ftsScore: number;
    }

    const merged = new Map<string, MergedEntry>();

    vectorRows.forEach((row, index) => {
        const key = row.id || row.external_id;
        const sim = Number(row.vector_score) || 0;
        merged.set(key, {
            id: row.id,
            externalId: row.external_id,
            title: row.title,
            serviceName: row.service_name ?? null,
            filePath: row.file_path ?? null,
            content: row.content,
            vectorRank: index + 1,
            vectorSimilarity: sim,
            ftsScore: 0,
        });
    });

    ftsRows.forEach((row, index) => {
        const key = row.id || row.external_id;
        const ftsScore = Number(row.fts_score) || 0;
        const existing = merged.get(key);
        if (existing) {
            existing.ftsRank = index + 1;
            existing.ftsScore = ftsScore;
        } else {
            merged.set(key, {
                id: row.id,
                externalId: row.external_id,
                title: row.title,
                serviceName: row.service_name ?? null,
                filePath: row.file_path ?? null,
                content: row.content,
                ftsRank: index + 1,
                vectorSimilarity: 0,
                ftsScore,
            });
        }
    });

    const targetService = options.serviceName?.trim().toLowerCase() || null;

    const scored: RunbookSearchResult[] = [];
    for (const entry of merged.values()) {
        const vectorComponent =
            entry.vectorRank !== undefined ? 1 / (RRF_K + entry.vectorRank) : 0;
        const ftsComponent = entry.ftsRank !== undefined ? 1 / (RRF_K + entry.ftsRank) : 0;
        const serviceBoost =
            targetService &&
            entry.serviceName &&
            entry.serviceName.toLowerCase() === targetService
                ? SERVICE_MATCH_BOOST
                : 0;

        const rrfScore = vectorComponent + ftsComponent + serviceBoost;

        scored.push({
            id: entry.id,
            externalId: entry.externalId,
            title: entry.title,
            serviceName: entry.serviceName,
            filePath: entry.filePath,
            content: entry.content,
            rrfScore,
            vectorSimilarity: entry.vectorSimilarity,
            ftsScore: entry.ftsScore,
        });
    }

    scored.sort((a, b) => {
        if (b.rrfScore !== a.rrfScore) return b.rrfScore - a.rrfScore;
        if (b.vectorSimilarity !== a.vectorSimilarity) {
            return b.vectorSimilarity - a.vectorSimilarity;
        }
        if (b.ftsScore !== a.ftsScore) return b.ftsScore - a.ftsScore;
        return a.externalId.localeCompare(b.externalId);
    });

    return scored.slice(0, topK);
}
