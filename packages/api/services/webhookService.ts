import { Prisma, PrismaClient, Severity } from '@prisma/client';
import type { FastifyBaseLogger } from 'fastify';
import type { AlertPayload, GitHubCommit } from '../types/webhook.js';
import { IncidentCoordinator } from './incident-coordinator/IncidentCoordinator.js';
import { extractServiceNameFromLabels, servicesMatch } from './incident-coordinator/normalizer.js';

export const FLAP_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
export const FLAP_THRESHOLD = 3; // >= 3 state transitions within FLAP_WINDOW_MS

interface FlappingEvaluation {
    isFlapping: boolean;
    flapCount: number;
}

const inFlightCoordination = new Map<string, Promise<void>>();

export class WebhookService {
    private prisma: PrismaClient;
    private logger: FastifyBaseLogger | undefined;

    constructor(prisma: PrismaClient, logger?: FastifyBaseLogger) {
        this.prisma = prisma;
        this.logger = logger;
    }

    /**
     * Resolves an alert (firing or resolved) by finding/provisioning the org-scoped
     * canonical service, updating or creating the anomaly, managing flapping &
     * auto-resolution / MTTR, and coordinating incidents.
     */
    public async processAlert(alert: AlertPayload, orgId: string): Promise<void> {
        if (!orgId) {
            throw new Error('Organization ID (orgId) is required to process alerts.');
        }

        const rawServiceName =
            extractServiceNameFromLabels(alert.labels) || alert.labels.service || 'unknown-service';
        const alertName = alert.labels.alertname || 'UnknownAlert';
        const status = alert.status || 'firing';

        this.logger?.info(
            `[VIGIL INGEST] Alert received: status=${status}, rawService=${rawServiceName}, alertname=${alertName}, severity=${alert.labels.severity}, orgId=${orgId}`
        );

        // Canonical service lookup scoped strictly to orgId (shared by firing and resolved)
        const existingService = await this.findCanonicalService(rawServiceName, orgId);
        const serviceName = existingService ? existingService.name : rawServiceName;
        const mappedMetric = this.resolveMetricName(alertName);

        if (status === 'resolved') {
            await this.processResolvedAlert(alert, orgId, serviceName, mappedMetric);
            return;
        }

        await this.processFiringAlert(alert, orgId, serviceName, mappedMetric, existingService);
    }

    private async findCanonicalService(rawServiceName: string, orgId: string) {
        const exact = await this.prisma.service.findUnique({
            where: { org_id_name: { org_id: orgId, name: rawServiceName } },
            select: { id: true, name: true, display_name: true, org_id: true },
        });
        if (exact) {
            return exact;
        }

        const orgServices = await this.prisma.service.findMany({
            where: { org_id: orgId },
            select: { id: true, name: true, display_name: true, org_id: true },
        });

        const matchedService = orgServices.find((s) => servicesMatch(s.name, rawServiceName));
        if (matchedService) {
            this.logger?.info(
                `[VIGIL INGEST] Fuzzy matched incoming alert service "${rawServiceName}" to existing canonical service "${matchedService.name}"`
            );
            return matchedService;
        }

        return null;
    }

    private async ensureService(
        serviceName: string,
        orgId: string,
        existingService: { id: string; name: string; display_name: string | null; org_id: string } | null
    ) {
        if (existingService) {
            return existingService;
        }

        const formattedDisplayName = serviceName
            .replace(/[-_]/g, ' ')
            .replace(/\b\w/g, (char) => char.toUpperCase());

        try {
            return await this.prisma.service.create({
                data: {
                    name: serviceName,
                    display_name: formattedDisplayName,
                    org_id: orgId,
                },
                select: { id: true, name: true, display_name: true, org_id: true },
            });
        } catch (err: unknown) {
            if ((err as { code?: string }).code === 'P2002') {
                const raced = await this.prisma.service.findUnique({
                    where: { org_id_name: { org_id: orgId, name: serviceName } },
                    select: { id: true, name: true, display_name: true, org_id: true },
                });
                if (raced) return raced;
            }
            throw err;
        }
    }

