import { describe, it, expect, vi, beforeEach } from 'vitest';
import { WebhookService } from '../webhookService.js';
import { handleAlertmanagerWebhook } from '../../routes/webhook/handler.js';
import type { AlertPayload } from '../../types/webhook.js';

// ─── In-memory stateful Prisma mock ───────────────────────────────────────────

interface MockService {
    id: string;
    name: string;
    display_name: string | null;
    org_id: string;
}

interface MockAnomaly {
    id: string;
    metric_name: string;
    service_name: string;
    service_id: string | null;
    severity: string;
    detected_at: Date;
    raw_payload: unknown;
    incident_id: string | null;
    processed: boolean;
    alert_status: string;
    resolved_at: Date | null;
    flap_transitions: number;
    last_state_change_at: Date | null;
    org_id: string;
}

interface MockIncident {
    id: string;
    thread_id: string;
    status: string;
    org_id: string;
    services_affected: string[];
    blast_radius: string[];
    started_at: Date;
    updated_at: Date;
    resolved_at: Date | null;
    mttr_seconds: number | null;
    auto_resolved: boolean;
    is_flapping: boolean;
    flap_count: number;
}

interface MockScheduledJob {
    id: string;
    incident_id: string;
    org_id: string | null;
    job_type: string;
    status: string;
    scheduled_at?: Date;
    last_error: string | null;
}

