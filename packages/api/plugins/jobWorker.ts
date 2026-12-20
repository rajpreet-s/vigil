import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import fp from 'fastify-plugin';
import type { FastifyBaseLogger } from 'fastify';
import type { PrismaClient, ScheduledJob } from '@prisma/client';
import { JobQueue } from '../services/incident-coordinator/JobQueue.js';
import {
    triggerIncidentAnalysis,
    type TriggerAnalysisOptions,
} from '../services/incident-coordinator/IncidentAnalysisTrigger.js';

const DEFAULT_POLL_INTERVAL_MS = 1_000;
const DEFAULT_BATCH_SIZE = 10;
const DEFAULT_STALE_AFTER_MS = 60_000;
const DEFAULT_BACKOFF_BASE_MS = 5_000;

export interface JobWorkerOptions {
    workerId?: string | undefined;
    pollIntervalMs?: number | undefined;
    batchSize?: number | undefined;
    staleAfterMs?: number | undefined;
    backoffBaseMs?: number | undefined;
    jobQueue?: JobQueue | undefined;
    triggerOptions?: TriggerAnalysisOptions | undefined;
}

export interface JobWorkerTickResult {
    reclaimed: number;
    claimed: number;
    completed: number;
    retried: number;
    failed: number;
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
    if (!raw) return fallback;
    const parsed = Number.parseInt(raw, 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export class JobWorker {
    private readonly prisma: PrismaClient;
    private readonly logger: FastifyBaseLogger | undefined;
    private readonly jobQueue: JobQueue;
    private readonly workerId: string;
    private readonly pollIntervalMs: number;
    private readonly batchSize: number;
    private readonly staleAfterMs: number;
    private readonly backoffBaseMs: number;
    private readonly triggerOptions: TriggerAnalysisOptions | undefined;

    private running = false;
    private timer: NodeJS.Timeout | null = null;
    private activeTick: Promise<JobWorkerTickResult> | null = null;

    constructor(
        prisma: PrismaClient,
        logger?: FastifyBaseLogger,
        options?: JobWorkerOptions
    ) {
        this.prisma = prisma;
        this.logger = logger;
        this.jobQueue = options?.jobQueue ?? new JobQueue(prisma, logger);
        this.workerId =
            options?.workerId ??
            `vigil-worker-${hostname()}-${process.pid}-${randomUUID().slice(0, 8)}`;
        this.pollIntervalMs =
            options?.pollIntervalMs ??
            parsePositiveInt(process.env.JOB_POLL_INTERVAL_MS, DEFAULT_POLL_INTERVAL_MS);
        this.batchSize =
            options?.batchSize ??
            parsePositiveInt(process.env.JOB_BATCH_SIZE, DEFAULT_BATCH_SIZE);
        this.staleAfterMs =
            options?.staleAfterMs ??
            parsePositiveInt(process.env.JOB_STALE_AFTER_MS, DEFAULT_STALE_AFTER_MS);
        this.backoffBaseMs =
            options?.backoffBaseMs ??
            parsePositiveInt(process.env.JOB_BACKOFF_BASE_MS, DEFAULT_BACKOFF_BASE_MS);
        this.triggerOptions = options?.triggerOptions;
    }

    public getWorkerId(): string {
        return this.workerId;
    }

    public start(): void {
        if (this.running) return;
        this.running = true;
        this.logger?.info(
            { workerId: this.workerId, pollIntervalMs: this.pollIntervalMs },
            '[JobWorker] Starting durable job worker loop'
        );
        this.scheduleNextTick(0);
    }

    public async stop(): Promise<void> {
        if (!this.running && !this.activeTick) return;
        this.running = false;
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = null;
        }
        if (this.activeTick) {
            await this.activeTick;
        }
        this.logger?.info({ workerId: this.workerId }, '[JobWorker] Stopped cleanly');
    }

    private scheduleNextTick(delayMs: number): void {
        if (!this.running) return;
        this.timer = setTimeout(() => {
            this.timer = null;
            this.activeTick = this.tick()
                .catch((err: unknown) => {
                    this.logger?.error(
                        { workerId: this.workerId, err },
                        '[JobWorker] Unhandled error during tick'
                    );
                    return {
                        reclaimed: 0,
                        claimed: 0,
                        completed: 0,
                        retried: 0,
                        failed: 0,
                    };
                })
                .finally(() => {
                    this.activeTick = null;
                    if (this.running) {
                        this.scheduleNextTick(this.pollIntervalMs);
                    }
                });
        }, delayMs);
    }

    public async tick(): Promise<JobWorkerTickResult> {
        const result: JobWorkerTickResult = {
            reclaimed: 0,
            claimed: 0,
            completed: 0,
            retried: 0,
            failed: 0,
        };

        result.reclaimed = await this.jobQueue.reclaimStaleJobs(this.staleAfterMs);
        const jobs = await this.jobQueue.claimDueJobs(this.workerId, this.batchSize);
        result.claimed = jobs.length;

        for (const job of jobs) {
            const outcome = await this.processJob(job);
            if (outcome === 'COMPLETED') {
                result.completed += 1;
            } else if (outcome === 'RETRIED') {
                result.retried += 1;
            } else {
                result.failed += 1;
            }
        }

        return result;
    }

    private async processJob(
        job: ScheduledJob
    ): Promise<'COMPLETED' | 'RETRIED' | 'FAILED'> {
        try {
            if (job.job_type === 'SETTLE_INCIDENT') {
                await triggerIncidentAnalysis(
                    job.incident_id,
                    this.prisma,
                    this.logger,
                    {
                        ...this.triggerOptions,
                        allowProcessing: false,
                        jobQueue: this.jobQueue,
                        rethrowOnFailure: false,
                        retryDelayMs: this.backoffBaseMs,
                    }
                );
                await this.jobQueue.completeJob(job.id);
                return 'COMPLETED';
            }

            if (job.job_type === 'ANALYZE_INCIDENT') {
                await triggerIncidentAnalysis(
                    job.incident_id,
                    this.prisma,
                    this.logger,
                    {
                        ...this.triggerOptions,
                        allowProcessing: true,
                        rethrowOnFailure: true,
                    }
                );
                await this.jobQueue.completeJob(job.id);
                return 'COMPLETED';
            }

            throw new Error(`Unsupported job_type: ${String(job.job_type)}`);
        } catch (err) {
            const errorMessage = err instanceof Error ? err.message : String(err);
            this.logger?.error(
                {
                    workerId: this.workerId,
                    jobId: job.id,
                    jobType: job.job_type,
                    incidentId: job.incident_id,
                    attempts: job.attempts,
                    maxAttempts: job.max_attempts,
                    err: errorMessage,
                },
                '[JobWorker] Job execution failed'
            );
            return await this.jobQueue.retryOrFailJob(job, errorMessage, this.backoffBaseMs);
        }
    }
}

export default fp(async (fastify) => {
    if (process.env.DISABLE_JOB_WORKER === 'true') {
        fastify.log.info('[JobWorker] Disabled via DISABLE_JOB_WORKER=true');
        return;
    }

    let worker: JobWorker | null = null;

    fastify.addHook('onReady', async () => {
        worker = new JobWorker(fastify.prisma, fastify.log);
        worker.start();
    });

    fastify.addHook('onClose', async () => {
        if (worker) {
            await worker.stop();
            worker = null;
        }
    });
});
