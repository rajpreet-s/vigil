import type { IncidentStatus, PrismaClient } from '@prisma/client';
import type { FastifyBaseLogger } from 'fastify';
import type { JobQueue } from './JobQueue.js';

const DEFAULT_AGENT_TIMEOUT_MS = 10_000;
const DEFAULT_INITIAL_RETRY_DELAY_MS = 5_000;

export interface TriggerAnalysisOptions {
    allowProcessing?: boolean | undefined;
    jobQueue?: JobQueue | undefined;
    rethrowOnFailure?: boolean | undefined;
    retryDelayMs?: number | undefined;
    agentUrl?: string | undefined;
    timeoutMs?: number | undefined;
    fetchImpl?: typeof fetch | undefined;
}

/**
 * Called when a SETTLE_INCIDENT or ANALYZE_INCIDENT job executes.
 *
 * Responsibilities:
 *   1. Atomically claim the incident into PROCESSING (OPEN -> PROCESSING, or
 *      OPEN/PROCESSING -> PROCESSING when invoked by an ANALYZE_INCIDENT retry).
 *   2. POST to the agent container's /analyze/:incidentId endpoint with a 10s timeout.
 *   3. On HTTP non-2xx or network/timeout errors, never leave the incident stranded
 *      in PROCESSING: either signal retry via JobQueue (rethrow or enqueue ANALYZE_INCIDENT)
 *      or transition the incident to FAILED with failure_reason.
 */
export async function triggerIncidentAnalysis(
    incidentId: string,
    prisma: PrismaClient,
    logger?: FastifyBaseLogger,
    options?: TriggerAnalysisOptions
): Promise<void> {
    const allowedStatuses: IncidentStatus[] = options?.allowProcessing
        ? ['OPEN', 'PROCESSING']
        : ['OPEN'];

    logger?.info(
        `[IncidentCoordinator] Triggering analysis for incident ${incidentId} (allowedStatuses=[${allowedStatuses.join(', ')}])`
    );

    // ── 1. Atomic claim into PROCESSING ───────────────────────────────────────
    let claimedCount: number;
    try {
        const claimed = await prisma.incident.updateMany({
            where: {
                id: incidentId,
                status: { in: allowedStatuses },
            },
            data: { status: 'PROCESSING' },
        });
        claimedCount = claimed.count;
    } catch (err) {
        logger?.error(err, `[IncidentCoordinator] Failed to claim incident ${incidentId} as PROCESSING`);
        throw err;
    }

    if (claimedCount === 0) {
        logger?.info(
            `[IncidentCoordinator] Incident ${incidentId} is not in [${allowedStatuses.join(', ')}]; skipping duplicate or stale trigger.`
        );
        return;
    }

    const incident = await prisma.incident.findUnique({
        where: { id: incidentId },
        select: { org_id: true, services_affected: true },
    });

    logger?.info(
        `[IncidentCoordinator] Incident ${incidentId} claimed PROCESSING. Affected services: [${(incident?.services_affected ?? []).join(', ')}]`
    );

    // ── 2. Trigger the agent with explicit timeout ────────────────────────────
    const agentUrl = (options?.agentUrl ?? process.env.AGENT_URL ?? 'http://agent:3001').replace(/\/+$/, '');
    const timeoutMs = options?.timeoutMs ?? DEFAULT_AGENT_TIMEOUT_MS;
    const fetchFn = options?.fetchImpl ?? fetch;

    try {
        const res = await fetchFn(`${agentUrl}/analyze/${incidentId}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            signal: AbortSignal.timeout(timeoutMs),
        });

        if (!res.ok) {
            const bodyText = await res.text().catch(() => '');
            throw new Error(
                `Agent returned HTTP ${res.status} for incident ${incidentId}${bodyText ? `: ${bodyText.slice(0, 200)}` : ''}`
            );
        }

        logger?.info(
            `[IncidentCoordinator] Agent accepted analysis job for incident ${incidentId} (HTTP ${res.status})`
        );
    } catch (err) {
        const errorMessage = err instanceof Error ? err.message : String(err);
        logger?.error(
            { incidentId, agentUrl, err: errorMessage },
            `[IncidentCoordinator] Failed to trigger agent analysis for incident ${incidentId}`
        );

        // Mode A: Worker-managed retry (e.g. ANALYZE_INCIDENT job via JobWorker)
        if (options?.rethrowOnFailure) {
            throw err instanceof Error ? err : new Error(errorMessage);
        }

        // Mode B: Hand off from SETTLE_INCIDENT to durable ANALYZE_INCIDENT retry queue
        if (options?.jobQueue) {
            try {
                await options.jobQueue.enqueueAnalyzeJob(
                    incidentId,
                    incident?.org_id ?? null,
                    options.retryDelayMs ?? DEFAULT_INITIAL_RETRY_DELAY_MS
                );
                logger?.warn(
                    `[IncidentCoordinator] Enqueued ANALYZE_INCIDENT retry job for incident ${incidentId}`
                );
                return;
            } catch (enqueueErr) {
                const enqueueMsg =
                    enqueueErr instanceof Error ? enqueueErr.message : String(enqueueErr);
                logger?.error(
                    { incidentId, err: enqueueMsg },
                    `[IncidentCoordinator] Failed to enqueue retry job; marking incident ${incidentId} FAILED`
                );
                await markIncidentFailedSafely(
                    prisma,
                    incidentId,
                    `${errorMessage}; retry enqueue failed: ${enqueueMsg}`,
                    logger
                );
                throw enqueueErr;
            }
        }

        // Mode C: Standalone invocation without retry queue -> fail closed immediately
        await markIncidentFailedSafely(prisma, incidentId, errorMessage, logger);
    }
}

async function markIncidentFailedSafely(
    prisma: PrismaClient,
    incidentId: string,
    failureReason: string,
    logger?: FastifyBaseLogger
): Promise<void> {
    try {
        await prisma.incident.updateMany({
            where: {
                id: incidentId,
                status: { in: ['OPEN', 'PROCESSING'] },
            },
            data: {
                status: 'FAILED',
                failure_reason: failureReason,
            },
        });
    } catch (dbErr) {
        logger?.error(
            dbErr,
            `[IncidentCoordinator] Failed to transition incident ${incidentId} to FAILED`
        );
    }
}