function createInMemoryPrisma() {
    let idCounter = 1;
    const services: MockService[] = [];
    const anomalies: MockAnomaly[] = [];
    const incidents: MockIncident[] = [];
    const scheduledJobs: MockScheduledJob[] = [];
    const organizations: Array<{ id: string; name: string; slug: string; api_key: string }> = [
        {
            id: 'org-1',
            name: 'Org One',
            slug: 'org-one',
            api_key: 'vgl_org1_key',
        },
        {
            id: 'org-2',
            name: 'Org Two',
            slug: 'org-two',
            api_key: 'vgl_org2_key',
        },
    ];

    const attachAnomalies = (inc: MockIncident) => ({
        ...inc,
        anomalies: anomalies.filter((a) => a.incident_id === inc.id),
    });

    const prisma: any = {
        _state: { services, anomalies, incidents, scheduledJobs, organizations },
        organization: {
            findUnique: vi.fn(async ({ where }: any) => {
                if (where.api_key) {
                    return organizations.find((o) => o.api_key === where.api_key) ?? null;
                }
                if (where.id) {
                    return organizations.find((o) => o.id === where.id) ?? null;
                }
                return null;
            }),
            findFirst: vi.fn(async ({ where }: any = {}) => {
                if (where?.slug) {
                    return organizations.find((o) => o.slug === where.slug) ?? null;
                }
                return organizations[0] ?? null;
            }),
        },
        service: {
            findUnique: vi.fn(async ({ where }: any) => {
                const key = where.org_id_name;
                if (!key) return null;
                return services.find((s) => s.org_id === key.org_id && s.name === key.name) ?? null;
            }),
            findMany: vi.fn(async ({ where }: any) => {
                return services.filter((s) => (!where?.org_id ? true : s.org_id === where.org_id));
            }),
            create: vi.fn(async ({ data }: any) => {
                const dup = services.find(
                    (s) => s.org_id === data.org_id && s.name === data.name
                );
                if (dup) {
                    const err: any = new Error('Unique constraint failed');
                    err.code = 'P2002';
                    throw err;
                }
                const created: MockService = {
                    id: `svc-${idCounter++}`,
                    name: data.name,
                    display_name: data.display_name ?? null,
                    org_id: data.org_id,
                };
                services.push(created);
                return created;
            }),
        },
        anomaly: {
            create: vi.fn(async ({ data }: any) => {
                const dup = anomalies.find(
                    (a) =>
                        a.org_id === data.org_id &&
                        a.metric_name === data.metric_name &&
                        a.service_name === data.service_name &&
                        a.detected_at.getTime() === new Date(data.detected_at).getTime()
                );
                if (dup) {
                    const err: any = new Error('Unique constraint failed');
                    err.code = 'P2002';
                    throw err;
                }
                const created: MockAnomaly = {
                    id: `anom-${idCounter++}`,
                    metric_name: data.metric_name,
                    service_name: data.service_name,
                    service_id: data.service_id ?? null,
                    severity: data.severity ?? 'WARNING',
                    detected_at: new Date(data.detected_at),
                    raw_payload: data.raw_payload,
                    incident_id: data.incident_id ?? null,
                    processed: Boolean(data.processed),
                    alert_status: data.alert_status ?? 'firing',
                    resolved_at: data.resolved_at ?? null,
                    flap_transitions: data.flap_transitions ?? 0,
                    last_state_change_at: data.last_state_change_at ?? null,
                    org_id: data.org_id,
                };
                anomalies.push(created);
                return { ...created };
            }),
            findUnique: vi.fn(async ({ where }: any) => {
                if (where.id) {
                    return anomalies.find((a) => a.id === where.id) ?? null;
                }
                const k = where.org_id_metric_name_service_name_detected_at;
                if (k) {
                    return (
                        anomalies.find(
                            (a) =>
                                a.org_id === k.org_id &&
                                a.metric_name === k.metric_name &&
                                a.service_name === k.service_name &&
                                a.detected_at.getTime() === new Date(k.detected_at).getTime()
                        ) ?? null
                    );
                }
                return null;
            }),
            findFirst: vi.fn(async ({ where, orderBy }: any) => {
                let list = anomalies.filter((a) => {
                    if (where.org_id && a.org_id !== where.org_id) return false;
                    if (where.service_name && a.service_name !== where.service_name) return false;
                    if (where.metric_name && a.metric_name !== where.metric_name) return false;
                    if (where.alert_status && a.alert_status !== where.alert_status) return false;
                    if (
                        where.detected_at &&
                        a.detected_at.getTime() !== new Date(where.detected_at).getTime()
                    ) {
                        return false;
                    }
                    if (where.incident?.status?.in) {
                        const inc = incidents.find((i) => i.id === a.incident_id);
                        if (!inc || !where.incident.status.in.includes(inc.status)) return false;
                    }
                    return true;
                });
                if (orderBy?.detected_at === 'desc') {
                    list = [...list].sort(
                        (a, b) => b.detected_at.getTime() - a.detected_at.getTime()
                    );
                }
                return list[0] ? { ...list[0] } : null;
            }),
            update: vi.fn(async ({ where, data }: any) => {
                const target = anomalies.find((a) => a.id === where.id);
                if (!target) throw new Error(`Anomaly ${where.id} not found`);
                for (const [key, val] of Object.entries(data)) {
                    if (
                        key === 'flap_transitions' &&
                        val &&
                        typeof val === 'object' &&
                        'increment' in val
                    ) {
                        target.flap_transitions += (val as { increment: number }).increment;
                    } else if (val !== undefined) {
                        (target as any)[key] = val;
                    }
                }
                return { ...target };
            }),
        },
        incident: {
            findMany: vi.fn(async () => {
                return incidents.map(attachAnomalies);
            }),
            findUnique: vi.fn(async ({ where, include }: any) => {
                const inc = incidents.find((i) => i.id === where.id);
                if (!inc) return null;
                return include?.anomalies ? attachAnomalies(inc) : { ...inc };
            }),
            findFirst: vi.fn(async ({ where, include, orderBy }: any) => {
                let list = incidents.filter((inc) => {
                    if (where.org_id && inc.org_id !== where.org_id) return false;
                    if (where.status) {
                        if (typeof where.status === 'string' && inc.status !== where.status) {
                            return false;
                        }
                        if (where.status.in && !where.status.in.includes(inc.status)) return false;
                    }
                    if (where.auto_resolved !== undefined && inc.auto_resolved !== where.auto_resolved) {
                        return false;
                    }
                    if (where.updated_at?.gte && inc.updated_at < where.updated_at.gte) return false;
                    if (
                        where.resolved_at?.gte &&
                        (!inc.resolved_at || inc.resolved_at < where.resolved_at.gte)
                    ) {
                        return false;
                    }
                    if (where.anomalies?.some) {
                        const cond = where.anomalies.some;
                        const match = anomalies.some(
                            (a) =>
                                a.incident_id === inc.id &&
                                (!cond.service_name || a.service_name === cond.service_name) &&
                                (!cond.metric_name || a.metric_name === cond.metric_name)
                        );
                        if (!match) return false;
                    }
                    return true;
                });
                if (orderBy?.resolved_at === 'desc') {
                    list = [...list].sort(
                        (a, b) =>
                            (b.resolved_at?.getTime() ?? 0) - (a.resolved_at?.getTime() ?? 0)
                    );
                } else if (orderBy?.started_at === 'asc') {
                    list = [...list].sort(
                        (a, b) => a.started_at.getTime() - b.started_at.getTime()
                    );
                }
                const first = list[0];
                if (!first) return null;
                return include?.anomalies ? attachAnomalies(first) : { ...first };
            }),
            create: vi.fn(async ({ data }: any) => {
                const inc: MockIncident = {
                    id: data.id,
                    thread_id: data.thread_id ?? data.id,
                    status: data.status ?? 'OPEN',
                    org_id: data.org_id,
                    services_affected: data.services_affected ?? [],
                    blast_radius: data.blast_radius ?? [],
                    started_at: new Date(data.started_at),
                    updated_at: new Date(data.updated_at),
                    resolved_at: null,
                    mttr_seconds: null,
                    auto_resolved: false,
                    is_flapping: false,
                    flap_count: 0,
                };
                incidents.push(inc);
                return { ...inc };
            }),
            update: vi.fn(async ({ where, data }: any) => {
                const inc = incidents.find((i) => i.id === where.id);
                if (!inc) throw new Error(`Incident ${where.id} not found`);
                Object.assign(inc, data);
                return { ...inc };
            }),
        },
        topology: {
            findMany: vi.fn(async () => []),
        },
        scheduledJob: {
            findFirst: vi.fn(async ({ where }: any) => {
                return (
                    scheduledJobs.find(
                        (j) =>
                            (!where.incident_id || j.incident_id === where.incident_id) &&
                            (!where.job_type || j.job_type === where.job_type) &&
                            (!where.status?.in || where.status.in.includes(j.status))
                    ) ?? null
                );
            }),
            updateMany: vi.fn(async ({ where, data }: any) => {
                let count = 0;
                for (const job of scheduledJobs) {
                    if (
                        (!where.incident_id || job.incident_id === where.incident_id) &&
                        (!where.job_type || job.job_type === where.job_type) &&
                        (!where.status || job.status === where.status)
                    ) {
                        Object.assign(job, data);
                        count++;
                    }
                }
                return { count };
            }),
        },
        $queryRaw: vi.fn(async (_q: any, ...vals: any[]) => {
            const incidentId = vals[0] as string;
            const orgId = (vals[1] as string | null) ?? null;
            const scheduledAt = vals[2] instanceof Date ? vals[2] : new Date();
            const existingPending = scheduledJobs.find(
                (j) =>
                    j.incident_id === incidentId &&
                    j.job_type === 'SETTLE_INCIDENT' &&
                    j.status === 'PENDING'
            );
            if (existingPending) {
                existingPending.scheduled_at = scheduledAt;
                if (orgId) existingPending.org_id = orgId;
                return [{ scheduled_at: scheduledAt }];
            }
            scheduledJobs.push({
                id: `job-${idCounter++}`,
                incident_id: incidentId,
                org_id: orgId,
                job_type: 'SETTLE_INCIDENT',
                status: 'PENDING',
                scheduled_at: scheduledAt,
                last_error: null,
            });
            return [{ scheduled_at: scheduledAt }];
        }),
    };

    return prisma;
}

