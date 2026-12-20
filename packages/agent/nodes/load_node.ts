import { type Anomaly, type DeployEvent, type Topology } from '@prisma/client';
import type { TopologyGraph, ServiceNode } from '../../shared/topology/types.js';
import { TopologyGraphImpl } from '../../shared/topology/graph.js';
import { prisma } from '../prisma.js';
import { logger } from '../../shared/index.js';
import { decryptSecret } from '../../shared/crypto.js';
import { AgentStateSchema } from '../agentStateSchema.js';
import { AgentError } from '../errors.js';

const nodeLogger = logger.child({ context: 'load_node' });

// ─── load_node ────────────────────────────────────────────────────────────────
//
// Node 1 of the incident analysis graph. Runs once per incident at graph entry.
//
// Responsibilities:
//   1. Fetch the incident and its owning Organization (fail closed if missing)
//      and decrypt all per-org secrets via packages/shared/crypto.ts.
//   2. Fetch all Anomaly rows linked to this incident (SELECT FOR UPDATE SKIP
//      LOCKED) — prevents a parallel graph run from re-processing the same rows.
//   3. Build the org-scoped topology graph from the topology table.
//   4. Query deploy_events for every affected service relative to anchorTime
//      (incident.started_at ?? earliestAnomalyAt ?? now), strictly scoped by org_id.

function decryptOptionalSecret(value: string | null | undefined, field: string): string | null {
    if (!value) {
        return null;
    }
    try {
        return decryptSecret(value);
    } catch (err) {
        throw new AgentError('load', `Failed to decrypt organization credential: ${field}`, err);
    }
}

