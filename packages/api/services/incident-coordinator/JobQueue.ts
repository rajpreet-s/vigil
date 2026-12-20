import type { JobType, PrismaClient, ScheduledJob } from '@prisma/client';
import type { FastifyBaseLogger } from 'fastify';

const DEFAULT_MAX_ATTEMPTS = 5;
const DEFAULT_BATCH_SIZE = 10;
const DEFAULT_STALE_AFTER_MS = 60_000;
const DEFAULT_BACKOFF_BASE_MS = 5_000;

export type RetryOrFailOutcome = 'RETRIED' | 'FAILED';

export type RetryableJob = Pick<
    ScheduledJob,
    'id' | 'incident_id' | 'attempts' | 'max_attempts'
> & {
    job_type?: JobType;
};

interface ReclaimedRow {
    id: string;
}

interface ExhaustedRow {
    id: string;
    incident_id: string;
}

export class JobQueue {
    private readonly prisma: PrismaClient;
    private readonly logger: FastifyBaseLogger | undefined;

    constructor(prisma: PrismaClient, logger?: FastifyBaseLogger) {
        this.prisma = prisma;
        this.logger = logger;
    }

    /**
     * Atomically schedules or debounces a SETTLE_INCIDENT job for an incident,
     * clamping the target execution time to maxDeadline.
     */
    async scheduleSettleJob(
        incidentId: string,
        orgId: string | null,
        delayMs: number,
        maxDeadline: Date
    ): Promise<Date> {
        const clampedDelayMs = Math.max(0, delayMs);
        const targetTime = new Date(Math.min(Date.now() + clampedDelayMs, maxDeadline.getTime()));

        const rows = await this.prisma.$queryRaw<{ scheduled_at: Date }[]>`
            INSERT INTO scheduled_jobs (
                incident_id,
                org_id,
                job_type,
                status,
                scheduled_at,
                max_attempts,
                updated_at
            )
            VALUES (
                ${incidentId}::uuid,
                ${orgId}::uuid,
                'SETTLE_INCIDENT'::"JobType",
                'PENDING'::"JobStatus",
                ${targetTime}::timestamptz,
                ${DEFAULT_MAX_ATTEMPTS},
                NOW()
            )
            ON CONFLICT (incident_id, job_type) WHERE status = 'PENDING'
            DO UPDATE SET
                scheduled_at = EXCLUDED.scheduled_at,
                org_id = COALESCE(EXCLUDED.org_id, scheduled_jobs.org_id),
                updated_at = NOW()
            RETURNING scheduled_at
        `;

        const persistedAt = rows[0]?.scheduled_at;
        return persistedAt ? new Date(persistedAt) : targetTime;
    }

    /**
     * Checks whether a PENDING or PROCESSING SETTLE_INCIDENT job already exists
     * for the given incident.
     */
    async hasActiveSettleJob(incidentId: string): Promise<boolean> {
        const existing = await this.prisma.scheduledJob.findFirst({
            where: {
                incident_id: incidentId,
                job_type: 'SETTLE_INCIDENT',
                status: { in: ['PENDING', 'PROCESSING'] },
            },
            select: { id: true },
        });
        return existing !== null;
    }

    /**
     * Conflict-safe insert for an ANALYZE_INCIDENT job (e.g. for retries when
     * initial agent dispatch fails).
     */
    async enqueueAnalyzeJob(
        incidentId: string,
        orgId: string | null,
        delayMs = 0
    ): Promise<void> {
        const scheduledAt = new Date(Date.now() + Math.max(0, delayMs));

        await this.prisma.$executeRaw`
            INSERT INTO scheduled_jobs (
                incident_id,
                org_id,
                job_type,
                status,
                scheduled_at,
                max_attempts,
                updated_at
            )
            VALUES (
                ${incidentId}::uuid,
                ${orgId}::uuid,
                'ANALYZE_INCIDENT'::"JobType",
                'PENDING'::"JobStatus",
                ${scheduledAt}::timestamptz,
                ${DEFAULT_MAX_ATTEMPTS},
                NOW()
            )
            ON CONFLICT (incident_id, job_type) WHERE status = 'PENDING'
            DO UPDATE SET
                scheduled_at = LEAST(scheduled_jobs.scheduled_at, EXCLUDED.scheduled_at),
                org_id = COALESCE(EXCLUDED.org_id, scheduled_jobs.org_id),
                updated_at = NOW()
        `;
    }