function makeAlert(overrides: Partial<AlertPayload> & { labels?: Record<string, string> } = {}): AlertPayload {
    return {
        status: overrides.status ?? 'firing',
        startsAt: overrides.startsAt ?? new Date().toISOString(),
        ...(overrides.endsAt !== undefined ? { endsAt: overrides.endsAt } : {}),
        labels: {
            alertname: 'CriticalHttp5xxRate',
            service: 'checkout-service',
            severity: 'critical',
            ...(overrides.labels ?? {}),
        },
    };
}

describe('Resolved Alerts, Flapping Detection & MTTR', () => {
    let prisma: ReturnType<typeof createInMemoryPrisma>;
    let service: WebhookService;

    beforeEach(() => {
        prisma = createInMemoryPrisma();
        service = new WebhookService(prisma);
    });

    it('auto-resolves incident, computes mttr_seconds, and cancels pending SETTLE_INCIDENT job when all anomalies resolve', async () => {
        const startedAt = new Date(Date.now() - 120_000); // 2 minutes ago
        const resolvedAt = new Date(startedAt.getTime() + 95_000); // 95s later

        prisma._state.services.push({
            id: 'svc-checkout',
            name: 'checkout-service',
            display_name: 'Checkout Service',
            org_id: 'org-1',
        });

        prisma._state.incidents.push({
            id: 'inc-1',
            thread_id: 'inc-1',
            status: 'OPEN',
            org_id: 'org-1',
            services_affected: ['checkout-service'],
            blast_radius: ['checkout-service'],
            started_at: startedAt,
            updated_at: startedAt,
            resolved_at: null,
            mttr_seconds: null,
            auto_resolved: false,
            is_flapping: false,
            flap_count: 0,
        });

        prisma._state.anomalies.push({
            id: 'anom-1',
            metric_name: 'error_rate',
            service_name: 'checkout-service',
            service_id: 'svc-checkout',
            severity: 'CRITICAL',
            detected_at: startedAt,
            raw_payload: {},
            incident_id: 'inc-1',
            processed: false,
            alert_status: 'firing',
            resolved_at: null,
            flap_transitions: 0,
            last_state_change_at: startedAt,
            org_id: 'org-1',
        });

        prisma._state.scheduledJobs.push({
            id: 'job-1',
            incident_id: 'inc-1',
            org_id: 'org-1',
            job_type: 'SETTLE_INCIDENT',
            status: 'PENDING',
            last_error: null,
        });

        // Incoming resolved alert uses canonical alias "checkout" -> matches "checkout-service"
        await service.processAlert(
            makeAlert({
                status: 'resolved',
                startsAt: startedAt.toISOString(),
                endsAt: resolvedAt.toISOString(),
                labels: { alertname: 'CriticalHttp5xxRate', service: 'checkout', severity: 'critical' },
            }),
            'org-1'
        );

        const anom = prisma._state.anomalies[0]!;
        expect(anom.alert_status).toBe('resolved');
        expect(anom.resolved_at?.getTime()).toBe(resolvedAt.getTime());
        expect(anom.flap_transitions).toBe(1);

        const inc = prisma._state.incidents[0]!;
        expect(inc.status).toBe('RESOLVED');
        expect(inc.auto_resolved).toBe(true);
        expect(inc.mttr_seconds).toBe(95);
        expect(inc.is_flapping).toBe(false);
        expect(inc.resolved_at?.getTime()).toBe(resolvedAt.getTime());

        const job = prisma._state.scheduledJobs[0]!;
        expect(job.status).toBe('COMPLETED');
    });

    it('does not auto-resolve until all anomalies on the incident resolve, and avoids false flapping across distinct metrics', async () => {
        const t0 = new Date(Date.now() - 180_000);
        const t1 = new Date(t0.getTime() + 60_000);
        const t2 = new Date(t0.getTime() + 120_000);

        prisma._state.services.push(
            { id: 'svc-pg', name: 'postgresql', display_name: 'PostgreSQL', org_id: 'org-1' },
            { id: 'svc-api', name: 'api_service', display_name: 'API Service', org_id: 'org-1' },
            { id: 'svc-ng', name: 'nginx', display_name: 'Nginx', org_id: 'org-1' }
        );
        prisma._state.incidents.push({
            id: 'inc-cascade',
            thread_id: 'inc-cascade',
            status: 'PENDING_REVIEW',
            org_id: 'org-1',
            services_affected: ['postgresql', 'api_service', 'nginx'],
            blast_radius: ['postgresql', 'api_service', 'nginx'],
            started_at: t0,
            updated_at: t0,
            resolved_at: null,
            mttr_seconds: null,
            auto_resolved: false,
            is_flapping: false,
            flap_count: 0,
        });
        prisma._state.anomalies.push(
            {
                id: 'a-pg',
                metric_name: 'db_connections',
                service_name: 'postgresql',
                service_id: 'svc-pg',
                severity: 'CRITICAL',
                detected_at: t0,
                raw_payload: {},
                incident_id: 'inc-cascade',
                processed: true,
                alert_status: 'firing',
                resolved_at: null,
                flap_transitions: 0,
                last_state_change_at: t0,
                org_id: 'org-1',
            },
            {
                id: 'a-api',
                metric_name: 'p99_latency_ms',
                service_name: 'api_service',
                service_id: 'svc-api',
                severity: 'WARNING',
                detected_at: t0,
                raw_payload: {},
                incident_id: 'inc-cascade',
                processed: true,
                alert_status: 'firing',
                resolved_at: null,
                flap_transitions: 0,
                last_state_change_at: t0,
                org_id: 'org-1',
            },
            {
                id: 'a-ng',
                metric_name: 'error_rate',
                service_name: 'nginx',
                service_id: 'svc-ng',
                severity: 'CRITICAL',
                detected_at: t0,
                raw_payload: {},
                incident_id: 'inc-cascade',
                processed: true,
                alert_status: 'firing',
                resolved_at: null,
                flap_transitions: 0,
                last_state_change_at: t0,
                org_id: 'org-1',
            }
        );

        await service.processAlert(
            makeAlert({
                status: 'resolved',
                startsAt: t0.toISOString(),
                endsAt: t1.toISOString(),
                labels: { alertname: 'PostgresConnectionPoolExhausted', service: 'postgresql' },
            }),
            'org-1'
        );
        expect(prisma._state.incidents[0]!.status).toBe('PENDING_REVIEW');

        await service.processAlert(
            makeAlert({
                status: 'resolved',
                startsAt: t0.toISOString(),
                endsAt: t1.toISOString(),
                labels: { alertname: 'HighRequestLatency', service: 'api_service' },
            }),
            'org-1'
        );
        expect(prisma._state.incidents[0]!.status).toBe('PENDING_REVIEW');

        await service.processAlert(
            makeAlert({
                status: 'resolved',
                startsAt: t0.toISOString(),
                endsAt: t2.toISOString(),
                labels: { alertname: 'CriticalHttp5xxRate', service: 'nginx' },
            }),
            'org-1'
        );

        const inc = prisma._state.incidents[0]!;
        expect(inc.status).toBe('RESOLVED');
        expect(inc.is_flapping).toBe(false);
        expect(inc.mttr_seconds).toBe(120);
        expect(inc.auto_resolved).toBe(true);
    });

    it('detects flapping across firing -> resolved -> re-firing -> resolved and suppresses auto-resolution', async () => {
        const now = Date.now();
        const t0 = new Date(now - 60_000);
        const t1 = new Date(now - 40_000);
        const t2 = new Date(now - 20_000);
        const t3 = new Date(now - 5_000);

        prisma._state.services.push({
            id: 'svc-redis',
            name: 'redis',
            display_name: 'Redis',
            org_id: 'org-1',
        });
        prisma._state.incidents.push({
            id: 'inc-flap',
            thread_id: 'inc-flap',
            status: 'OPEN',
            org_id: 'org-1',
            services_affected: ['redis'],
            blast_radius: ['redis'],
            started_at: t0,
            updated_at: t0,
            resolved_at: null,
            mttr_seconds: null,
            auto_resolved: false,
            is_flapping: false,
            flap_count: 0,
        });
        prisma._state.anomalies.push({
            id: 'a-flap-1',
            metric_name: 'error_rate',
            service_name: 'redis',
            service_id: 'svc-redis',
            severity: 'CRITICAL',
            detected_at: t0,
            raw_payload: {},
            incident_id: 'inc-flap',
            processed: false,
            alert_status: 'firing',
            resolved_at: null,
            flap_transitions: 0,
            last_state_change_at: t0,
            org_id: 'org-1',
        });

        // 1. First resolve -> auto-resolves (1 transition)
        await service.processAlert(
            makeAlert({
                status: 'resolved',
                startsAt: t0.toISOString(),
                endsAt: t1.toISOString(),
                labels: { alertname: 'CriticalHttp5xxRate', service: 'redis' },
            }),
            'org-1'
        );
        expect(prisma._state.incidents[0]!.status).toBe('RESOLVED');
        expect(prisma._state.incidents[0]!.auto_resolved).toBe(true);

        // 2. Re-firing with new startsAt within FLAP_WINDOW_MS -> reopens incident (2 transitions) and schedules SETTLE_INCIDENT
        await service.processAlert(
            makeAlert({
                status: 'firing',
                startsAt: t2.toISOString(),
                labels: { alertname: 'CriticalHttp5xxRate', service: 'redis' },
            }),
            'org-1'
        );
        expect(prisma._state.incidents[0]!.status).toBe('OPEN');
        expect(prisma._state.incidents[0]!.auto_resolved).toBe(false);
        expect(prisma._state.incidents[0]!.resolved_at).toBeNull();
        expect(prisma._state.incidents[0]!.mttr_seconds).toBeNull();
        expect(prisma.$queryRaw).toHaveBeenCalled();
        const reopenPendingJobs = prisma._state.scheduledJobs.filter(
            (j: MockScheduledJob) =>
                j.incident_id === 'inc-flap' &&
                j.job_type === 'SETTLE_INCIDENT' &&
                j.status === 'PENDING'
        );
        expect(reopenPendingJobs).toHaveLength(1);

        // 3. Second resolve -> 3 transitions within 15m -> flagged is_flapping, NOT auto-resolved
        await service.processAlert(
            makeAlert({
                status: 'resolved',
                startsAt: t2.toISOString(),
                endsAt: t3.toISOString(),
                labels: { alertname: 'CriticalHttp5xxRate', service: 'redis' },
            }),
            'org-1'
        );
        const inc = prisma._state.incidents[0]!;
        expect(inc.is_flapping).toBe(true);
        expect(inc.flap_count).toBeGreaterThanOrEqual(3);
        expect(inc.status).toBe('OPEN');
        expect(inc.auto_resolved).toBe(false);
    });

    it('rejects unauthenticated ?org_id= spoofing and routes both firing and resolved alerts via api_key', async () => {
        const makeReply = () => {
            const res: { statusCode: number; body: any } = { statusCode: 200, body: null };
            const reply: any = {
                status: vi.fn((code: number) => {
                    res.statusCode = code;
                    return reply;
                }),
                send: vi.fn((payload: any) => {
                    res.body = payload;
                    return reply;
                }),
                _res: res,
            };
            return reply;
        };

        const oldNodeEnv = process.env.NODE_ENV;
        const oldDevLogin = process.env.ENABLE_DEV_LOGIN;
        process.env.NODE_ENV = 'production';
        delete process.env.ENABLE_DEV_LOGIN;

        try {
            // Missing api_key with spoofed ?org_id=org-2 must fail closed 401
            const replyUnauthorized = makeReply();
            await handleAlertmanagerWebhook.call(
                {} as any,
                {
                    params: {},
                    query: { org_id: 'org-2' },
                    headers: {},
                    body: { alerts: [makeAlert({ status: 'firing' })] },
                    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
                    server: { prisma },
                } as any,
                replyUnauthorized
            );
            expect(replyUnauthorized._res.statusCode).toBe(401);

            // Valid api_key for org-1 routes both firing and resolved alerts to org-1 even if ?org_id=org-2 is passed
            const nowIso = new Date().toISOString();
            const replyValid = makeReply();
            await handleAlertmanagerWebhook.call(
                {} as any,
                {
                    params: {},
                    query: { api_key: 'vgl_org1_key', org_id: 'org-2' },
                    headers: {},
                    body: {
                        alerts: [
                            makeAlert({ status: 'firing', startsAt: nowIso }),
                            makeAlert({ status: 'resolved', startsAt: nowIso, endsAt: nowIso }),
                        ],
                    },
                    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
                    server: { prisma },
                } as any,
                replyValid
            );
            expect(replyValid._res.statusCode).toBe(200);
            expect(replyValid._res.body.processed).toBe(2);
            expect(prisma._state.anomalies[0]!.org_id).toBe('org-1');
            expect(prisma._state.anomalies[0]!.alert_status).toBe('resolved');
        } finally {
            process.env.NODE_ENV = oldNodeEnv;
            if (oldDevLogin === undefined) delete process.env.ENABLE_DEV_LOGIN;
            else process.env.ENABLE_DEV_LOGIN = oldDevLogin;
        }
    });
});