    private async processFiringAlert(
        alert: AlertPayload,
        orgId: string,
        serviceName: string,
        mappedMetric: string,
        existingService: { id: string; name: string; display_name: string | null; org_id: string } | null
    ): Promise<void> {
        const service = await this.ensureService(serviceName, orgId, existingService);
        const severity = this.translateSeverity(alert.labels.severity);
        const detectedAt = new Date(alert.startsAt);
        const now = new Date();

        let anomaly: {
            id: string;
            incident_id: string | null;
            alert_status: string;
            flap_transitions: number;
            last_state_change_at: Date | null;
        } | null;
        let isNewAnomaly = true;

        try {
            anomaly = await this.prisma.anomaly.create({
                data: {
                    metric_name: mappedMetric,
                    service_name: serviceName,
                    service_id: service.id,
                    severity,
                    detected_at: detectedAt,
                    raw_payload: alert as unknown as Prisma.InputJsonValue,
                    processed: false,
                    alert_status: 'firing',
                    last_state_change_at: now,
                    org_id: orgId,
                },
            });
        } catch (err: unknown) {
            if ((err as { code?: string }).code === 'P2002') {
                isNewAnomaly = false;
                anomaly = await this.prisma.anomaly.findUnique({
                    where: {
                        org_id_metric_name_service_name_detected_at: {
                            org_id: orgId,
                            metric_name: mappedMetric,
                            service_name: serviceName,
                            detected_at: detectedAt,
                        },
                    },
                });
            } else {
                throw err;
            }
        }

        if (!anomaly) return;

        // Re-firing on a previously resolved anomaly (same startsAt)
        if (!isNewAnomaly) {
            if (anomaly.alert_status === 'resolved') {
                await this.prisma.anomaly.update({
                    where: { id: anomaly.id },
                    data: {
                        alert_status: 'firing',
                        resolved_at: null,
                        severity,
                        raw_payload: alert as unknown as Prisma.InputJsonValue,
                        flap_transitions: { increment: 1 },
                        last_state_change_at: now,
                    },
                });

                if (anomaly.incident_id) {
                    const incident = await this.prisma.incident.findUnique({
                        where: { id: anomaly.incident_id },
                        include: { anomalies: true },
                    });

                    if (incident) {
                        const flapping = this.evaluateFlapping(incident.anomalies, now, incident.is_flapping, incident.flap_count);
                        const wasAutoResolved = incident.status === 'RESOLVED' && incident.auto_resolved;

                        await this.prisma.incident.update({
                            where: { id: incident.id },
                            data: {
                                ...(wasAutoResolved
                                    ? {
                                          status: 'OPEN',
                                          resolved_at: null,
                                          mttr_seconds: null,
                                          auto_resolved: false,
                                      }
                                    : {}),
                                is_flapping: flapping.isFlapping,
                                flap_count: flapping.flapCount,
                                updated_at: now,
                            },
                        });

                        if (wasAutoResolved || incident.status === 'OPEN') {
                            await this.triggerCoordinatorSettleReset(incident.id, incident.started_at, orgId);
                        }
                        return;
                    }
                }
            }
            return;
        }

        // Fresh firing anomaly (new startsAt):
        // Check if an active incident (OPEN/PROCESSING/PENDING_REVIEW) already exists with this service
        // or if a recently auto-resolved incident within FLAP_WINDOW_MS should be reopened.
        const flapWindowStart = new Date(now.getTime() - FLAP_WINDOW_MS);

        const activeIncident = await this.prisma.incident.findFirst({
            where: {
                org_id: orgId,
                status: { in: ['OPEN', 'PROCESSING', 'PENDING_REVIEW'] },
                updated_at: { gte: flapWindowStart },
                anomalies: {
                    some: {
                        service_name: serviceName,
                        metric_name: mappedMetric,
                    },
                },
            },
            include: { anomalies: true },
            orderBy: { started_at: 'asc' },
        });

        if (activeIncident) {
            const hadResolvedBefore = activeIncident.anomalies.some(
                (a) =>
                    a.service_name === serviceName &&
                    a.metric_name === mappedMetric &&
                    a.alert_status === 'resolved'
            );

            await this.prisma.anomaly.update({
                where: { id: anomaly.id },
                data: {
                    incident_id: activeIncident.id,
                    ...(hadResolvedBefore ? { flap_transitions: 1, last_state_change_at: now } : {}),
                },
            });

            if (hadResolvedBefore) {
                const refreshed = await this.prisma.incident.findUnique({
                    where: { id: activeIncident.id },
                    include: { anomalies: true },
                });
                if (refreshed) {
                    const flapping = this.evaluateFlapping(
                        refreshed.anomalies,
                        now,
                        refreshed.is_flapping,
                        refreshed.flap_count
                    );
                    await this.prisma.incident.update({
                        where: { id: activeIncident.id },
                        data: {
                            is_flapping: flapping.isFlapping,
                            flap_count: flapping.flapCount,
                            updated_at: now,
                        },
                    });
                }
            }

            if (activeIncident.status === 'OPEN') {
                await this.triggerCoordinatorSettleReset(activeIncident.id, activeIncident.started_at, orgId);
            }
            return;
        }

        // Check for a recently auto-resolved incident on (org_id, service_name, metric_name) within FLAP_WINDOW_MS
        const recentlyAutoResolved = await this.prisma.incident.findFirst({
            where: {
                org_id: orgId,
                status: 'RESOLVED',
                auto_resolved: true,
                resolved_at: { gte: flapWindowStart },
                anomalies: {
                    some: {
                        service_name: serviceName,
                        metric_name: mappedMetric,
                    },
                },
            },
            include: { anomalies: true },
            orderBy: { resolved_at: 'desc' },
        });

        if (recentlyAutoResolved) {
            this.logger?.info(
                `[VIGIL INGEST] Re-firing detected for (${serviceName}, ${mappedMetric}) on recently auto-resolved incident ${recentlyAutoResolved.id}. Reopening incident.`
            );

            await this.prisma.anomaly.update({
                where: { id: anomaly.id },
                data: {
                    incident_id: recentlyAutoResolved.id,
                    flap_transitions: 1,
                    last_state_change_at: now,
                },
            });

            const refreshed = await this.prisma.incident.findUnique({
                where: { id: recentlyAutoResolved.id },
                include: { anomalies: true },
            });

            const flapping = this.evaluateFlapping(
                refreshed?.anomalies ?? recentlyAutoResolved.anomalies,
                now,
                recentlyAutoResolved.is_flapping,
                recentlyAutoResolved.flap_count
            );

            await this.prisma.incident.update({
                where: { id: recentlyAutoResolved.id },
                data: {
                    status: 'OPEN',
                    resolved_at: null,
                    mttr_seconds: null,
                    auto_resolved: false,
                    is_flapping: flapping.isFlapping,
                    flap_count: flapping.flapCount,
                    updated_at: now,
                },
            });

            await this.triggerCoordinatorSettleReset(
                recentlyAutoResolved.id,
                recentlyAutoResolved.started_at,
                orgId
            );
            return;
        }

        // Standard path for new firing anomaly: await IncidentCoordinator synchronously
        // so sequential [firing, resolved] batches see the linked incident_id.
        await this.coordinateAnomaly(anomaly.id, orgId, serviceName, mappedMetric);
    }

