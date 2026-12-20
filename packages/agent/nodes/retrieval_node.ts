import { AgentStateSchema } from '../agentStateSchema.js';
import { logger } from '../../shared/index.js';
import { GeminiEmbeddingProvider, queryRunbooks } from '../runbooks/search.js';

const log = logger.child({ context: 'retrieval_node' });

// ─── retrieval_node ───────────────────────────────────────────────────────────
//
// Fetches the most relevant runbooks via org-scoped pgvector + full-text RRF
// hybrid search for the root cause candidate.
//
// Strictly requires state.orgConfig.orgId and decrypted state.orgConfig.geminiApiKey;
// if either is missing, logs a warning and degrades gracefully with empty chunks
// without ever querying across organizations.

export async function retrieval_node(
    state: typeof AgentStateSchema.State
): Promise<Partial<typeof AgentStateSchema.State>> {
    const { rootCauseCandidate, orgConfig } = state;

    if (!rootCauseCandidate) {
        log.warn('retrieval_node: no rootCauseCandidate — skipping runbook retrieval');
        return { runbookChunks: [] };
    }

    const orgId = orgConfig?.orgId?.trim();
    const geminiApiKey = orgConfig?.geminiApiKey?.trim();

    if (!orgId || !geminiApiKey) {
        log.warn(
            {
                hasOrgId: Boolean(orgId),
                hasGeminiApiKey: Boolean(geminiApiKey),
            },
            'retrieval_node: missing orgId or per-org geminiApiKey — skipping runbook retrieval'
        );
        return { runbookChunks: [] };
    }

    const { service_name: serviceName, metric_name: metricName } = rootCauseCandidate;
    const incidentContext = `high/medium ${metricName} anomaly detected on service ${serviceName}`;

    log.info(
        { orgId, serviceName, metricName, incidentContext },
        'retrieval_node: querying runbooks via pgvector + tsvector hybrid search'
    );

    try {
        const embedder = new GeminiEmbeddingProvider(geminiApiKey);
        const results = await queryRunbooks(incidentContext, {
            orgId,
            serviceName,
            topK: 3,
            mode: 'hybrid',
            embedder,
        });

        const runbookChunks = results.map((r) => ({
            content: r.content,
            metadata: {
                title: r.title,
                service_name: r.serviceName ?? 'all',
                external_id: r.externalId,
                score: r.rrfScore,
                rrfScore: r.rrfScore,
                vectorSimilarity: r.vectorSimilarity,
                ftsScore: r.ftsScore,
            },
        }));

        log.info(
            { orgId, count: runbookChunks.length, serviceName },
            'retrieval_node: runbooks retrieved'
        );

        return { runbookChunks };
    } catch (err) {
        // Retrieval failure is non-fatal — rca_node can still run without
        // runbooks, it will just have less context to reason from.
        log.error(
            { orgId, serviceName, metricName, err },
            'retrieval_node: hybrid runbook query failed — returning empty chunks'
        );
        return { runbookChunks: [] };
    }
}
