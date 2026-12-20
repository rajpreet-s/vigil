import { describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { IncidentStatus, JobStatus, JobType, PrismaClient, ScheduledJob } from '@prisma/client';
import { triggerIncidentAnalysis } from '../IncidentAnalysisTrigger.js';
import { JobQueue } from '../JobQueue.js';
import { JobWorker } from '../../../plugins/jobWorker.js';

interface IncidentRow {
    id: string;
    thread_id: string;
    status: IncidentStatus;
    org_id: string | null;
    services_affected: string[];
    blast_radius: string[];
    started_at: Date;
    updated_at: Date;
    failure_reason: string | null;
}

interface JobRow extends ScheduledJob {
    job_type: JobType;
    status: JobStatus;
}

function createTriggerTestDb() {
    const jobs = new Map<string, JobRow>();
    const incidents = new Map<string, IncidentRow>();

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

            if (sql.includes('INSERT INTO scheduled_jobs') && sql.includes("'SETTLE_INCIDENT'")) {
                const incidentId = params[0] as string;
                const orgId = (params[1] as string | null) ?? null;
                const targetTime = new Date(params[2] as Date | string);
                const maxAttempts = Number(params[3] ?? 5);
                const now = new Date();

                const existing = findPendingJob(incidentId, 'SETTLE_INCIDENT');
                if (existing) {
                    existing.scheduled_at = targetTime;
                    existing.updated_at = now;
                    return [{ scheduled_at: existing.scheduled_at }];
                }

                const id = randomUUID();
                jobs.set(id, {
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
                });
                return [{ scheduled_at: targetTime }];
            }

            if (sql.includes('FOR UPDATE SKIP LOCKED')) {
                const workerId = params[0] as string;
                const limit = Number(params[1] ?? 10);
                const now = new Date();

                const due = Array.from(jobs.values())
                    .filter(
                        (j) =>
                            j.status === 'PENDING' &&
                            j.scheduled_at.getTime() <= now.getTime()
                    )
                    .sort((a, b) => a.scheduled_at.getTime() - b.scheduled_at.getTime())
                    .slice(0, limit);

                return due.map((j) => {
                    j.status = 'PROCESSING';
                    j.locked_at = now;
                    j.locked_by = workerId;
                    j.attempts += 1;
                    j.updated_at = now;
                    return { ...j };
                });
            }

            if (
                sql.includes("status = 'PENDING'") ||
                sql.includes("status = 'COMPLETED'") ||
                sql.includes("status = 'FAILED'")
            ) {
                return [];
            }

            throw new Error(`Unexpected $queryRaw SQL in trigger test mock: ${sql}`);
        },

        $executeRaw: async (query: TemplateStringsArray, ...values: unknown[]) => {
            const { sql, params } = extractSqlStringsAndValues(query, values);

            if (sql.includes('INSERT INTO scheduled_jobs') && sql.includes("'ANALYZE_INCIDENT'")) {
                const incidentId = params[0] as string;
                const orgId = (params[1] as string | null) ?? null;
                const scheduledAt = new Date(params[2] as Date | string);
                const maxAttempts = Number(params[3] ?? 5);
                const now = new Date();

                const existing = findPendingJob(incidentId, 'ANALYZE_INCIDENT');
                if (existing) {
                    existing.scheduled_at =
                        existing.scheduled_at.getTime() <= scheduledAt.getTime()
                            ? existing.scheduled_at
                            : scheduledAt;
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

            throw new Error(`Unexpected $executeRaw SQL in trigger test mock: ${sql}`);
        },

        scheduledJob: {
            findFirst: async () => null,
            update: async ({
                where,
                data,
            }: {
                where: { id: string };
                data: Partial<JobRow>;
            }) => {
                const job = jobs.get(where.id);
                if (!job) throw new Error(`Job ${where.id} not found`);
                Object.assign(job, data, { updated_at: new Date() });
                return { ...job };
            },
        },

        incident: {
            findUnique: async ({ where }: { where: { id: string } }) => {
                const inc = incidents.get(where.id);
                return inc ? { ...inc } : null;
            },
            updateMany: async ({
                where,
                data,
            }: {
                where: {
                    id?: string;
                    status?: IncidentStatus | { in: IncidentStatus[] };
                };
                data: Partial<IncidentRow>;
            }) => {
                const statusList =
                    typeof where.status === 'string'
                        ? [where.status]
                        : where.status && 'in' in where.status
                          ? where.status.in
                          : null;

                let count = 0;
                for (const inc of incidents.values()) {
                    if (where.id && inc.id !== where.id) continue;
                    if (statusList && !statusList.includes(inc.status)) continue;
                    Object.assign(inc, data, { updated_at: new Date() });
                    count += 1;
                }
                return { count };
            },
        },
    };

    return {
        prisma: prisma as unknown as PrismaClient,
        jobs,
        incidents,
    };
}

describe('IncidentAnalysisTrigger resilience', () => {
    it('atomically claims OPEN -> PROCESSING and sends POST with AbortSignal timeout', async () => {
        const db = createTriggerTestDb();
        const incidentId = randomUUID();
        db.incidents.set(incidentId, {
            id: incidentId,
            thread_id: incidentId,
            status: 'OPEN',
            org_id: randomUUID(),
            services_affected: ['api-service'],
            blast_radius: ['api-service'],
            started_at: new Date(),
            updated_at: new Date(),
            failure_reason: null,
        });

        const fetchSpy = vi.fn(async (_url: string, init?: RequestInit) => {
            expect(init?.method).toBe('POST');
            expect(init?.signal).toBeInstanceOf(AbortSignal);
            return new Response(JSON.stringify({ status: 'accepted' }), { status: 202 });
        });

        await triggerIncidentAnalysis(incidentId, db.prisma, undefined, {
            agentUrl: 'http://agent.test:3001',
            fetchImpl: fetchSpy as unknown as typeof fetch,
        });

        expect(fetchSpy).toHaveBeenCalledTimes(1);
        expect(fetchSpy.mock.calls[0]?.[0]).toBe(`http://agent.test:3001/analyze/${incidentId}`);
        expect(db.incidents.get(incidentId)!.status).toBe('PROCESSING');

        // A duplicate non-retry trigger skips once already PROCESSING
        await triggerIncidentAnalysis(incidentId, db.prisma, undefined, {
            allowProcessing: false,
            agentUrl: 'http://agent.test:3001',
            fetchImpl: fetchSpy as unknown as typeof fetch,
        });
        expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it('retries on 503 failure injection and transitions PROCESSING -> FAILED when exhausted', async () => {
        const db = createTriggerTestDb();
        const queue = new JobQueue(db.prisma);
        const incidentId = randomUUID();
        const orgId = randomUUID();

        db.incidents.set(incidentId, {
            id: incidentId,
            thread_id: incidentId,
            status: 'OPEN',
            org_id: orgId,
            services_affected: ['postgres-db'],
            blast_radius: ['postgres-db'],
            started_at: new Date(),
            updated_at: new Date(),
            failure_reason: null,
        });

        // Initial due SETTLE_INCIDENT job
        await queue.scheduleSettleJob(incidentId, orgId, 0, new Date(Date.now() + 60_000));

        const fetch503 = vi.fn(
            async () => new Response('Agent overloaded', { status: 503 })
        );

        const worker = new JobWorker(db.prisma, undefined, {
            workerId: 'worker-503-test',
            backoffBaseMs: 1_000,
            jobQueue: queue,
            triggerOptions: {
                agentUrl: 'http://agent.test:3001',
                fetchImpl: fetch503 as unknown as typeof fetch,
            },
        });

        // Tick 1: SETTLE_INCIDENT claims OPEN -> PROCESSING, hits 503, enqueues ANALYZE_INCIDENT retry
        const settleResult = await worker.tick();
        expect(settleResult.claimed).toBe(1);
        expect(settleResult.completed).toBe(1);
        expect(db.incidents.get(incidentId)!.status).toBe('PROCESSING');

        const analyzeJob = Array.from(db.jobs.values()).find(
            (j) => j.job_type === 'ANALYZE_INCIDENT'
        );
        expect(analyzeJob).toBeDefined();
        analyzeJob!.max_attempts = 3;

        // Drive retries until max_attempts exhausted (3 attempts)
        for (let attempt = 1; attempt <= 3; attempt++) {
            analyzeJob!.scheduled_at = new Date(Date.now() - 10);
            const res = await worker.tick();
            expect(res.claimed).toBe(1);
            if (attempt < 3) {
                expect(res.retried).toBe(1);
                expect(analyzeJob!.status).toBe('PENDING');
                expect(db.incidents.get(incidentId)!.status).toBe('PROCESSING');
            } else {
                expect(res.failed).toBe(1);
                expect(analyzeJob!.status).toBe('FAILED');
            }
        }

        // Incident must NOT remain stuck in PROCESSING
        const finalIncident = db.incidents.get(incidentId)!;
        expect(finalIncident.status).toBe('FAILED');
        expect(finalIncident.failure_reason).toContain('HTTP 503');
        expect(fetch503).toHaveBeenCalledTimes(4); // 1 settle + 3 analyze retries
    });

    it('recovers from transient network error when agent succeeds on ANALYZE_INCIDENT retry', async () => {
        const db = createTriggerTestDb();
        const queue = new JobQueue(db.prisma);
        const incidentId = randomUUID();
        const orgId = randomUUID();

        db.incidents.set(incidentId, {
            id: incidentId,
            thread_id: incidentId,
            status: 'OPEN',
            org_id: orgId,
            services_affected: ['redis-cache'],
            blast_radius: ['redis-cache'],
            started_at: new Date(),
            updated_at: new Date(),
            failure_reason: null,
        });

        await queue.scheduleSettleJob(incidentId, orgId, 0, new Date(Date.now() + 60_000));

        let callCount = 0;
        const flakyFetch = vi.fn(async () => {
            callCount += 1;
            if (callCount === 1) {
                throw new Error('connect ECONNREFUSED 127.0.0.1:3001');
            }
            return new Response(JSON.stringify({ status: 'accepted' }), { status: 202 });
        });

        const worker = new JobWorker(db.prisma, undefined, {
            workerId: 'worker-recovery-test',
            backoffBaseMs: 1_000,
            jobQueue: queue,
            triggerOptions: {
                agentUrl: 'http://agent.test:3001',
                fetchImpl: flakyFetch as unknown as typeof fetch,
            },
        });

        // Tick 1: SETTLE_INCIDENT hits ECONNREFUSED -> enqueues ANALYZE_INCIDENT
        await worker.tick();
        const analyzeJob = Array.from(db.jobs.values()).find(
            (j) => j.job_type === 'ANALYZE_INCIDENT'
        )!;
        expect(analyzeJob.status).toBe('PENDING');

        // Tick 2: ANALYZE_INCIDENT runs with allowProcessing=true and succeeds
        analyzeJob.scheduled_at = new Date(Date.now() - 10);
        const retryResult = await worker.tick();
        expect(retryResult.completed).toBe(1);
        expect(analyzeJob.status).toBe('COMPLETED');
        expect(db.incidents.get(incidentId)!.status).toBe('PROCESSING');
        expect(flakyFetch).toHaveBeenCalledTimes(2);
    });

    it('marks incident FAILED on timeout when invoked standalone without a retry queue', async () => {
        const db = createTriggerTestDb();
        const incidentId = randomUUID();

        db.incidents.set(incidentId, {
            id: incidentId,
            thread_id: incidentId,
            status: 'OPEN',
            org_id: null,
            services_affected: ['payments-service'],
            blast_radius: ['payments-service'],
            started_at: new Date(),
            updated_at: new Date(),
            failure_reason: null,
        });

        const timeoutFetch = vi.fn(async () => {
            throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
        });

        await triggerIncidentAnalysis(incidentId, db.prisma, undefined, {
            agentUrl: 'http://agent.test:3001',
            fetchImpl: timeoutFetch as unknown as typeof fetch,
        });

        const finalIncident = db.incidents.get(incidentId)!;
        expect(finalIncident.status).toBe('FAILED');
        expect(finalIncident.failure_reason).toContain('timeout');
    });
});