    private async processResolvedAlert(
        alert: AlertPayload,
        orgId: string,
        serviceName: string,
        mappedMetric: string
    ): Promise<void> {
        const coordKey = `${orgId}::${serviceName}::${mappedMetric}`;
        const pendingCoord = inFlightCoordination.get(coordKey);
        if (pendingCoord) {
            await pendingCoord.catch(() => undefined);
        }

        const now = new Date();
        const parsedEndsAt = alert.endsAt ? new Date(alert.endsAt) : null;
        const resolvedAt =
            parsedEndsAt && !Number.isNaN(parsedEndsAt.getTime()) ? parsedEndsAt : now;
        const parsedStartsAt = alert.startsAt ? new Date(alert.startsAt) : null;
        const hasValidStartsAt =
            parsedStartsAt !== null && !Number.isNaN(parsedStartsAt.getTime());

        // 1. Try exact startsAt match on firing anomaly
        let firingAnomaly = hasValidStartsAt
            ? await this.prisma.anomaly.findFirst({
                  where: {
                      org_id: orgId,
                      service_name: serviceName,
                      metric_name: mappedMetric,
                      detected_at: parsedStartsAt,
                      alert_status: 'firing',
                  },
              })
            : null;

        // 2. Otherwise match latest active firing anomaly for (org_id, service_name, metric_name)
        if (!firingAnomaly) {
            firingAnomaly = await this.prisma.anomaly.findFirst({
                where: {
                    org_id: orgId,
                    service_name: serviceName,
                    metric_name: mappedMetric,
                    alert_status: 'firing',
                    incident: {
                        status: { in: ['OPEN', 'PROCESSING', 'PENDING_REVIEW', 'APPROVED'] },
                    },
                },
                orderBy: { detected_at: 'desc' },
            });
        }

        if (!firingAnomaly) {
            firingAnomaly = await this.prisma.anomaly.findFirst({
                where: {
                    org_id: orgId,
                    service_name: serviceName,
                    metric_name: mappedMetric,
                    alert_status: 'firing',
                },
                orderBy: { detected_at: 'desc' },
            });
        }

        if (!firingAnomaly) {
            this.logger?.info(
                `[VIGIL INGEST] Resolved alert ignored (no active firing anomaly found): org=${orgId}, service=${serviceName}, metric=${mappedMetric}`
            );
            return;
        }

        const updatedAnomaly = await this.prisma.anomaly.update({
            where: { id: firingAnomaly.id },
            data: {
                alert_status: 'resolved',
                resolved_at: resolvedAt,
                flap_transitions: { increment: 1 },
                last_state_change_at: now,
            },
        });

        if (!updatedAnomaly.incident_id) {
            return;
        }

        const incident = await this.prisma.incident.findUnique({
            where: { id: updatedAnomaly.incident_id },
            include: { anomalies: true },
        });

        if (!incident) {
            return;
        }

        const flapping = this.evaluateFlapping(
            incident.anomalies,
            now,
            incident.is_flapping,
            incident.flap_count
        );

        const allResolved =
            incident.anomalies.length > 0 &&
            incident.anomalies.every((a) => a.alert_status === 'resolved');

        if (allResolved && !flapping.isFlapping) {
            const latestResolvedMs = incident.anomalies.reduce((maxMs, a) => {
                const ts = a.resolved_at ? a.resolved_at.getTime() : resolvedAt.getTime();
                return Math.max(maxMs, ts);
            }, resolvedAt.getTime());
            const finalResolvedAt = new Date(latestResolvedMs);
            const mttrSeconds = Math.max(
                0,
                Math.round((finalResolvedAt.getTime() - incident.started_at.getTime()) / 1000)
            );

            await this.prisma.incident.update({
                where: { id: incident.id },
                data: {
                    status: 'RESOLVED',
                    resolved_at: finalResolvedAt,
                    mttr_seconds: mttrSeconds,
                    auto_resolved: true,
                    is_flapping: false,
                    flap_count: flapping.flapCount,
                },
            });

            if (incident.status === 'OPEN' && this.prisma.scheduledJob) {
                await this.prisma.scheduledJob.updateMany({
                    where: {
                        incident_id: incident.id,
                        job_type: 'SETTLE_INCIDENT',
                        status: 'PENDING',
                    },
                    data: {
                        status: 'COMPLETED',
                        last_error: 'Cancelled: incident auto-resolved',
                    },
                });
            }

            this.logger?.info(
                `[VIGIL INGEST] Incident ${incident.id} auto-resolved (MTTR: ${mttrSeconds}s).`
            );
        } else if (
            flapping.isFlapping !== incident.is_flapping ||
            flapping.flapCount !== incident.flap_count
        ) {
            await this.prisma.incident.update({
                where: { id: incident.id },
                data: {
                    is_flapping: flapping.isFlapping,
                    flap_count: flapping.flapCount,
                },
            });
        }
    }

