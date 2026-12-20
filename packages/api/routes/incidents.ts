import type { FastifyPluginAsync } from 'fastify';
import type { Prisma } from '@prisma/client';
import { WebClient } from '@slack/web-api';
import { decryptSecret } from '../lib/crypto.js';

interface IncidentsQuery {
    cursor?: string;
    limit?: string;
    status?: string;
    severity?: string;
}

const VALID_INCIDENT_STATUSES = [
    'OPEN',
    'PENDING_REVIEW',
    'APPROVED',
    'DISMISSED',
    'PROCESSING',
    'FAILED',
    'RESOLVED',
] as const;

function safeDecryptOrgSecret(
    encrypted: string | null | undefined,
    log: { warn: (obj: unknown, msg: string) => void },
    field: string,
    orgId: string
): string | null {
    if (!encrypted) return null;
    try {
        return decryptSecret(encrypted);
    } catch (err) {
        log.warn(
            { err: err instanceof Error ? err.message : String(err), orgId, field },
            'Failed to decrypt per-org Slack credential — failing closed'
        );
        return null;
    }
}

const incidentsRoutes: FastifyPluginAsync = async (fastify) => {
    // GET /api/incidents - Fetch paginated incidents scoped to current user's org
    fastify.get(
        '/incidents',
        {
            preHandler: [fastify.authenticate],
            schema: {
                description:
                    'Returns a cursor-paginated list of incidents scoped to the authenticated user\'s organization. Supports infinite scroll pagination and filtering by severity and status.',
                tags: ['Incidents'],
                querystring: {
                    type: 'object',
                    properties: {
                        cursor: { type: 'string', description: 'Base64 encoded pagination cursor from nextCursor' },
                        limit: { type: 'string', description: 'Number of items to fetch (default: 20, max: 50)' },
                        status: {
                            type: 'string',
                            description: 'Filter by incident status (OPEN, PENDING_REVIEW, APPROVED, DISMISSED, PROCESSING, FAILED, RESOLVED)',
                        },
                        severity: { type: 'string', description: 'Filter by severity (CRITICAL, WARNING, INFO)' },
                    },
                },
                response: {
                    200: {
                        type: 'object',
                        properties: {
                            data: {
                                type: 'array',
                                items: {
                                    type: 'object',
                                    properties: {
                                        id: { type: 'string' },
                                        thread_id: { type: 'string' },
                                        status: { type: 'string' },
                                        services_affected: { type: 'array', items: { type: 'string' } },
                                        root_cause_service: { type: 'string', nullable: true },
                                        rca_summary: { type: 'string', nullable: true },
                                        confidence: { type: 'string', nullable: true },
                                        started_at: { type: 'string' },
                                        updated_at: { type: 'string' },
                                        resolved_at: { type: 'string', nullable: true },
                                        mttr_seconds: { type: 'number', nullable: true },
                                        auto_resolved: { type: 'boolean' },
                                        is_flapping: { type: 'boolean' },
                                        flap_count: { type: 'number' },
                                        anomaly_count: { type: 'number' },
                                    },
                                },
                            },
                            nextCursor: { type: 'string', nullable: true },
                            hasMore: { type: 'boolean' },
                            total: { type: 'number' },
                            activeTotal: { type: 'number' },
                        },
                    },
                    401: {
                        type: 'object',
                        properties: { error: { type: 'string' } },
                    },
                    500: {
                        type: 'object',
                        properties: { error: { type: 'string' } },
                    },
                },
            },
        },
        async (request, reply) => {
            const orgId = request.user?.org_id;
            if (!orgId) {
                return reply.status(401).send({ error: 'Unauthorized: missing organization context' });
            }

            const { cursor, limit: limitStr, status, severity } = request.query as IncidentsQuery;
            const limit = Math.min(Math.max(parseInt(limitStr || '20', 10), 1), 50);

            const whereClause: Prisma.IncidentWhereInput = {
                org_id: orgId,
            };

            if (status) {
                whereClause.status = status.toUpperCase() as Prisma.EnumIncidentStatusFilter;
            }

            if (severity) {
                whereClause.anomalies = {
                    some: {
                        severity: severity.toUpperCase() as Prisma.EnumSeverityFilter,
                    },
                };
            }

            if (cursor) {
                try {
                    const decoded = JSON.parse(Buffer.from(cursor, 'base64').toString('utf-8')) as {
                        started_at?: string;
                        id?: string;
                    };
                    if (decoded.started_at && decoded.id) {
                        whereClause.OR = [
                            {
                                started_at: {
                                    lt: new Date(decoded.started_at),
                                },
                            },
                            {
                                started_at: new Date(decoded.started_at),
                                id: {
                                    lt: decoded.id,
                                },
                            },
                        ];
                    }
                } catch (err) {
                    fastify.log.warn({ err }, 'Invalid pagination cursor passed');
                }
            }

            try {
                const incidents = await fastify.prisma.incident.findMany({
                    where: whereClause,
                    take: limit + 1,
                    orderBy: [
                        { started_at: 'desc' },
                        { id: 'desc' },
                    ],
                    include: {
                        _count: {
                            select: { anomalies: true },
                        },
                    },
                });

                const totalCount = await fastify.prisma.incident.count({
                    where: { org_id: orgId },
                });

                const activeCount = await fastify.prisma.incident.count({
                    where: {
                        org_id: orgId,
                        status: { in: ['OPEN', 'PENDING_REVIEW', 'PROCESSING'] },
                    },
                });

                const hasMore = incidents.length > limit;
                const items = hasMore ? incidents.slice(0, limit) : incidents;

                let nextCursor: string | null = null;
                if (hasMore && items.length > 0) {
                    const lastItem = items[items.length - 1];
                    if (lastItem) {
                        const cursorPayload = {
                            started_at: lastItem.started_at.toISOString(),
                            id: lastItem.id,
                        };
                        nextCursor = Buffer.from(JSON.stringify(cursorPayload)).toString('base64');
                    }
                }

                const formattedData = items.map((inc) => ({
                    id: inc.id,
                    thread_id: inc.thread_id,
                    status: inc.status,
                    services_affected: inc.services_affected,
                    root_cause_service: inc.root_cause_service,
                    rca_summary: inc.rca_summary,
                    confidence: inc.confidence,
                    started_at: inc.started_at.toISOString(),
                    updated_at: inc.updated_at.toISOString(),
                    resolved_at: inc.resolved_at ? inc.resolved_at.toISOString() : null,
                    mttr_seconds: inc.mttr_seconds ?? null,
                    auto_resolved: inc.auto_resolved,
                    is_flapping: inc.is_flapping,
                    flap_count: inc.flap_count,
                    anomaly_count: inc._count.anomalies,
                }));

                return reply.send({
                    data: formattedData,
                    nextCursor,
                    hasMore,
                    total: totalCount,
                    activeTotal: activeCount,
                });
            } catch (err) {
                fastify.log.error(err, 'Failed to fetch incidents list');
                return reply.status(500).send({ error: 'Failed to retrieve incidents list' });
            }
        }
    );

    // GET /api/incidents/:id - Fetch single incident details
    fastify.get(
        '/incidents/:id',
        {
            preHandler: [fastify.authenticate],
            schema: {
                description: 'Fetch detailed diagnostic information for a specific incident by ID.',
                tags: ['Incidents'],
                params: {
                    type: 'object',
                    properties: {
                        id: { type: 'string' },
                    },
                    required: ['id'],
                },
            },
        },
        async (request, reply) => {
            const orgId = request.user?.org_id;
            if (!orgId) {
                return reply.status(401).send({ error: 'Unauthorized: missing organization context' });
            }
            const { id } = request.params as { id: string };

            try {
                const incident = await fastify.prisma.incident.findFirst({
                    where: {
                        id,
                        org_id: orgId,
                    },
                    include: {
                        anomalies: {
                            select: {
                                id: true,
                                metric_name: true,
                                service_name: true,
                                severity: true,
                                detected_at: true,
                                alert_status: true,
                                resolved_at: true,
                                flap_transitions: true,
                                raw_payload: true,
                            },
                            orderBy: { detected_at: 'asc' },
                        },
                        _count: {
                            select: { anomalies: true },
                        },
                    },
                });

                if (!incident) {
                    return reply.status(404).send({ error: 'Incident not found' });
                }

                let timeline = Array.isArray(incident.timeline) ? (incident.timeline as unknown[]) : [];
                if (timeline.length === 0 && incident.anomalies.length > 0) {
                    timeline = incident.anomalies.map((anom) => ({
                        time: new Date(anom.detected_at).toLocaleTimeString([], {
                            hour: '2-digit',
                            minute: '2-digit',
                            second: '2-digit',
                        }),
                        event: `${anom.metric_name} alert triggered on ${anom.service_name}`,
                        status:
                            anom.severity === 'CRITICAL'
                                ? 'error'
                                : anom.severity === 'WARNING'
                                  ? 'warning'
                                  : 'info',
                    }));

                    for (const anom of incident.anomalies) {
                        if (anom.alert_status === 'resolved' && anom.resolved_at) {
                            timeline.push({
                                time: new Date(anom.resolved_at).toLocaleTimeString([], {
                                    hour: '2-digit',
                                    minute: '2-digit',
                                    second: '2-digit',
                                }),
                                event: `${anom.metric_name} resolved on ${anom.service_name}`,
                                status: 'success',
                            });
                        }
                    }

                    if (incident.rca_summary) {
                        timeline.push({
                            time: new Date(incident.updated_at).toLocaleTimeString([], {
                                hour: '2-digit',
                                minute: '2-digit',
                                second: '2-digit',
                            }),
                            event: 'Vigil Agent grouped alerts and finalized RCA report',
                            status: 'info',
                        });
                    }
                }

                const titleLine = incident.rca_summary ? incident.rca_summary.split('\n')[0] : null;
                const title = titleLine
                    ? titleLine.replace(/^#+\s*/, '')
                    : `Outage on ${incident.services_affected.join(', ') || 'Service'}`;

                const firstService =
                    incident.services_affected.length > 0
                        ? incident.services_affected[0]
                        : 'unknown-service';

                return reply.send({
                    id: incident.id,
                    thread_id: incident.thread_id,
                    title,
                    status: incident.status.toLowerCase(),
                    severity: 'critical',
                    source: incident.root_cause_service || firstService,
                    services_affected: incident.services_affected,
                    root_cause_service: incident.root_cause_service,
                    root_cause_metric: incident.root_cause_metric,
                    scoring_breakdown: incident.scoring_breakdown ?? null,
                    rca_summary: incident.rca_summary,
                    causal_chain: incident.causal_chain,
                    blast_radius: incident.blast_radius,
                    ruled_out: incident.ruled_out,
                    fix_steps: incident.fix_steps,
                    notification_sent: incident.notification_sent,
                    confidence: incident.confidence
                        ? parseInt(incident.confidence.replace(/[^0-9]/g, '') || '90', 10)
                        : 90,
                    started_at: incident.started_at.toISOString(),
                    updated_at: incident.updated_at.toISOString(),
                    resolved_at: incident.resolved_at ? incident.resolved_at.toISOString() : null,
                    mttr_seconds: incident.mttr_seconds ?? null,
                    auto_resolved: incident.auto_resolved,
                    is_flapping: incident.is_flapping,
                    flap_count: incident.flap_count,
                    alertsCount: incident._count.anomalies,
                    timeline,
                    anomalies: incident.anomalies,
                });
            } catch (err) {
                fastify.log.error(err, `Failed to fetch details for incident ${id}`);
                return reply.status(500).send({ error: 'Failed to retrieve incident details' });
            }
        }
    );

    // PATCH /api/incidents/:id - Update incident status (e.g. resolve or dismiss) or RCA summary
    fastify.patch(
        '/incidents/:id',
        {
            preHandler: [fastify.authenticate],
            schema: {
                description: 'Update incident status (APPROVED/RESOLVED, DISMISSED, etc.) or RCA report draft.',
                tags: ['Incidents'],
                params: {
                    type: 'object',
                    properties: {
                        id: { type: 'string' },
                    },
                    required: ['id'],
                },
                body: {
                    type: 'object',
                    properties: {
                        status: { type: 'string' },
                        rca_summary: { type: 'string' },
                    },
                },
            },
        },
        async (request, reply) => {
            const orgId = request.user?.org_id;
            if (!orgId) {
                return reply.status(401).send({ error: 'Unauthorized: missing organization context' });
            }
            const { id } = request.params as { id: string };
            const { status, rca_summary } = request.body as { status?: string; rca_summary?: string };

            try {
                const existing = await fastify.prisma.incident.findFirst({
                    where: {
                        id,
                        org_id: orgId,
                    },
                });

                if (!existing) {
                    return reply.status(404).send({ error: 'Incident not found' });
                }

                const updateData: Prisma.IncidentUpdateInput = {};
                if (status) {
                    const upperStatus = status.toUpperCase();
                    if ((VALID_INCIDENT_STATUSES as readonly string[]).includes(upperStatus)) {
                        updateData.status = upperStatus as (typeof VALID_INCIDENT_STATUSES)[number];
                        if (
                            upperStatus === 'APPROVED' ||
                            upperStatus === 'RESOLVED' ||
                            upperStatus === 'DISMISSED'
                        ) {
                            const resolvedAt = new Date();
                            updateData.resolved_at = resolvedAt;
                            updateData.mttr_seconds = Math.max(
                                0,
                                Math.round(
                                    (resolvedAt.getTime() - existing.started_at.getTime()) / 1000
                                )
                            );
                        }

                        if (upperStatus === 'APPROVED') {
                            const targetOrgId = existing.org_id || orgId;
                            if (targetOrgId) {
                                const org = await fastify.prisma.organization.findUnique({
                                    where: { id: targetOrgId },
                                });

                                if (org) {
                                    const webhookUrl = safeDecryptOrgSecret(
                                        org.slack_webhook_url,
                                        fastify.log,
                                        'slack_webhook_url',
                                        org.id
                                    );
                                    const botToken = safeDecryptOrgSecret(
                                        org.slack_bot_token,
                                        fastify.log,
                                        'slack_bot_token',
                                        org.id
                                    );
                                    const targetChannel =
                                        org.slack_incidents_channel || org.slack_oncall_user_id;

                                    const reportContent =
                                        rca_summary ||
                                        existing.rca_summary ||
                                        'Incident marked resolved by operator.';
                                    const messageText = `[VIGIL INCIDENT RCA REPORT DISPATCHED]\nIncident ID: ${id} | Status: RESOLVED\n\n${reportContent}`;

                                    if (webhookUrl && webhookUrl.startsWith('https://hooks.slack.com/')) {
                                        try {
                                            const slackRes = await fetch(webhookUrl, {
                                                method: 'POST',
                                                headers: { 'Content-Type': 'application/json' },
                                                body: JSON.stringify({ text: messageText }),
                                            });
                                            if (slackRes.ok) {
                                                updateData.notification_sent = true;
                                            } else {
                                                fastify.log.warn(
                                                    { incidentId: id, status: slackRes.status },
                                                    'Slack webhook returned non-2xx status'
                                                );
                                            }
                                        } catch (slackErr) {
                                            fastify.log.error(
                                                slackErr,
                                                `Failed to dispatch Slack webhook for incident ${id}`
                                            );
                                        }
                                    } else if (botToken && targetChannel) {
                                        try {
                                            const client = new WebClient(botToken);
                                            const postRes = await client.chat.postMessage({
                                                channel: targetChannel,
                                                text: messageText,
                                            });
                                            if (postRes.ok) {
                                                updateData.notification_sent = true;
                                            } else {
                                                fastify.log.warn(
                                                    { incidentId: id, error: postRes.error },
                                                    'Slack Web API postMessage returned ok=false'
                                                );
                                            }
                                        } catch (slackErr) {
                                            fastify.log.error(
                                                slackErr,
                                                `Failed to dispatch Slack message for incident ${id}`
                                            );
                                        }
                                    } else {
                                        fastify.log.warn(
                                            { incidentId: id, orgId: org.id },
                                            'Per-org Slack credentials not configured; skipping dispatch without marking notification_sent'
                                        );
                                    }
                                }
                            }
                        }
                    }
                }
                if (rca_summary !== undefined) {
                    updateData.rca_summary = rca_summary;
                }

                const updated = await fastify.prisma.incident.update({
                    where: { id },
                    data: updateData,
                });

                return reply.send({
                    success: true,
                    incident: {
                        id: updated.id,
                        status: updated.status.toLowerCase(),
                        rca_summary: updated.rca_summary,
                        resolved_at: updated.resolved_at ? updated.resolved_at.toISOString() : null,
                        mttr_seconds: updated.mttr_seconds ?? null,
                        notification_sent: updated.notification_sent,
                    },
                });
            } catch (err) {
                fastify.log.error(err, `Failed to update incident ${id}`);
                return reply.status(500).send({ error: 'Failed to update incident' });
            }
        }
    );
};

export default incidentsRoutes;