    /**
     * Atomically claims due PENDING jobs using FOR UPDATE SKIP LOCKED so
     * concurrent workers never double-claim or double-fire the same job.
     */
    async claimDueJobs(
        workerId: string,
        batchSize = DEFAULT_BATCH_SIZE
    ): Promise<ScheduledJob[]> {
        const effectiveBatchSize = Math.max(1, batchSize);

        const claimed = await this.prisma.$queryRaw<ScheduledJob[]>`
            UPDATE scheduled_jobs
            SET
                status = 'PROCESSING'::"JobStatus",
                locked_at = NOW(),
                locked_by = ${workerId},
                attempts = attempts + 1,
                updated_at = NOW()
            WHERE id IN (
                SELECT id
                FROM scheduled_jobs
                WHERE status = 'PENDING'::"JobStatus"
                  AND scheduled_at <= NOW()
                ORDER BY scheduled_at ASC
                FOR UPDATE SKIP LOCKED
                LIMIT ${effectiveBatchSize}
            )
            RETURNING *
        `;

        return claimed;
    }

    /**
     * Recovers jobs stuck in PROCESSING beyond staleAfterMs.
     * Re-queues jobs that still have attempts remaining, and marks exhausted jobs
     * FAILED while transitioning any associated OPEN/PROCESSING incidents to FAILED.
     */
    async reclaimStaleJobs(staleAfterMs = DEFAULT_STALE_AFTER_MS): Promise<number> {
        const staleCutoff = new Date(Date.now() - Math.max(0, staleAfterMs));

        // 1. Re-queue at most ONE stale job per (incident_id, job_type) with attempts < max_attempts
        // when no PENDING job already exists for that key (respects scheduled_jobs_pending_incident_type_uidx).
        const requeued = await this.prisma.$queryRaw<ReclaimedRow[]>`
            UPDATE scheduled_jobs sj
            SET
                status = 'PENDING'::"JobStatus",
                scheduled_at = NOW(),
                locked_at = NULL,
                locked_by = NULL,
                last_error = COALESCE(sj.last_error, 'Worker lock expired (stale job reclaimed)'),
                updated_at = NOW()
            WHERE sj.id IN (
                SELECT DISTINCT ON (c.incident_id, c.job_type) c.id
                FROM scheduled_jobs c
                WHERE c.status = 'PROCESSING'::"JobStatus"
                  AND c.locked_at IS NOT NULL
                  AND c.locked_at < ${staleCutoff}::timestamptz
                  AND c.attempts < c.max_attempts
                  AND NOT EXISTS (
                      SELECT 1
                      FROM scheduled_jobs p
                      WHERE p.incident_id = c.incident_id
                        AND p.job_type = c.job_type
                        AND p.status = 'PENDING'::"JobStatus"
                  )
                ORDER BY c.incident_id, c.job_type, c.scheduled_at ASC, c.locked_at ASC
            )
            AND sj.attempts < sj.max_attempts
            RETURNING sj.id
        `;

        // 2. If a newer PENDING job of the same (incident_id, job_type) already exists (or was
        // just promoted above), close out duplicate stale PROCESSING rows cleanly.
        const superseded = await this.prisma.$queryRaw<ReclaimedRow[]>`
            UPDATE scheduled_jobs sj
            SET
                status = 'COMPLETED'::"JobStatus",
                locked_at = NULL,
                locked_by = NULL,
                last_error = COALESCE(sj.last_error, 'Superseded duplicate stale PROCESSING job'),
                updated_at = NOW()
            WHERE sj.status = 'PROCESSING'::"JobStatus"
              AND sj.locked_at IS NOT NULL
              AND sj.locked_at < ${staleCutoff}::timestamptz
              AND sj.attempts < sj.max_attempts
            RETURNING sj.id
        `;

        // 3. Fail exhausted stale jobs (attempts >= max_attempts)
        const exhausted = await this.prisma.$queryRaw<ExhaustedRow[]>`
            UPDATE scheduled_jobs
            SET
                status = 'FAILED'::"JobStatus",
                locked_at = NULL,
                locked_by = NULL,
                last_error = COALESCE(last_error, 'Job exceeded max_attempts after worker lock expired'),
                updated_at = NOW()
            WHERE status = 'PROCESSING'::"JobStatus"
              AND locked_at IS NOT NULL
              AND locked_at < ${staleCutoff}::timestamptz
              AND attempts >= max_attempts
            RETURNING id, incident_id
        `;

        if (exhausted.length > 0) {
            const incidentIds = Array.from(new Set(exhausted.map((row) => row.incident_id)));
            await this.prisma.incident.updateMany({
                where: {
                    id: { in: incidentIds },
                    status: { in: ['OPEN', 'PROCESSING'] },
                },
                data: {
                    status: 'FAILED',
                    failure_reason:
                        'Analysis job exceeded maximum retry attempts after worker lock expired',
                },
            });
            this.logger?.error(
                { exhaustedJobIds: exhausted.map((r) => r.id), incidentIds },
                '[JobQueue] Marked exhausted stale jobs and associated incidents as FAILED'
            );
        }

        const totalReclaimed = requeued.length + superseded.length + exhausted.length;
        if (totalReclaimed > 0) {
            this.logger?.warn(
                {
                    requeued: requeued.length,
                    superseded: superseded.length,
                    exhausted: exhausted.length,
                },
                '[JobQueue] Reclaimed stale PROCESSING jobs'
            );
        }

        return totalReclaimed;
    }