    /**
     * Evaluates state transitions per (service_name, metric_name) within FLAP_WINDOW_MS.
     * Grouping by (service_name, metric_name) avoids false positives when multiple
     * distinct services in a cascade each resolve once cleanly.
     */
    private evaluateFlapping(
        anomalies: Array<{
            service_name: string;
            metric_name: string;
            flap_transitions: number;
            last_state_change_at: Date | null;
        }>,
        now: Date,
        existingIsFlapping: boolean,
        existingFlapCount: number
    ): FlappingEvaluation {
        const windowStartMs = now.getTime() - FLAP_WINDOW_MS;
        const transitionsByKey = new Map<string, number>();

        for (const a of anomalies) {
            if (!a.last_state_change_at || a.last_state_change_at.getTime() < windowStartMs) {
                continue;
            }
            const key = `${a.service_name}::${a.metric_name}`;
            transitionsByKey.set(key, (transitionsByKey.get(key) ?? 0) + (a.flap_transitions || 0));
        }

        let maxTransitions = 0;
        for (const count of transitionsByKey.values()) {
            if (count > maxTransitions) {
                maxTransitions = count;
            }
        }

        const flapCount = Math.max(existingFlapCount, maxTransitions);
        const isFlapping = existingIsFlapping || maxTransitions >= FLAP_THRESHOLD;

        return { isFlapping, flapCount };
    }

