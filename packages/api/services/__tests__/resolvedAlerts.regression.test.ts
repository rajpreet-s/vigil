import { describe, it, expect, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { handleAlertmanagerWebhook } from '../../routes/webhook/handler.js';

/**
 * Regression test for R4:
 * When Alertmanager delivers a [firing, resolved] batch (or a resolved alert
 * arrives before IncidentCoordinator's setImmediate callback completes),
 * the resolved alert must not be stranded with incident_id === null leaving
 * the subsequently created incident stuck in OPEN with a SETTLE_INCIDENT job.
 */
describe('WebhookService / Alertmanager [firing, resolved] batch race regression', () => {
    it('auto-resolves incident instead of leaving it OPEN when firing and resolved alerts arrive in the same batch', async () => {
        const orgId = randomUUID();
        const services: Array<{ id: string; name: string; display_name: string; org_id: string }> = [];
        const anomalies: Array<Record<string, any>> = [];
        const incidents: Array<Record<string, any>> = [];
        const scheduledJobs: Array<Record<string, any>> = [];
        let svcCounter = 1;

        const prismaMock: any = {
            organization: {
                findUnique: vi.fn(async ({ where }: any) =>
                    where.api_key === 'vgl_batch_test'
                        ? { id: orgId, name: 'Test Org', slug: 'test-org', api_key: 'vgl_batch_test' }
                        : null
                ),
            },
            service: {
                findUnique: vi.fn(async ({ where }: any) => {
                    const key = where.org_id_name;
                    return (
                        services.find((s) => s.org_id === key.org_id && s.name === key.name) ?? null
                    );
                }),
                findMany: vi.fn(async ({ where }: any) =>
                    services.filter((s) => s.org_id === where.org_id)
                ),
                create: vi.fn(async ({ data }: any) => {
                    const created = {
                        id: `svc-${svcCounter++}`,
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
                    const row = {
                        id: randomUUID(),
                        incident_id: null,
                        resolved_at: null,
                        flap_transitions: 0,
                        ...data,
                    };
                    anomalies.push(row);
                    return { ...row };
                }),
                findUnique: vi.fn(async ({ where }: any) => {
                    const found = anomalies.find((a) => a.id === where.id);
                    return found ? { ...found } : null;
                }),
                findFirst: vi.fn(async ({ where }: any) => {
                    const found = anomalies.find(
                        (a) =>
                            a.org_id === where.org_id &&
                            a.service_name === where.service_name &&
                            a.metric_name === where.metric_name &&
                            a.alert_status === where.alert_status
                    );
                    return found ? { ...found } : null;
                }),
                update: vi.fn(async ({ where, data }: any) => {
                    const target = anomalies.find((a) => a.id === where.id);
                    if (!target) throw new Error(`Anomaly ${where.id} not found`);
                    const next = { ...data };
                    if (next.flap_transitions && typeof next.flap_transitions === 'object' && 'increment' in next.flap_transitions) {
                        target.flap_transitions += next.flap_transitions.increment;
                        delete next.flap_transitions;
                    }
                    Object.assign(target, next);
                    return { ...target };
                }),
            },
            incident: {
                findMany: vi.fn(async () => []),
                findFirst: vi.fn(async () => null),
                findUnique: vi.fn(async ({ where, include }: any) => {
                    const inc = incidents.find((i) => i.id === where.id);
                    if (!inc) return null;
                    return include?.anomalies
                        ? { ...inc, anomalies: anomalies.filter((a) => a.incident_id === inc.id) }
                        : { ...inc };
                }),
                create: vi.fn(async ({ data }: any) => {
                    const inc = {
                        auto_resolved: false,
                        is_flapping: false,
                        flap_count: 0,
                        resolved_at: null,
                        mttr_seconds: null,
                        ...data,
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
                findFirst: vi.fn(async ({ where }: any) =>
                    scheduledJobs.find(
                        (j) =>
                            j.incident_id === where.incident_id &&
                            j.job_type === where.job_type &&
                            where.status?.in?.includes(j.status)
                    ) ?? null
                ),
                updateMany: vi.fn(async ({ where, data }: any) => {
                    let count = 0;
                    for (const job of scheduledJobs) {
                        if (
                            job.incident_id === where.incident_id &&
                            job.job_type === where.job_type &&
                            job.status === where.status
                        ) {
                            Object.assign(job, data);
                            count++;
                        }
                    }
                    return { count };
                }),
            },
            $queryRaw: vi.fn(async (_q: any, ...vals: any[]) => {
                const job = {
                    id: randomUUID(),
                    incident_id: vals[0],
                    org_id: vals[1],
                    job_type: 'SETTLE_INCIDENT',
                    status: 'PENDING',
                    scheduled_at: vals[2],
                };
                scheduledJobs.push(job);
                return [{ scheduled_at: vals[2] }];
            }),
        };

        const startsAt = new Date(Date.now() - 60_000).toISOString();
        const endsAt = new Date().toISOString();
        const resObj: { statusCode: number; body: any } = { statusCode: 200, body: null };
        const reply: any = {
            status: (code: number) => {
                resObj.statusCode = code;
                return reply;
            },
            send: (payload: any) => {
                resObj.body = payload;
                return reply;
            },
        };

        await handleAlertmanagerWebhook.call(
            {} as any,
            {
                params: {},
                query: { api_key: 'vgl_batch_test' },
                headers: {},
                body: {
                    alerts: [
                        {
                            status: 'firing',
                            startsAt,
                            labels: { alertname: 'CriticalHttp5xxRate', service: 'api', severity: 'critical' },
                        },
                        {
                            status: 'resolved',
                            startsAt,
                            endsAt,
                            labels: { alertname: 'CriticalHttp5xxRate', service: 'api', severity: 'critical' },
                        },
                    ],
                },
                log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
                server: { prisma: prismaMock },
            } as any,
            reply
        );

        // Allow any deferred coordination callbacks to flush
        await new Promise((r) => setTimeout(r, 50));

        expect(resObj.statusCode).toBe(200);
        expect(anomalies).toHaveLength(1);
        expect(anomalies[0]!.alert_status).toBe('resolved');
        expect(incidents).toHaveLength(1);
        expect(incidents[0]!.status).toBe('RESOLVED');
        expect(incidents[0]!.auto_resolved).toBe(true);
        expect(incidents[0]!.mttr_seconds).toBeGreaterThanOrEqual(59);
        const pendingSettleJobs = scheduledJobs.filter(
            (j) => j.job_type === 'SETTLE_INCIDENT' && j.status === 'PENDING'
        );
        expect(pendingSettleJobs).toHaveLength(0);
    });
});