export async function load_node(
    state: typeof AgentStateSchema.State
): Promise<Partial<typeof AgentStateSchema.State>> {
    const incidentId = state.incidentId;
    nodeLogger.info({ incidentId }, 'load_node: starting data fetch');

    // ── 0. Fetch incident & organization config (fail closed) ────────────────
    let incident;
    try {
        incident = await prisma.incident.findUnique({
            where: { id: incidentId },
            include: { org: true },
        });
    } catch (err) {
        throw new AgentError('load', 'Failed to fetch incident or organization from DB', err);
    }

    if (!incident || !incident.org) {
        throw new AgentError('load', 'Incident or organization not found');
    }

    const incidentOrgId = incident.org.id;
    const orgConfig = {
        orgId: incidentOrgId,
        geminiApiKey: decryptOptionalSecret(incident.org.gemini_api_key, 'gemini_api_key'),
        geminiModel: incident.org.gemini_model ?? null,
        prometheusUrl: decryptOptionalSecret(incident.org.prometheus_url, 'prometheus_url'),
        slackWebhookUrl: decryptOptionalSecret(incident.org.slack_webhook_url, 'slack_webhook_url'),
        slackBotToken: decryptOptionalSecret(incident.org.slack_bot_token, 'slack_bot_token'),
        slackOncallUserId: incident.org.slack_oncall_user_id ?? null,
        slackIncidentsChannel: incident.org.slack_incidents_channel ?? null,
        slackSigningSecret: decryptOptionalSecret(incident.org.slack_signing_secret, 'slack_signing_secret'),
        deployWindowMinutes: incident.org.deploy_window_minutes ?? 30,
    };

    // ── 1. Fetch anomalies (SELECT FOR UPDATE SKIP LOCKED) ───────────────────
    // Raw SQL is used here because Prisma does not expose SKIP LOCKED through
    // its high-level API. The result is cast to the Prisma Anomaly shape.
    // FATAL: without anomalies the entire graph has nothing to analyse.
    let rawAnomalies: Anomaly[];
    try {
        rawAnomalies = await prisma.$queryRaw`
            SELECT *
            FROM anomalies
            WHERE incident_id = ${incidentId}::uuid
            FOR UPDATE SKIP LOCKED
        `;
    } catch (err) {
        throw new AgentError('load', 'Failed to fetch anomalies from DB', err);
    }

    nodeLogger.info({ count: rawAnomalies.length }, 'load_node: anomalies fetched');

    // ── 2. Fetch org-scoped topology graph ───────────────────────────────────
    // DEGRADED: topology failure does not abort the run. Downstream nodes must
    // null-check state.topology. RCA still runs, just without graph traversal.
    let topology: TopologyGraph | null = null;
    try {
        topology = await getTopologyGraph(incidentOrgId);
    } catch (err) {
        nodeLogger.warn(
            { err: err instanceof Error ? err.message : String(err) },
            'load_node: topology fetch failed — continuing without graph'
        );
    }

    // ── 3. Fetch recent deploy events relative to incident anchorTime ────────
    // DEGRADED: deploy event failure skips deploy correlation, not a blocker.
    const affectedServices = [...new Set(rawAnomalies.map((a) => a.service_name))];

    let earliestAnomalyAt: Date | null = null;
    let latestAnomalyAt: Date | null = null;
    for (const anomaly of rawAnomalies) {
        const ts =
            anomaly.detected_at instanceof Date
                ? anomaly.detected_at
                : new Date(anomaly.detected_at);
        if (!earliestAnomalyAt || ts < earliestAnomalyAt) {
            earliestAnomalyAt = ts;
        }
        if (!latestAnomalyAt || ts > latestAnomalyAt) {
            latestAnomalyAt = ts;
        }
    }

    const anchorTime = incident.started_at ?? earliestAnomalyAt ?? new Date();
    const windowMinutes = orgConfig.deployWindowMinutes ?? 30;
    const lookbackMs = Math.max(windowMinutes * 2, 60) * 60 * 1000;
    const since = new Date(anchorTime.getTime() - lookbackMs);
    const until =
        latestAnomalyAt && latestAnomalyAt > anchorTime ? latestAnomalyAt : anchorTime;

    let recentDeployments: DeployEvent[] = [];
    if (affectedServices.length > 0) {
        try {
            recentDeployments = await prisma.deployEvent.findMany({
                where: {
                    org_id: incidentOrgId,
                    service_name: { in: affectedServices },
                    deployed_at: { gte: since, lte: until },
                },
                orderBy: { deployed_at: 'desc' },
            });
        } catch (err) {
            nodeLogger.warn(
                { err: err instanceof Error ? err.message : String(err) },
                'load_node: deploy events fetch failed — continuing without deploy correlation'
            );
        }
    }

    nodeLogger.info(
        {
            count: recentDeployments.length,
            anchorTime: anchorTime.toISOString(),
            since: since.toISOString(),
            until: until.toISOString(),
        },
        'load_node: deploy events fetched'
    );

    return {
        rawAnomalies,
        topology,
        recentDeployments,
        orgConfig,
        incidentStartedAt: anchorTime,
    };
}

// ─── getTopologyGraph ─────────────────────────────────────────────────────────
//
// Fetches all rows from the `topology` table strictly scoped by orgId and
// assembles a TopologyGraphImpl.

async function getTopologyGraph(orgId: string): Promise<TopologyGraph> {
    const rows: Topology[] = await prisma.topology.findMany({
        where: { org_id: orgId },
    });

    nodeLogger.info({ count: rows.length, orgId }, 'load_node: topology rows fetched');

    // ── Pass 1: ensure every referenced service has a node ───────────────────
    const services = new Map<string, ServiceNode>();

    const ensureNode = (id: string): void => {
        if (!services.has(id)) {
            services.set(id, {
                id,
                displayName: id,
                dependsOn: [],
                dependents: [],
                prometheusLabels: {},
            });
        }
    };

    for (const row of rows) {
        ensureNode(row.upstream_service);
        ensureNode(row.downstream_service);

        if (row.display_name) {
            services.get(row.downstream_service)!.displayName = row.display_name;
        }
    }

    // ── Pass 2: wire dependsOn edges ─────────────────────────────────────────
    for (const row of rows) {
        services.get(row.downstream_service)!.dependsOn.push({
            serviceId: row.upstream_service,
            description: row.description ?? undefined,
        });
    }

    // ── Pass 3: compute reverse graph (dependents) ───────────────────────────
    for (const node of services.values()) {
        for (const edge of node.dependsOn) {
            services.get(edge.serviceId)!.dependents.push(node.id);
        }
    }

    return new TopologyGraphImpl(services);
}