    private async triggerCoordinatorSettleReset(
        incidentId: string,
        startedAt: Date,
        orgId: string
    ): Promise<void> {
        try {
            const coordinator = new IncidentCoordinator(incidentId, this.prisma, this.logger);
            await coordinator.resetSettleTimer(incidentId, startedAt, orgId);
        } catch (err) {
            (this.logger ?? console).error(
                err,
                `Failed to reset settle timer for incident ${incidentId}`
            );
            throw err;
        }
    }

    public async processDeployment(
        commit: GitHubCommit,
        headCommit: { id?: string; author?: { name?: string }; timestamp?: string } | null,
        ref: string,
        orgId?: string
    ): Promise<void> {
        const filesChanged = [...commit.added, ...commit.removed, ...commit.modified];

        let serviceName = this.extractServiceName(filesChanged);
        if (!serviceName) {
            serviceName = 'api-service';
            this.logger?.info(
                `Commit ${commit.id} did not match monorepo package dirs; defaulting service_name to "${serviceName}".`
            );
        }

        const branch = ref.replace('refs/heads/', '');
        const author = commit.author?.name || headCommit?.author?.name || 'unknown';
        const commitSha = commit.id;
        const prTitle = commit.message.split('\n')[0] ?? null;
        const deployedAt = new Date(commit.timestamp || headCommit?.timestamp || new Date());

        this.logger?.info(
            `Registering deployment event for service ${serviceName}, commit: ${commitSha}, org: ${orgId || 'unassigned'}`
        );

        const deployEvent = await this.prisma.deployEvent.create({
            data: {
                service_name: serviceName,
                pr_title: prTitle,
                branch,
                author,
                commit_sha: commitSha,
                files_changed: filesChanged,
                deployed_at: deployedAt,
                org_id: orgId || null,
            },
        });

        await IncidentCoordinator.onDeployArrived(deployEvent.id, this.prisma, this.logger);
    }