    /**
     * Marks a claimed job as COMPLETED and clears its worker lock.
     */
    async completeJob(jobId: string): Promise<void> {
        await this.prisma.scheduledJob.update({
            where: { id: jobId },
            data: {
                status: 'COMPLETED',
                locked_at: null,
                locked_by: null,
            },
        });
    }

    /**
     * Re-queues a failed job with exponential backoff (base * 2^(attempts - 1))
     * while attempts < max_attempts. When attempts are exhausted, marks the job
     * FAILED and transitions any OPEN/PROCESSING incident to FAILED with failure_reason.
     */
    async retryOrFailJob(
        job: RetryableJob,
        errorMessage: string,
        backoffBaseMs = DEFAULT_BACKOFF_BASE_MS
    ): Promise<RetryOrFailOutcome> {
        if (job.attempts < job.max_attempts) {
            const exponent = Math.max(0, job.attempts - 1);
            const delayMs = Math.max(0, backoffBaseMs) * Math.pow(2, exponent);
            const nextScheduledAt = new Date(Date.now() + delayMs);

            try {
                await this.prisma.scheduledJob.update({
                    where: { id: job.id },
                    data: {
                        status: 'PENDING',
                        scheduled_at: nextScheduledAt,
                        last_error: errorMessage,
                        locked_at: null,
                        locked_by: null,
                    },
                });
            } catch (err: unknown) {
                const prismaErr = err as { code?: string };
                if (prismaErr?.code === 'P2002') {
                    // A newer PENDING job already exists for (incident_id, job_type)
                    await this.prisma.scheduledJob.update({
                        where: { id: job.id },
                        data: {
                            status: 'COMPLETED',
                            last_error: errorMessage,
                            locked_at: null,
                            locked_by: null,
                        },
                    });
                } else {
                    throw err;
                }
            }

            this.logger?.warn(
                {
                    jobId: job.id,
                    incidentId: job.incident_id,
                    attempts: job.attempts,
                    maxAttempts: job.max_attempts,
                    nextScheduledAt: nextScheduledAt.toISOString(),
                    errorMessage,
                },
                '[JobQueue] Re-queued failed job with exponential backoff'
            );

            return 'RETRIED';
        }

        await this.prisma.scheduledJob.update({
            where: { id: job.id },
            data: {
                status: 'FAILED',
                last_error: errorMessage,
                locked_at: null,
                locked_by: null,
            },
        });

        await this.prisma.incident.updateMany({
            where: {
                id: job.incident_id,
                status: { in: ['OPEN', 'PROCESSING'] },
            },
            data: {
                status: 'FAILED',
                failure_reason: errorMessage,
            },
        });

        this.logger?.error(
            {
                jobId: job.id,
                incidentId: job.incident_id,
                attempts: job.attempts,
                maxAttempts: job.max_attempts,
                errorMessage,
            },
            '[JobQueue] Job exhausted retries; marked job and incident FAILED'
        );

        return 'FAILED';
    }
}
