import { describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { JobStatus, JobType, PrismaClient, ScheduledJob } from '@prisma/client';
import { JobQueue } from '../JobQueue.js';

interface JobRow extends ScheduledJob {
    job_type: JobType;
    status: JobStatus;
}

/**
 * Regression test for R2:
 * Models real PostgreSQL statement-level UPDATE semantics + partial unique index
 *   scheduled_jobs_pending_incident_type_uidx ON (incident_id, job_type) WHERE status = 'PENDING'
 *
 * When two stale PROCESSING rows exist for the same (incident_id, job_type) and
 * no PENDING row exists, reclaimStaleJobs() must NOT try to transition both rows
 * to PENDING in the same UPDATE (which triggers SQLSTATE 23505 in PostgreSQL).
 */
describe('JobQueue.reclaimStaleJobs duplicate stale PROCESSING regression', () => {
    it('reclaims multiple stale PROCESSING rows for the same (incident_id, job_type) without violating partial unique index', async () => {
        const incidentId = randomUUID();
        const orgId = randomUUID();
        const staleAt = new Date(Date.now() - 120_000);

        const jobs: JobRow[] = [
            {
                id: randomUUID(),
                job_type: 'SETTLE_INCIDENT',
                status: 'PROCESSING',
                incident_id: incidentId,
                org_id: orgId,
                payload: null,
                scheduled_at: staleAt,
                attempts: 1,
                max_attempts: 5,
                last_error: null,
                locked_at: staleAt,
                locked_by: 'crashed-pod-1',
                created_at: staleAt,
                updated_at: staleAt,
            },
            {
                id: randomUUID(),
                job_type: 'SETTLE_INCIDENT',
                status: 'PROCESSING',
                incident_id: incidentId,
                org_id: orgId,
                payload: null,
                scheduled_at: staleAt,
                attempts: 1,
                max_attempts: 5,
                last_error: null,
                locked_at: staleAt,
                locked_by: 'crashed-pod-2',
                created_at: staleAt,
                updated_at: staleAt,
            },
        ];

        const prismaMock = {
            $queryRaw: async (query: TemplateStringsArray, ...values: unknown[]) => {
                const sql = query.join(' ? ');

                // Query 1: re-queue stale PROCESSING -> PENDING
                if (sql.includes("status = 'PENDING'") && sql.includes('sj.attempts < sj.max_attempts')) {
                    const cutoff = new Date(values[0] as Date);
                    // PostgreSQL evaluates WHERE against statement snapshot before updating any row
                    let matched = jobs.filter((sj) => {
                        const hasPending = jobs.some(
                            (p) =>
                                p.incident_id === sj.incident_id &&
                                p.job_type === sj.job_type &&
                                p.status === 'PENDING'
                        );
                        return (
                            sj.status === 'PROCESSING' &&
                            sj.locked_at !== null &&
                            sj.locked_at.getTime() < cutoff.getTime() &&
                            sj.attempts < sj.max_attempts &&
                            !hasPending
                        );
                    });

                    // Honor DISTINCT ON (c.incident_id, c.job_type) ... ORDER BY ... scheduled_at ASC, locked_at ASC
                    if (sql.includes('DISTINCT ON')) {
                        const sorted = [...matched].sort(
                            (a, b) =>
                                a.scheduled_at.getTime() - b.scheduled_at.getTime() ||
                                (a.locked_at?.getTime() ?? 0) - (b.locked_at?.getTime() ?? 0)
                        );
                        const seen = new Set<string>();
                        matched = sorted.filter((row) => {
                            const key = `${row.incident_id}::${row.job_type}`;
                            if (seen.has(key)) return false;
                            seen.add(key);
                            return true;
                        });
                    }

                    // Apply updates and enforce scheduled_jobs_pending_incident_type_uidx
                    const pendingKeys = new Set(
                        jobs
                            .filter((j) => j.status === 'PENDING')
                            .map((j) => `${j.incident_id}::${j.job_type}`)
                    );
                    for (const row of matched) {
                        const key = `${row.incident_id}::${row.job_type}`;
                        if (pendingKeys.has(key)) {
                            const err = new Error(
                                'duplicate key value violates unique constraint "scheduled_jobs_pending_incident_type_uidx"'
                            ) as Error & { code?: string };
                            err.code = '23505';
                            throw err;
                        }
                        pendingKeys.add(key);
                    }

                    const now = new Date();
                    for (const row of matched) {
                        row.status = 'PENDING';
                        row.scheduled_at = now;
                        row.locked_at = null;
                        row.locked_by = null;
                    }
                    return matched.map((r) => ({ id: r.id }));
                }

                // Query 2: supersede duplicate stale PROCESSING -> COMPLETED
                if (sql.includes("status = 'COMPLETED'") && sql.includes('sj.attempts < sj.max_attempts')) {
                    const cutoff = new Date(values[0] as Date);
                    const matched = jobs.filter(
                        (sj) =>
                            sj.status === 'PROCESSING' &&
                            sj.locked_at !== null &&
                            sj.locked_at.getTime() < cutoff.getTime() &&
                            sj.attempts < sj.max_attempts
                    );
                    for (const row of matched) {
                        row.status = 'COMPLETED';
                        row.locked_at = null;
                        row.locked_by = null;
                    }
                    return matched.map((r) => ({ id: r.id }));
                }

                // Query 3: fail exhausted
                if (sql.includes("status = 'FAILED'") && sql.includes('attempts >= max_attempts')) {
                    return [];
                }

                return [];
            },
            incident: {
                updateMany: async () => ({ count: 0 }),
            },
        };

        const queue = new JobQueue(prismaMock as unknown as PrismaClient);
        const reclaimed = await queue.reclaimStaleJobs(60_000);

        expect(reclaimed).toBe(2);
        const pendingCount = jobs.filter((j) => j.status === 'PENDING').length;
        const completedCount = jobs.filter((j) => j.status === 'COMPLETED').length;
        expect(pendingCount).toBe(1);
        expect(completedCount).toBe(1);
    });
});