    private extractServiceName(files: string[]): string | null {
        const serviceRoots = ['packages', 'services', 'apps', 'components', 'src'];

        for (const file of files) {
            const normalizedPath = file.replace(/\\/g, '/');
            const parts = normalizedPath.split('/');

            if (parts.length > 1) {
                const rootDir = parts[0];
                if (rootDir && serviceRoots.includes(rootDir)) {
                    const secondDir = parts[1];
                    if (secondDir) {
                        return `${secondDir}-service`;
                    }
                } else if (rootDir) {
                    return `${rootDir}-service`;
                }
            }
        }
        return null;
    }

    /**
     * Intelligent mapper to resolve incoming Alertmanager alert names to
     * Vigil's standard Prometheus metric names to prevent correlation breaks.
     */
    private resolveMetricName(alertname: string): string {
        const lower = alertname.toLowerCase();

        const metricRules: Array<{ keywords: string[]; standardName: string }> = [
            { keywords: ['cpu', 'processor'], standardName: 'cpu_usage_percent' },
            { keywords: ['memory', 'mem', 'ram'], standardName: 'memory_usage_percent' },
            { keywords: ['error', 'fail', 'exception', 'crash', '5xx', 'status5'], standardName: 'error_rate' },
            { keywords: ['traffic', 'request_rate', 'rps', 'qps', 'throughput', 'volume'], standardName: 'request_rate' },
            { keywords: ['latency', 'duration', 'delay', 'response_time', 'p99', 'p95', 'p90'], standardName: 'p99_latency_ms' },
            { keywords: ['connection', 'conn', 'pool'], standardName: 'db_connections' },
            { keywords: ['network', 'bandwidth', 'net_'], standardName: 'network_io_bytes' },
            { keywords: ['disk', 'storage', 'io_'], standardName: 'disk_io_bytes' },
        ];

        for (const rule of metricRules) {
            if (rule.keywords.some((keyword) => lower.includes(keyword))) {
                return rule.standardName;
            }
        }

        let normalized = alertname
            .replace(/([a-z])([A-Z])/g, '$1_$2')
            .replace(/[\s\-./]+/g, '_')
            .toLowerCase();

        const noiseWords = [
            'alert',
            'warning',
            'critical',
            'high',
            'low',
            'too',
            'excessive',
            'anomaly',
            'incident',
            'error',
        ];

        for (const word of noiseWords) {
            normalized = normalized.replace(
                new RegExp(`^${word}_|_?${word}_|_?${word}$`, 'g'),
                '_'
            );
        }

        return normalized.replace(/_+/g, '_').replace(/^_+|_+$/g, '');
    }

    private translateSeverity(severity?: string): Severity {
        if (!severity) return 'WARNING';

        const lower = severity.toLowerCase().trim();

        switch (lower) {
            case 'critical':
            case 'error':
            case 'fatal':
            case 'err':
            case 'panic':
                return 'CRITICAL';

            case 'info':
            case 'debug':
            case 'notice':
            case 'verbose':
                return 'INFO';

            case 'warning':
            case 'warn':
                return 'WARNING';

            default:
                return 'WARNING';
        }
    }

    private async coordinateAnomaly(
        anomalyId: string,
        orgId: string,
        serviceName: string,
        mappedMetric: string
    ): Promise<void> {
        const coordKey = `${orgId}::${serviceName}::${mappedMetric}`;
        const run = (async () => {
            const coordinator = new IncidentCoordinator(anomalyId, this.prisma, this.logger);
            await coordinator.coordinate();
        })();

        inFlightCoordination.set(coordKey, run);
        try {
            await run;
        } catch (err) {
            (this.logger ?? console).error(err, `Failed to coordinate anomaly ${anomalyId}`);
            throw err;
        } finally {
            if (inFlightCoordination.get(coordKey) === run) {
                inFlightCoordination.delete(coordKey);
            }
        }
    }
}
