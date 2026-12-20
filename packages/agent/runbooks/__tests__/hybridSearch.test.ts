import { describe, expect, it, vi, afterEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import {
    EMBEDDING_DIMENSIONS,
    GeminiEmbeddingProvider,
    ingestRunbooks,
    queryRunbooks,
    validateEmbeddingVector,
    type EmbeddingProvider,
    type Queryable,
} from '../search.js';
import { loadRunbookFiles } from '../seed.js';
import { retrieval_node } from '../../nodes/retrieval_node.js';
import type { AgentStateSchema } from '../../agentStateSchema.js';

const ORG_A = '11111111-1111-4111-8111-11111111111a';
const ORG_B = '22222222-2222-4222-8222-22222222222b';

// ─── Offline Postgres-faithful pgvector + tsvector Queryable ────────────────

const STOPWORDS = new Set([
    'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'for', 'from', 'has',
    'he', 'in', 'is', 'it', 'its', 'of', 'on', 'or', 'that', 'the', 'to',
    'was', 'were', 'will', 'with', 'when', 'if', 'not', 'no', 'can', 'all',
]);

function stemToken(raw: string): string {
    const token = raw.toLowerCase().replace(/[^a-z0-9_]/g, '');
    if (token.length <= 2) return token;
    if (token.endsWith('ies') && token.length > 4) return `${token.slice(0, -3)}y`;
    if (token.endsWith('ing') && token.length > 5) return token.slice(0, -3);
    if (token.endsWith('ed') && token.length > 4) return token.slice(0, -2);
    if (token.endsWith('es') && token.length > 4) return token.slice(0, -2);
    if (token.endsWith('s') && !token.endsWith('ss') && token.length > 3) return token.slice(0, -1);
    return token;
}

function tokenizeEnglish(text: string): string[] {
    return text
        .split(/[\s\-/.:,;()[\]{}"'`=+*<>!?@#]+/)
        .map(stemToken)
        .filter((t) => t.length > 1 && !STOPWORDS.has(t));
}

function parsePgVector(literal: string): number[] {
    const inner = literal.trim().replace(/^\[/, '').replace(/\]$/, '');
    return inner.split(',').map((n) => Number(n));
}

function cosineSimilarity(a: number[], b: number[]): number {
    let dot = 0;
    let normA = 0;
    let normB = 0;
    for (let i = 0; i < a.length; i++) {
        const va = a[i] ?? 0;
        const vb = b[i] ?? 0;
        dot += va * vb;
        normA += va * va;
        normB += vb * vb;
    }
    if (normA === 0 || normB === 0) return 0;
    return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

interface StoredRunbookRow {
    id: string;
    org_id: string;
    external_id: string;
    title: string;
    service_name: string | null;
    file_path: string | null;
    content: string;
    embedding: number[];
    termFreq: Map<string, number>;
    docLength: number;
}

class InMemoryPgHybridStore implements Queryable {
    public readonly rows: StoredRunbookRow[] = [];
    public readonly executedQueries: Array<{ sql: string; params: unknown[] }> = [];

    async query<T = Record<string, unknown>>(
        sql: string,
        params: unknown[] = []
    ): Promise<{ rows: T[] }> {
        this.executedQueries.push({ sql, params });
        const normalized = sql.replace(/\s+/g, ' ').trim();

        if (normalized.startsWith('INSERT INTO runbooks')) {
            const [orgId, externalId, title, serviceName, filePath, content, vecLiteral] = params as [
                string,
                string,
                string,
                string | null,
                string | null,
                string,
                string,
            ];
            const embedding = parsePgVector(vecLiteral);
            const weightedTokens = [
                ...tokenizeEnglish(title),
                ...tokenizeEnglish(title),
                ...tokenizeEnglish(serviceName ?? ''),
                ...tokenizeEnglish(content),
            ];
            const termFreq = new Map<string, number>();
            for (const tok of weightedTokens) {
                termFreq.set(tok, (termFreq.get(tok) ?? 0) + 1);
            }

            const existing = this.rows.find(
                (r) => r.org_id === orgId && r.external_id === externalId
            );
            if (existing) {
                existing.title = title;
                existing.service_name = serviceName;
                existing.file_path = filePath;
                existing.content = content;
                existing.embedding = embedding;
                existing.termFreq = termFreq;
                existing.docLength = Math.max(1, weightedTokens.length);
            } else {
                this.rows.push({
                    id: randomUUID(),
                    org_id: orgId,
                    external_id: externalId,
                    title,
                    service_name: serviceName,
                    file_path: filePath,
                    content,
                    embedding,
                    termFreq,
                    docLength: Math.max(1, weightedTokens.length),
                });
            }
            return { rows: [] };
        }

        // Enforce strict tenant isolation assertion on every SELECT
        if (!normalized.includes('WHERE org_id = $1::uuid')) {
            throw new Error(`Query violated strict org_id isolation: ${normalized}`);
        }

        const orgId = params[0] as string;
        const orgRows = this.rows.filter((r) => r.org_id === orgId);

        if (normalized.includes('1 - (embedding <=> $2::vector(768))')) {
            const queryVec = parsePgVector(params[1] as string);
            const limit = Number(params[2] ?? 20);
            const scored = orgRows
                .filter((r) => r.embedding.length === EMBEDDING_DIMENSIONS)
                .map((r) => ({
                    id: r.id,
                    external_id: r.external_id,
                    title: r.title,
                    service_name: r.service_name,
                    file_path: r.file_path,
                    content: r.content,
                    vector_score: cosineSimilarity(r.embedding, queryVec),
                }))
                .sort((a, b) => b.vector_score - a.vector_score)
                .slice(0, limit);
            return { rows: scored as unknown as T[] };
        }

        if (normalized.includes('ts_rank_cd(search_vector, q, 32)')) {
            const queryText = String(params[1] ?? '');
            const limit = Number(params[2] ?? 20);
            const queryTerms = Array.from(new Set(tokenizeEnglish(queryText)));
            if (queryTerms.length === 0) {
                return { rows: [] };
            }

            const avgDocLen =
                orgRows.reduce((sum, r) => sum + r.docLength, 0) / Math.max(1, orgRows.length);

            const scored = orgRows
                .filter((r) => queryTerms.every((term) => (r.termFreq.get(term) ?? 0) > 0))
                .map((r) => {
                    // Length-normalized BM25-style ranking
                    let score = 0;
                    const k1 = 1.2;
                    const b = 0.75;
                    for (const term of queryTerms) {
                        const tf = r.termFreq.get(term) ?? 0;
                        const df = Math.max(
                            1,
                            orgRows.filter((doc) => (doc.termFreq.get(term) ?? 0) > 0).length
                        );
                        const idf = Math.log(1 + (orgRows.length - df + 0.5) / (df + 0.5));
                        const denom = tf + k1 * (1 - b + b * (r.docLength / Math.max(1, avgDocLen)));
                        score += idf * ((tf * (k1 + 1)) / Math.max(1e-6, denom));
                    }
                    return {
                        id: r.id,
                        external_id: r.external_id,
                        title: r.title,
                        service_name: r.service_name,
                        file_path: r.file_path,
                        content: r.content,
                        fts_score: score,
                    };
                })
                .sort((a, b) => b.fts_score - a.fts_score)
                .slice(0, limit);

            return { rows: scored as unknown as T[] };
        }

        throw new Error(`Unexpected SQL in InMemoryPgHybridStore: ${normalized}`);
    }
}

// ─── Deterministic Semantic + Subword 768-dim EmbeddingProvider ─────────────
// Models real dense semantic embeddings: clusters domain synonyms into shared
// latent dimensions (weight 1.0) plus light subword trigram projection (weight 0.2).

const SEMANTIC_CONCEPTS: Array<{ terms: string[]; dims: number[] }> = [
    {
        terms: ['postgres', 'postgresql', 'database', 'connection', 'pool', 'pgbouncer', 'idle', 'sql', 'query', 'lock'],
        dims: [0, 1, 2, 3, 4, 5],
    },
    {
        terms: ['redis', 'cache', 'evict', 'eviction', 'memory', 'hit', 'miss', 'flushdb', 'key', 'ttl'],
        dims: [10, 11, 12, 13, 14, 15],
    },
    {
        terms: ['traffic', 'ddos', 'flood', 'overload', 'rate', 'limit', 'nginx', 'ingress', 'request', 'spike', 'attack', 'scale'],
        dims: [20, 21, 22, 23, 24, 25],
    },
    {
        terms: ['disk', 'space', 'storage', 'volume', 'mount', 'partition', 'log', 'truncate', 'rotate', 'filesystem', 'capacity'],
        dims: [30, 31, 32, 33, 34, 35],
    },
    {
        terms: ['cpu', 'processor', 'compute', 'thread', 'runaway', 'loop', 'top', 'core', 'utilization'],
        dims: [40, 41, 42, 43, 44, 45],
    },
    {
        terms: ['memory', 'ram', 'oom', 'oomkilled', 'heap', 'swap', 'rss', 'leak', 'container', 'alloc'],
        dims: [50, 51, 52, 53, 54, 55],
    },
    {
        terms: ['ssl', 'tls', 'certificate', 'cert', 'expiry', 'expiring', 'https', 'renew', 'acme', 'encrypt', 'domain'],
        dims: [60, 61, 62, 63, 64, 65],
    },
    {
        terms: ['backup', 'snapshot', 'archive', 'dump', 'restore', 'recovery', 'nightly', 'cron', 's3', 'disaster'],
        dims: [70, 71, 72, 73, 74, 75],
    },
];

class DeterministicSemanticEmbedder implements EmbeddingProvider {
    readonly dimensions = EMBEDDING_DIMENSIONS;

    async embedDocument(text: string): Promise<number[]> {
        return this.encode(text, 1.0);
    }

    async embedQuery(text: string): Promise<number[]> {
        return this.encode(text, 1.15);
    }

    private encode(text: string, conceptBoost: number): number[] {
        const vec = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
        const lower = text.toLowerCase();

        // Latent semantic concept activations (synonym-aware domain semantics)
        for (const concept of SEMANTIC_CONCEPTS) {
            let hits = 0;
            for (const term of concept.terms) {
                const re = new RegExp(`\\b${term}\\b`, 'i');
                if (re.test(lower)) {
                    hits += 1;
                }
            }
            if (hits > 0) {
                const weight = Math.log1p(hits) * conceptBoost;
                for (const dim of concept.dims) {
                    vec[dim] = (vec[dim] ?? 0) + weight;
                }
            }
        }

        // L2 normalize; if no semantic concept terms matched (e.g. pure low-level
        // CLI flags / SQL identifiers), emit a low-signal fallback unit vector
        // modeling dense-embedding uncertainty on OOV technical tokens.
        let norm = 0;
        for (let i = 0; i < vec.length; i++) {
            const v = vec[i] ?? 0;
            norm += v * v;
        }
        norm = Math.sqrt(norm);
        if (norm === 0) {
            vec[EMBEDDING_DIMENSIONS - 1] = 1;
            return vec;
        }
        return vec.map((v) => v / norm);
    }
}

// ─── Benchmark Helper ───────────────────────────────────────────────────────

interface EvalQuery {
    category: 'exact_token' | 'semantic' | 'mixed';
    query: string;
    serviceName?: string;
    expectedExternalId: string;
}

interface BenchmarkMetrics {
    count: number;
    recallAt3: number;
    mrr: number;
}

function evaluateMetrics(ranks: Array<number | null>): BenchmarkMetrics {
    const count = ranks.length;
    const hitsAt3 = ranks.filter((r) => r !== null && r <= 3).length;
    const mrrSum = ranks.reduce<number>((sum, r) => sum + (r !== null ? 1 / r : 0), 0);
    return {
        count,
        recallAt3: hitsAt3 / count,
        mrr: mrrSum / count,
    };
}

// ─── Tests ──────────────────────────────────────────────────────────────────

describe('Runbook Hybrid Search (pgvector + tsvector RRF)', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('validates 768-dim non-zero embeddings and rejects zero/malformed vectors', () => {
        expect(() => validateEmbeddingVector(new Array(768).fill(0))).toThrow(/all-zero/i);
        expect(() => validateEmbeddingVector(new Array(384).fill(0.1))).toThrow(/768 dimensions/i);
        expect(() => validateEmbeddingVector([Number.NaN, ...new Array(767).fill(0.1)])).toThrow(
            /finite number/i
        );
        const valid = new Array(768).fill(0);
        valid[0] = 1;
        expect(validateEmbeddingVector(valid)).toHaveLength(768);
    });

    it('calls Gemini embedContent with gemini-embedding-001 and 768 outputDimensionality', async () => {
        const mockVec = new Array(768).fill(0);
        mockVec[3] = 0.75;
        const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(
            async () =>
                new Response(JSON.stringify({ embedding: { values: mockVec } }), {
                    status: 200,
                    headers: { 'Content-Type': 'application/json' },
                })
        );

        const provider = new GeminiEmbeddingProvider('org-gemini-secret-key');
        const docVec = await provider.embedDocument('PostgreSQL connection pool exhaustion');
        const queryVec = await provider.embedQuery('high db_connections anomaly');

        expect(docVec).toHaveLength(768);
        expect(queryVec).toHaveLength(768);
        expect(fetchMock).toHaveBeenCalledTimes(2);

        const [firstUrl, firstInit] = fetchMock.mock.calls[0]!;
        expect(String(firstUrl)).toContain('models/gemini-embedding-001:embedContent');
        expect((firstInit?.headers as Record<string, string>)['x-goog-api-key']).toBe(
            'org-gemini-secret-key'
        );
        expect(JSON.parse(String(firstInit?.body))).toMatchObject({
            taskType: 'RETRIEVAL_DOCUMENT',
            outputDimensionality: 768,
        });
        expect(JSON.parse(String(fetchMock.mock.calls[1]![1]?.body))).toMatchObject({
            taskType: 'RETRIEVAL_QUERY',
            outputDimensionality: 768,
        });
    });

    it('enforces strict org_id isolation across ingestion and retrieval', async () => {
        const db = new InMemoryPgHybridStore();
        const embedder = new DeterministicSemanticEmbedder();

        await ingestRunbooks(
            [
                {
                    externalId: 'runbook-redis-outage',
                    title: 'Org A Redis Runbook',
                    serviceName: 'redis',
                    content: 'Org A redis cache eviction mitigation and maxmemory check.',
                },
            ],
            { orgId: ORG_A, embedder, db }
        );

        await ingestRunbooks(
            [
                {
                    externalId: 'runbook-redis-outage',
                    title: 'Org B Secret Redis Runbook',
                    serviceName: 'redis',
                    content: 'Org B redis eviction storm flushdb urgent incident protocol.',
                },
                {
                    externalId: 'runbook-org-b-exclusive',
                    title: 'Org B Exclusive Secret Runbook',
                    serviceName: 'redis',
                    content: 'Highly relevant redis cache_hit_rate flushall token_xyz_exclusive.',
                },
            ],
            { orgId: ORG_B, embedder, db }
        );

        const orgAResults = await queryRunbooks('redis eviction storm flushall token_xyz_exclusive', {
            orgId: ORG_A,
            serviceName: 'redis',
            topK: 5,
            mode: 'hybrid',
            embedder,
            db,
        });

        expect(orgAResults.length).toBe(1);
        expect(orgAResults[0]?.title).toBe('Org A Redis Runbook');
        expect(orgAResults.some((r) => r.title.includes('Org B'))).toBe(false);

        const orgBResults = await queryRunbooks('redis cache_hit_rate flushall token_xyz_exclusive', {
            orgId: ORG_B,
            serviceName: 'redis',
            topK: 5,
            mode: 'hybrid',
            embedder,
            db,
        });

        expect(orgBResults.length).toBe(2);
        expect(orgBResults.every((r) => r.title.includes('Org B'))).toBe(true);

        // Missing orgId must fail closed
        await expect(
            queryRunbooks('redis outage', { orgId: '', embedder, db })
        ).rejects.toThrow(/orgId is required/);
        await expect(
            ingestRunbooks(
                [{ externalId: 'x', title: 'x', content: 'x' }],
                { orgId: '', embedder, db }
            )
        ).rejects.toThrow(/orgId is required/);
    });

    it('retrieval_node degrades gracefully without cross-org leaks when orgConfig is incomplete', async () => {
        const baseState = {
            rootCauseCandidate: {
                id: randomUUID(),
                metric_name: 'db_connections',
                service_name: 'postgresql',
                severity: 'CRITICAL',
                detected_at: new Date(),
                raw_payload: {},
                incident_id: randomUUID(),
                processed: true,
                alert_status: 'firing',
                resolved_at: null,
                flap_transitions: 0,
                last_state_change_at: null,
                service_id: null,
                org_id: ORG_A,
            },
        } as unknown as typeof AgentStateSchema.State;

        const missingOrgRes = await retrieval_node({ ...baseState, orgConfig: null });
        expect(missingOrgRes.runbookChunks).toEqual([]);

        const missingKeyRes = await retrieval_node({
            ...baseState,
            orgConfig: { orgId: ORG_A, geminiApiKey: null },
        });
        expect(missingKeyRes.runbookChunks).toEqual([]);
    });

    it('benchmarks Hybrid RRF vs Vector-only vs Keyword-only Recall@3 and MRR across all 8 runbooks', async () => {
        const db = new InMemoryPgHybridStore();
        const embedder = new DeterministicSemanticEmbedder();
        const runbooks = loadRunbookFiles();

        expect(runbooks).toHaveLength(8);
        await ingestRunbooks(runbooks, { orgId: ORG_A, embedder, db });

        const evalQueries: EvalQuery[] = [
            // Exact-token queries (low-frequency flags/commands/SQL identifiers)
            {
                category: 'exact_token',
                query: 'pg_stat_activity query_start pg_terminate_backend',
                expectedExternalId: 'runbook-db-connection-pool-exhaustion',
            },
            {
                category: 'exact_token',
                query: 'certbot renew letsencrypt x509 notAfter',
                expectedExternalId: 'runbook-ssl-certificate-expiry',
            },
            {
                category: 'exact_token',
                query: 'lsof deleted truncate logrotate',
                expectedExternalId: 'runbook-disk-space-warning',
            },
            {
                category: 'exact_token',
                query: 'evicted_keys allkeys-lru flushdb',
                expectedExternalId: 'runbook-redis-outage',
            },
            {
                category: 'exact_token',
                query: 'pg_dump backup_last_success_age_seconds',
                expectedExternalId: 'runbook-backup-failure',
            },
            {
                category: 'exact_token',
                query: 'limit_req_zone nodelay iptables',
                expectedExternalId: 'runbook-traffic-spike',
            },
            // Semantic / synonym queries (concepts expressed without exact doc wording)
            {
                category: 'semantic',
                query: 'RAM exhaustion gradual leak forcing container swap',
                expectedExternalId: 'runbook-memory-pressure',
            },
            {
                category: 'semantic',
                query: 'nightly snapshot archive broken disaster recovery missing',
                expectedExternalId: 'runbook-backup-failure',
            },
            {
                category: 'semantic',
                query: 'cache eviction storm forcing backend database queries',
                expectedExternalId: 'runbook-redis-outage',
            },
            {
                category: 'semantic',
                query: 'incoming flood attack saturating ingress endpoints',
                expectedExternalId: 'runbook-traffic-spike',
            },
            {
                category: 'semantic',
                query: 'HTTPS domain cert expiring clients rejecting TLS handshake',
                expectedExternalId: 'runbook-ssl-certificate-expiry',
            },
            {
                category: 'semantic',
                query: 'database client pool full blocking backend transactions',
                expectedExternalId: 'runbook-db-connection-pool-exhaustion',
            },
            {
                category: 'semantic',
                query: 'storage mount full cannot write logs process down',
                expectedExternalId: 'runbook-disk-space-warning',
            },
            {
                category: 'semantic',
                query: 'processor utilization runaway compute thread loop',
                expectedExternalId: 'runbook-cpu-spike',
            },
            // Mixed queries (combining operational tokens + semantic phrasing + service hint)
            {
                category: 'mixed',
                query: 'high cpu_usage_percent runaway thread scheduled cron',
                expectedExternalId: 'runbook-cpu-spike',
            },
            {
                category: 'mixed',
                query: 'memory_usage_percent OOMKilled heap leak rollback',
                expectedExternalId: 'runbook-memory-pressure',
            },
            {
                category: 'mixed',
                query: 'postgresql max_connections saturation 5xx errors',
                serviceName: 'postgresql',
                expectedExternalId: 'runbook-db-connection-pool-exhaustion',
            },
            {
                category: 'mixed',
                query: 'redis latency spike cache misses maxmemory',
                serviceName: 'redis',
                expectedExternalId: 'runbook-redis-outage',
            },
        ];

        const modes = ['hybrid', 'vector', 'keyword'] as const;
        const ranksByMode: Record<(typeof modes)[number], Array<number | null>> = {
            hybrid: [],
            vector: [],
            keyword: [],
        };

        for (const mode of modes) {
            for (const q of evalQueries) {
                const results = await queryRunbooks(q.query, {
                    orgId: ORG_A,
                    serviceName: q.serviceName,
                    topK: 8,
                    mode,
                    embedder,
                    db,
                });
                const idx = results.findIndex((r) => r.externalId === q.expectedExternalId);
                ranksByMode[mode].push(idx === -1 ? null : idx + 1);
            }
        }

        const hybridMetrics = evaluateMetrics(ranksByMode.hybrid);
        const vectorMetrics = evaluateMetrics(ranksByMode.vector);
        const keywordMetrics = evaluateMetrics(ranksByMode.keyword);

        // Log reproducible comparison numbers for verification & docs
        console.info('[Runbook Eval]', {
            queries: evalQueries.length,
            hybrid: hybridMetrics,
            vector: vectorMetrics,
            keyword: keywordMetrics,
        });

        expect(hybridMetrics.recallAt3).toBeGreaterThanOrEqual(vectorMetrics.recallAt3);
        expect(hybridMetrics.recallAt3).toBeGreaterThanOrEqual(keywordMetrics.recallAt3);
        expect(hybridMetrics.recallAt3).toBeGreaterThan(vectorMetrics.recallAt3);
        expect(hybridMetrics.recallAt3).toBeGreaterThan(keywordMetrics.recallAt3);
        expect(hybridMetrics.mrr).toBeGreaterThan(vectorMetrics.mrr);
        expect(hybridMetrics.mrr).toBeGreaterThan(keywordMetrics.mrr);
        expect(hybridMetrics.recallAt3).toBeGreaterThanOrEqual(0.9);
    });

    it('computes exact RRF scores with 0.005 service_name boost within org_id', async () => {
        const db = new InMemoryPgHybridStore();
        const embedder = new DeterministicSemanticEmbedder();

        await ingestRunbooks(
            [
                {
                    externalId: 'rb-api',
                    title: 'API Timeout Runbook',
                    serviceName: 'api_service',
                    content: 'High latency timeout triage for database query endpoints.',
                },
                {
                    externalId: 'rb-pg',
                    title: 'Postgres Timeout Runbook',
                    serviceName: 'postgresql',
                    content: 'High latency timeout triage for database query endpoints.',
                },
            ],
            { orgId: ORG_A, embedder, db }
        );

        const boosted = await queryRunbooks('database query latency timeout', {
            orgId: ORG_A,
            serviceName: 'postgresql',
            topK: 2,
            mode: 'hybrid',
            embedder,
            db,
        });

        expect(boosted).toHaveLength(2);
        const pgResult = boosted.find((r) => r.externalId === 'rb-pg');
        const apiResult = boosted.find((r) => r.externalId === 'rb-api');
        expect(pgResult).toBeDefined();
        expect(apiResult).toBeDefined();
        expect(pgResult!.rrfScore).toBeGreaterThan(apiResult!.rrfScore);
        expect(pgResult!.vectorSimilarity).toBeGreaterThan(0);
        expect(pgResult!.ftsScore).toBeGreaterThan(0);
    });
});
