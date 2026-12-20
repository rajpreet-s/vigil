import { describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { IncidentStatus, JobStatus, JobType, PrismaClient, ScheduledJob } from '@prisma/client';
import { JobQueue } from '../JobQueue.js';
import { IncidentCoordinator } from '../IncidentCoordinator.js';
import { JobWorker } from '../../../plugins/jobWorker.js';
import { INCIDENT_HARD_MAX_DURATION_MS } from '../../../constants/timerConstants.js';

interface IncidentRow {
    id: string;
    thread_id: string;
    status: IncidentStatus;
    org_id: string | null;
    services_affected: string[];
    blast_radius: string[];
    started_at: Date;
    updated_at: Date;
    resolved_at: Date | null;
    mttr_seconds: number | null;
    auto_resolved: boolean;
    failure_reason: string | null;
}

interface AnomalyRow {
    id: string;
    metric_name: string;
    service_name: string;
    severity: string;
    detected_at: Date;
    raw_payload: Record<string, unknown>;
    incident_id: string | null;
    processed: boolean;
    alert_status?: string;
    resolved_at?: Date | null;
    org_id: string;
}

interface JobRow extends ScheduledJob {
    job_type: JobType;
    status: JobStatus;
}

/**
 * In-memory Postgres test double modeling scheduled_jobs partial unique index,
 * FOR UPDATE SKIP LOCKED row locking, and incidents/anomalies tables.
 */
function createInMemoryQueueDb() {
    const jobs = new Map<string, JobRow>();
    const incidents = new Map<string, IncidentRow>();
    const anomalies = new Map<string, AnomalyRow>();
    const rowLocks = new Set<string>();

    function findPendingJob(incidentId: string, jobType: JobType): JobRow | undefined {
        for (const job of jobs.values()) {
            if (
                job.incident_id === incidentId &&
                job.job_type === jobType &&
                job.status === 'PENDING'
            ) {
                return job;
            }
        }
        return undefined;
    }

    function extractSqlStringsAndValues(
        query: TemplateStringsArray | { strings: string[]; values: unknown[] },
        values: unknown[]
    ): { sql: string; params: unknown[] } {
        if (Array.isArray(query)) {
            return { sql: query.join(' ? '), params: values };
        }
        if ('strings' in query && Array.isArray(query.strings)) {
            return { sql: query.strings.join(' ? '), params: query.values ?? [] };
        }
        return { sql: String(query), params: values };
    }

    const prisma = {
        $queryRaw: async (query: TemplateStringsArray, ...values: unknown[]) => {
            const { sql, params } = extractSqlStringsAndValues(query, values);

            // 1. scheduleSettleJob upsert
            if (sql.includes('INSERT INTO scheduled_jobs') && sql.includes("'SETTLE_INCIDENT'")) {
                const incidentId = params[0] as string;
                const orgId = (params[1] as string | null) ?? null;
                const targetTime = new Date(params[2] as Date | string);
                const maxAttempts = Number(params[3] ?? 5);

                const existing = findPendingJob(incidentId, 'SETTLE_INCIDENT');
                const now = new Date();
                if (existing) {
                    existing.scheduled_at = targetTime;
                    existing.org_id = orgId ?? existing.org_id;
                    existing.updated_at = now;
                    return [{ scheduled_at: existing.scheduled_at }];
                }

                const id = randomUUID();
                const row: JobRow = {
                    id,
                    job_type: 'SETTLE_INCIDENT',
                    status: 'PENDING',
                    incident_id: incidentId,
                    org_id: orgId,
                    payload: null,
                    scheduled_at: targetTime,
                    attempts: 0,
                    max_attempts: maxAttempts,
                    last_error: null,
                    locked_at: null,
                    locked_by: null,
                    created_at: now,
                    updated_at: now,
                };
                jobs.set(id, row);
                return [{ scheduled_at: row.scheduled_at }];
            }

            // 2. claimDueJobs (FOR UPDATE SKIP LOCKED)
            if (sql.includes('FOR UPDATE SKIP LOCKED')) {
                const workerId = params[0] as string;
                const limit = Number(params[1] ?? 10);
                const now = new Date();

                const due = Array.from(jobs.values())
                    .filter(
                        (j) =>
                            j.status === 'PENDING' &&
                            j.scheduled_at.getTime() <= now.getTime() &&
                            !rowLocks.has(j.id)
                    )
                    .sort((a, b) => a.scheduled_at.getTime() - b.scheduled_at.getTime())
                    .slice(0, limit);

                for (const j of due) {
                    rowLocks.add(j.id);
                }

                // Yield microtask to genuinely test concurrent workers racing on claimDueJobs
                await Promise.resolve();

                const claimed: JobRow[] = [];
                try {
                    for (const j of due) {
                        if (j.status !== 'PENDING') continue;
                        j.status = 'PROCESSING';
                        j.locked_at = now;
                        j.locked_by = workerId;
                        j.attempts += 1;
                        j.updated_at = now;
                        claimed.push({ ...j });
                    }
                } finally {
                    for (const j of due) {
                        rowLocks.delete(j.id);
                    }
                }

                return claimed;
            }

            // 3. reclaimStaleJobs: re-queue attempts < max_attempts (with DISTINCT ON + 23505 guard)
            if (
                sql.includes("status = 'PENDING'") &&
                sql.includes('sj.attempts < sj.max_attempts')
            ) {
                const cutoff = new Date(params[0] as Date | string);
                const now = new Date();
                let matched = Array.from(jobs.values()).filter(
                    (j) =>
                        j.status === 'PROCESSING' &&
                        j.locked_at !== null &&
                        j.locked_at.getTime() < cutoff.getTime() &&
                        j.attempts < j.max_attempts &&
                        !findPendingJob(j.incident_id, j.job_type)
                );

                if (sql.includes('DISTINCT ON')) {
                    const sorted = [...matched].sort(
                        (a, b) =>
                            a.scheduled_at.getTime() - b.scheduled_at.getTime() ||
                            (a.locked_at?.getTime() ?? 0) - (b.locked_at?.getTime() ?? 0)
                    );
                    const seen = new Set<string>();
                    matched = sorted.filter((j) => {
                        const key = `${j.incident_id}::${j.job_type}`;
                        if (seen.has(key)) return false;
                        seen.add(key);
                        return true;
                    });
                }

                const pendingKeys = new Set(
                    Array.from(jobs.values())
                        .filter((j) => j.status === 'PENDING')
                        .map((j) => `${j.incident_id}::${j.job_type}`)
                );
                for (const j of matched) {
                    const key = `${j.incident_id}::${j.job_type}`;
                    if (pendingKeys.has(key)) {
                        const err = new Error(
                            'duplicate key value violates unique constraint "scheduled_jobs_pending_incident_type_uidx"'
                        ) as Error & { code?: string };
                        err.code = '23505';
                        throw err;
                    }
                    pendingKeys.add(key);
                }

                const rows: Array<{ id: string }> = [];
                for (const j of matched) {
                    j.status = 'PENDING';
                    j.scheduled_at = now;
                    j.locked_at = null;
                    j.locked_by = null;
                    j.last_error = j.last_error ?? 'Worker lock expired (stale job reclaimed)';
                    j.updated_at = now;
                    rows.push({ id: j.id });
                }
                return rows;
            }

            // 4. reclaimStaleJobs: supersede duplicate stale PROCESSING rows
            if (
                sql.includes("status = 'COMPLETED'") &&
                sql.includes('sj.attempts < sj.max_attempts')
            ) {
                const cutoff = new Date(params[0] as Date | string);
                const now = new Date();
                const rows: Array<{ id: string }> = [];
                for (const j of jobs.values()) {
                    if (
                        j.status === 'PROCESSING' &&
                        j.locked_at !== null &&
                        j.locked_at.getTime() < cutoff.getTime() &&
                        j.attempts < j.max_attempts
                    ) {
                        j.status = 'COMPLETED';
                        j.locked_at = null;
                        j.locked_by = null;
                        j.last_error =
                            j.last_error ?? 'Superseded by newer pending job after stale lock';
                        j.updated_at = now;
                        rows.push({ id: j.id });
                    }
                }
                return rows;
            }

            // 5. reclaimStaleJobs: fail exhausted jobs
            if (sql.includes("status = 'FAILED'") && sql.includes('attempts >= max_attempts')) {
                const cutoff = new Date(params[0] as Date | string);
                const now = new Date();
                const rows: Array<{ id: string; incident_id: string }> = [];
                for (const j of jobs.values()) {
                    if (
                        j.status === 'PROCESSING' &&
                        j.locked_at !== null &&
                        j.locked_at.getTime() < cutoff.getTime() &&
                        j.attempts >= j.max_attempts
                    ) {
                        j.status = 'FAILED';
                        j.locked_at = null;
                        j.locked_by = null;
                        j.last_error =
                            j.last_error ?? 'Job exceeded max_attempts after worker lock expired';
                        j.updated_at = now;
                        rows.push({ id: j.id, incident_id: j.incident_id });
                    }
                }
                return rows;
            }

            throw new Error(`Unexpected $queryRaw SQL in test mock: ${sql}`);
        },

        $executeRaw: async (query: TemplateStringsArray, ...values: unknown[]) => {
            const { sql, params } = extractSqlStringsAndValues(query, values);

            if (sql.includes('INSERT INTO scheduled_jobs') && sql.includes("'ANALYZE_INCIDENT'")) {
                const incidentId = params[0] as string;
                const orgId = (params[1] as string | null) ?? null;
                const scheduledAt = new Date(params[2] as Date | string);
                const maxAttempts = Number(params[3] ?? 5);

                const existing = findPendingJob(incidentId, 'ANALYZE_INCIDENT');
                const now = new Date();
                if (existing) {
                    existing.scheduled_at =
                        existing.scheduled_at.getTime() <= scheduledAt.getTime()
                            ? existing.scheduled_at
                            : scheduledAt;
                    existing.org_id = orgId ?? existing.org_id;
                    existing.updated_at = now;
                    return 1;
                }

                const id = randomUUID();
                jobs.set(id, {
                    id,
                    job_type: 'ANALYZE_INCIDENT',
                    status: 'PENDING',
                    incident_id: incidentId,
                    org_id: orgId,
                    payload: null,
                    scheduled_at: scheduledAt,
                    attempts: 0,
                    max_attempts: maxAttempts,
                    last_error: null,
                    locked_at: null,
                    locked_by: null,
                    created_at: now,
                    updated_at: now,
                });
                return 1;
            }

            throw new Error(`Unexpected $executeRaw SQL in test mock: ${sql}`);
        },

        scheduledJob: {
            findFirst: async ({ where }: { where: Record<string, unknown> }) => {
                const statuses = (where.status as { in?: JobStatus[] } | undefined)?.in;
                for (const j of jobs.values()) {
                    if (
                        j.incident_id === where.incident_id &&
                        j.job_type === where.job_type &&
                        (!statuses || statuses.includes(j.status))
                    ) {
                        return { ...j };
                    }
                }
                return null;
            },
            update: async ({
                where,
                data,
            }: {
                where: { id: string };
                data: Partial<JobRow>;
            }) => {
                const job = jobs.get(where.id);
                if (!job) throw new Error(`Job ${where.id} not found`);
                if (data.status === 'PENDING') {
                    const conflict = findPendingJob(job.incident_id, job.job_type);
                    if (conflict && conflict.id !== job.id) {
                        const err = new Error('Unique constraint failed') as Error & {
                            code?: string;
                        };
                        err.code = 'P2002';
                        throw err;
                    }
                }
                Object.assign(job, data, { updated_at: new Date() });
                return { ...job };
            },
        },

        incident: {
            findMany: async ({
                where,
            }: {
                where: { status?: { in?: IncidentStatus[] }; org_id?: string };
            }) => {
                const statuses = where.status?.in;
                return Array.from(incidents.values())
                    .filter((inc) => {
                        if (statuses && !statuses.includes(inc.status)) return false;
                        if (where.org_id && inc.org_id !== where.org_id) return false;
                        return true;
                    })
                    .map((inc) => ({ ...inc, anomalies: [] }));
            },
            findUnique: async ({ where }: { where: { id: string } }) => {
                const inc = incidents.get(where.id);
                return inc ? { ...inc } : null;
            },
            create: async ({ data }: { data: Partial<IncidentRow> & { id?: string } }) => {
                const id = data.id ?? randomUUID();
                const row: IncidentRow = {
                    id,
                    thread_id: data.thread_id ?? id,
                    status: data.status ?? 'OPEN',
                    org_id: data.org_id ?? null,
                    services_affected: data.services_affected ?? [],
                    blast_radius: data.blast_radius ?? [],
                    started_at: data.started_at ?? new Date(),
                    updated_at: data.updated_at ?? new Date(),
                    resolved_at: data.resolved_at ?? null,
                    mttr_seconds: data.mttr_seconds ?? null,
                    auto_resolved: data.auto_resolved ?? false,
                    failure_reason: data.failure_reason ?? null,
                };
                incidents.set(id, row);
                return { ...row };
            },
            update: async ({
                where,
                data,
            }: {
                where: { id: string };
                data: Partial<IncidentRow>;
            }) => {
                const inc = incidents.get(where.id);
                if (!inc) throw new Error(`Incident ${where.id} not found`);
                Object.assign(inc, data);
                return { ...inc };
            },
            updateMany: async ({
                where,
                data,
            }: {
                where: {
                    id?: string | { in: string[] };
                    status?: IncidentStatus | { in: IncidentStatus[] };
                };
                data: Partial<IncidentRow>;
            }) => {
                const idList =
                    typeof where.id === 'string'
                        ? [where.id]
                        : where.id && 'in' in where.id
                          ? where.id.in
                          : null;
                const statusList =
                    typeof where.status === 'string'
                        ? [where.status]
                        : where.status && 'in' in where.status
                          ? where.status.in
                          : null;

                let count = 0;
                for (const inc of incidents.values()) {
                    if (idList && !idList.includes(inc.id)) continue;
                    if (statusList && !statusList.includes(inc.status)) continue;
                    Object.assign(inc, data, { updated_at: new Date() });
                    count += 1;
                }
                return { count };
            },
        },

        anomaly: {
            findUnique: async ({ where }: { where: { id: string } }) => {
                const a = anomalies.get(where.id);
                return a ? { ...a } : null;
            },
            update: async ({
                where,
                data,
            }: {
                where: { id: string };
                data: Partial<AnomalyRow>;
            }) => {
                const a = anomalies.get(where.id);
                if (!a) throw new Error(`Anomaly ${where.id} not found`);
                Object.assign(a, data);
                return { ...a };
            },
        },

        topology: {
            findMany: async () => [],
        },
    };

    return {
        prisma: prisma as unknown as PrismaClient,
        jobs,
        incidents,
        anomalies,
    };
}

describe('JobQueue & IncidentCoordinator durable scheduling', () => {
    it('removes in-memory activeTimers and survives coordinator restart', async () => {
        expect('activeTimers' in IncidentCoordinator).toBe(false);

        const db = createInMemoryQueueDb();
        const orgId = randomUUID();
        const anomalyId = randomUUID();
        const detectedAt = new Date();

        db.anomalies.set(anomalyId, {
            id: anomalyId,
            metric_name: 'error_rate',
            service_name: 'api-service',
            severity: 'CRITICAL',
            detected_at: detectedAt,
            raw_payload: {},
            incident_id: null,
            processed: false,
            org_id: orgId,
        });

        // Process 1: IncidentCoordinator creates incident + durable SETTLE_INCIDENT job
        const coordinatorBeforeRestart = new IncidentCoordinator(anomalyId, db.prisma);
        await coordinatorBeforeRestart.coordinate();

        expect(db.incidents.size).toBe(1);
        expect(db.jobs.size).toBe(1);
        const [persistedJob] = Array.from(db.jobs.values());
        expect(persistedJob).toBeDefined();
        expect(persistedJob!.job_type).toBe('SETTLE_INCIDENT');
        expect(persistedJob!.status).toBe('PENDING');

        // Simulate time advancing past settle delay and process restarting (brand-new worker)
        persistedJob!.scheduled_at = new Date(Date.now() - 1_000);

        const fetchSpy = vi.fn(async () => new Response(JSON.stringify({ status: 'accepted' }), { status: 202 }));
        const restartedWorker = new JobWorker(db.prisma, undefined, {
            workerId: 'restarted-pod-2',
            triggerOptions: {
                agentUrl: 'http://agent.test:3001',
                fetchImpl: fetchSpy as unknown as typeof fetch,
            },
        });

        const result = await restartedWorker.tick();
        expect(result.claimed).toBe(1);
        expect(result.completed).toBe(1);
        expect(fetchSpy).toHaveBeenCalledTimes(1);

        const [incident] = Array.from(db.incidents.values());
        expect(incident!.status).toBe('PROCESSING');
        expect(persistedJob!.status).toBe('COMPLETED');
        expect(persistedJob!.attempts).toBe(1);
    });

    it('debounces settle jobs via ON CONFLICT and clamps to maxDeadline', async () => {
        const db = createInMemoryQueueDb();
        const queue = new JobQueue(db.prisma);
        const incidentId = randomUUID();
        const orgId = randomUUID();
        const maxDeadline = new Date(Date.now() + 30_000);

        const firstScheduled = await queue.scheduleSettleJob(incidentId, orgId, 10_000, maxDeadline);
        expect(firstScheduled.getTime()).toBeLessThanOrEqual(maxDeadline.getTime());

        // Second debounce extends beyond maxDeadline -> must clamp to maxDeadline
        const secondScheduled = await queue.scheduleSettleJob(incidentId, orgId, 120_000, maxDeadline);
        expect(secondScheduled.getTime()).toBe(maxDeadline.getTime());
        expect(db.jobs.size).toBe(1);
    });

    it('schedules immediate SETTLE_INCIDENT when IncidentCoordinator sees hardMax reached and none active', async () => {
        const db = createInMemoryQueueDb();
        const orgId = randomUUID();
        const anomalyId = randomUUID();
        const oldStart = new Date(Date.now() - INCIDENT_HARD_MAX_DURATION_MS - 5_000);

        const incidentId = randomUUID();
        db.incidents.set(incidentId, {
            id: incidentId,
            thread_id: incidentId,
            status: 'OPEN',
            org_id: orgId,
            services_affected: ['api-service'],
            blast_radius: ['api-service'],
            started_at: oldStart,
            updated_at: oldStart,
            resolved_at: null,
            mttr_seconds: null,
            auto_resolved: false,
            failure_reason: null,
        });
        db.anomalies.set(anomalyId, {
            id: anomalyId,
            metric_name: 'p99_latency_ms',
            service_name: 'api-service',
            severity: 'CRITICAL',
            detected_at: new Date(),
            raw_payload: {},
            incident_id: null,
            processed: false,
            org_id: orgId,
        });

        const coordinator = new IncidentCoordinator(anomalyId, db.prisma);
        await coordinator.coordinate();

        const [job] = Array.from(db.jobs.values());
        expect(job).toBeDefined();
        expect(job!.job_type).toBe('SETTLE_INCIDENT');
        expect(job!.scheduled_at.getTime()).toBeLessThanOrEqual(Date.now() + 500);
    });

    it('prevents concurrent workers from double-firing the same due job (SKIP LOCKED)', async () => {
        const db = createInMemoryQueueDb();
        const queue = new JobQueue(db.prisma);
        const orgId = randomUUID();
        const incidentId = randomUUID();

        db.incidents.set(incidentId, {
            id: incidentId,
            thread_id: incidentId,
            status: 'OPEN',
            org_id: orgId,
            services_affected: ['checkout-service'],
            blast_radius: ['checkout-service'],
            started_at: new Date(Date.now() - 20_000),
            updated_at: new Date(Date.now() - 20_000),
            resolved_at: null,
            mttr_seconds: null,
            auto_resolved: false,
            failure_reason: null,
        });

        // Enqueue a job already due
        await queue.scheduleSettleJob(incidentId, orgId, 0, new Date(Date.now() + 60_000));

        const fetchSpy = vi.fn(async () => new Response(JSON.stringify({ status: 'accepted' }), { status: 202 }));
        const workerA = new JobWorker(db.prisma, undefined, {
            workerId: 'replica-a',
            triggerOptions: {
                agentUrl: 'http://agent.test:3001',
                fetchImpl: fetchSpy as unknown as typeof fetch,
            },
        });
        const workerB = new JobWorker(db.prisma, undefined, {
            workerId: 'replica-b',
            triggerOptions: {
                agentUrl: 'http://agent.test:3001',
                fetchImpl: fetchSpy as unknown as typeof fetch,
            },
        });

        const [resA, resB] = await Promise.all([workerA.tick(), workerB.tick()]);

        expect(resA.claimed + resB.claimed).toBe(1);
        expect(resA.completed + resB.completed).toBe(1);
        expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it('reclaims stale PROCESSING jobs and transitions exhausted incidents to FAILED', async () => {
        const db = createInMemoryQueueDb();
        const queue = new JobQueue(db.prisma);

        const incRetryable = randomUUID();
        const incExhausted = randomUUID();
        db.incidents.set(incRetryable, {
            id: incRetryable,
            thread_id: incRetryable,
            status: 'PROCESSING',
            org_id: null,
            services_affected: ['svc-a'],
            blast_radius: ['svc-a'],
            started_at: new Date(Date.now() - 120_000),
            updated_at: new Date(Date.now() - 120_000),
            resolved_at: null,
            mttr_seconds: null,
            auto_resolved: false,
            failure_reason: null,
        });
        db.incidents.set(incExhausted, {
            id: incExhausted,
            thread_id: incExhausted,
            status: 'PROCESSING',
            org_id: null,
            services_affected: ['svc-b'],
            blast_radius: ['svc-b'],
            started_at: new Date(Date.now() - 120_000),
            updated_at: new Date(Date.now() - 120_000),
            resolved_at: null,
            mttr_seconds: null,
            auto_resolved: false,
            failure_reason: null,
        });

        const staleTime = new Date(Date.now() - 90_000);
        const jobRetryableId = randomUUID();
        const jobExhaustedId = randomUUID();

        db.jobs.set(jobRetryableId, {
            id: jobRetryableId,
            job_type: 'ANALYZE_INCIDENT',
            status: 'PROCESSING',
            incident_id: incRetryable,
            org_id: null,
            payload: null,
            scheduled_at: staleTime,
            attempts: 2,
            max_attempts: 5,
            last_error: null,
            locked_at: staleTime,
            locked_by: 'crashed-pod-1',
            created_at: staleTime,
            updated_at: staleTime,
        });
        db.jobs.set(jobExhaustedId, {
            id: jobExhaustedId,
            job_type: 'ANALYZE_INCIDENT',
            status: 'PROCESSING',
            incident_id: incExhausted,
            org_id: null,
            payload: null,
            scheduled_at: staleTime,
            attempts: 5,
            max_attempts: 5,
            last_error: 'Previous timeout',
            locked_at: staleTime,
            locked_by: 'crashed-pod-2',
            created_at: staleTime,
            updated_at: staleTime,
        });

        const reclaimed = await queue.reclaimStaleJobs(60_000);
        expect(reclaimed).toBe(2);

        expect(db.jobs.get(jobRetryableId)!.status).toBe('PENDING');
        expect(db.jobs.get(jobRetryableId)!.locked_by).toBeNull();
        expect(db.incidents.get(incRetryable)!.status).toBe('PROCESSING');

        expect(db.jobs.get(jobExhaustedId)!.status).toBe('FAILED');
        expect(db.incidents.get(incExhausted)!.status).toBe('FAILED');
        expect(db.incidents.get(incExhausted)!.failure_reason).toContain('maximum retry attempts');
    });

    it('applies exponential backoff in retryOrFailJob and transitions incident to FAILED on exhaustion', async () => {
        const db = createInMemoryQueueDb();
        const queue = new JobQueue(db.prisma);
        const incidentId = randomUUID();
        const jobId = randomUUID();

        db.incidents.set(incidentId, {
            id: incidentId,
            thread_id: incidentId,
            status: 'PROCESSING',
            org_id: null,
            services_affected: ['auth-service'],
            blast_radius: ['auth-service'],
            started_at: new Date(),
            updated_at: new Date(),
            resolved_at: null,
            mttr_seconds: null,
            auto_resolved: false,
            failure_reason: null,
        });

        const job: JobRow = {
            id: jobId,
            job_type: 'ANALYZE_INCIDENT',
            status: 'PROCESSING',
            incident_id: incidentId,
            org_id: null,
            payload: null,
            scheduled_at: new Date(),
            attempts: 1,
            max_attempts: 3,
            last_error: null,
            locked_at: new Date(),
            locked_by: 'worker-1',
            created_at: new Date(),
            updated_at: new Date(),
        };
        db.jobs.set(jobId, job);

        const beforeAttempt1 = Date.now();
        const outcome1 = await queue.retryOrFailJob(job, 'HTTP 503', 1_000);
        expect(outcome1).toBe('RETRIED');
        expect(job.status).toBe('PENDING');
        expect(job.scheduled_at.getTime()).toBeGreaterThanOrEqual(beforeAttempt1 + 900);

        job.attempts = 2;
        job.status = 'PROCESSING';
        const beforeAttempt2 = Date.now();
        const outcome2 = await queue.retryOrFailJob(job, 'HTTP 503', 1_000);
        expect(outcome2).toBe('RETRIED');
        expect(job.scheduled_at.getTime()).toBeGreaterThanOrEqual(beforeAttempt2 + 1_800);

        job.attempts = 3;
        job.status = 'PROCESSING';
        const outcome3 = await queue.retryOrFailJob(job, 'Agent returned HTTP 503', 1_000);
        expect(outcome3).toBe('FAILED');
        expect(job.status).toBe('FAILED');
        expect(db.incidents.get(incidentId)!.status).toBe('FAILED');
        expect(db.incidents.get(incidentId)!.failure_reason).toBe('Agent returned HTTP 503');
    });

    it('creates RESOLVED incident without SETTLE_INCIDENT job when anomaly is already resolved', async () => {
        const db = createInMemoryQueueDb();
        const orgId = randomUUID();
        const anomalyId = randomUUID();
        const detectedAt = new Date(Date.now() - 45_000);
        const resolvedAt = new Date();

        db.anomalies.set(anomalyId, {
            id: anomalyId,
            metric_name: 'error_rate',
            service_name: 'api-service',
            severity: 'CRITICAL',
            detected_at: detectedAt,
            raw_payload: {},
            incident_id: null,
            processed: false,
            alert_status: 'resolved',
            resolved_at: resolvedAt,
            org_id: orgId,
        });

        const coordinator = new IncidentCoordinator(anomalyId, db.prisma);
        await coordinator.coordinate();

        expect(db.incidents.size).toBe(1);
        const [inc] = Array.from(db.incidents.values());
        expect(inc!.status).toBe('RESOLVED');
        expect(inc!.auto_resolved).toBe(true);
        expect(inc!.mttr_seconds).toBeGreaterThanOrEqual(44);
        expect(db.jobs.size).toBe(0);
    });
});
