import type { RouteHandler } from "fastify";
import { WebhookService } from "../../services/webhookService.js";
import type { AlertmanagerPayload, GitHubPushPayload } from "../../types/webhook.js";

/**
 * Main handler to process Alertmanager webhook payloads.
 * Resolves organization strictly via api_key (with explicit local dev fallback
 * only when api_key is omitted and NODE_ENV !== 'production' && ENABLE_DEV_LOGIN === 'true'),
 * and routes both "firing" and "resolved" alerts to WebhookService.
 */
export const handleAlertmanagerWebhook: RouteHandler<{ Body: AlertmanagerPayload }> = async (
    request,
    reply
) => {
    const { alerts } = request.body;
    const prisma = request.server.prisma;

    const actionableAlerts = alerts.filter(
        (alert) => alert.status === "firing" || alert.status === "resolved"
    );
    const ignoredCount = alerts.length - actionableAlerts.length;
    const firingCount = actionableAlerts.filter((a) => a.status === "firing").length;
    const resolvedCount = actionableAlerts.length - firingCount;

    request.log.info(
        `Received webhook. Firing alerts: ${firingCount}, Resolved alerts: ${resolvedCount}, Ignored: ${ignoredCount}`
    );

    // Resolve target organization strictly from api_key (params, query, header, or bearer token).
    // Unauthenticated ?org_id= is ignored to prevent cross-tenant spoofing.
    const paramsApiKey = (request.params as Record<string, unknown> | undefined)?.apiKey;
    const queryObj = request.query as Record<string, unknown> | undefined;
    const queryApiKey = queryObj?.api_key ?? queryObj?.apiKey;
    const headerApiKey = request.headers["x-api-key"];
    const authHeader = request.headers.authorization;
    const bearerApiKey =
        authHeader && authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : undefined;
    const rawApiKey = paramsApiKey ?? queryApiKey ?? headerApiKey ?? bearerApiKey;
    const apiKey = typeof rawApiKey === "string" ? rawApiKey.trim() : "";

    let targetOrgId: string;
    if (apiKey.length > 0) {
        const org = await prisma.organization.findUnique({ where: { api_key: apiKey } });
        if (!org) {
            request.log.warn(`[VIGIL INGEST] Webhook rejected: Invalid or unknown api_key.`);
            return reply.status(401).send({
                success: false,
                error: "Invalid API key. Ensure the webhook URL includes a valid organization api_key.",
            });
        }
        targetOrgId = org.id;
    } else {
        const allowDevFallback =
            process.env.NODE_ENV !== "production" && process.env.ENABLE_DEV_LOGIN === "true";

        if (!allowDevFallback) {
            return reply.status(401).send({
                success: false,
                error: "Unauthorized: Missing organization api_key. Add ?api_key=<your_org_api_key> to the Alertmanager webhook URL.",
            });
        }

        const fallbackOrg =
            (await prisma.organization.findFirst({ where: { slug: "vigil-demo" } })) ||
            (await prisma.organization.findFirst({ orderBy: { created_at: "asc" } }));

        if (!fallbackOrg) {
            return reply.status(401).send({
                success: false,
                error: "Unauthorized: Missing organization api_key and no local development organization exists.",
            });
        }

        targetOrgId = fallbackOrg.id;
        request.log.info(
            `[VIGIL INGEST] Webhook received without api_key. Defaulting to local development organization "${fallbackOrg.name}" (${fallbackOrg.id}).`
        );
    }

    const webhookService = new WebhookService(prisma, request.log);
    let processedCount = 0;

    for (const alert of actionableAlerts) {
        const serviceName = alert.labels.service;
        const alertName = alert.labels.alertname;

        try {
            await webhookService.processAlert(alert, targetOrgId);
            processedCount++;
        } catch (err) {
            request.log.error(
                err,
                `Failed to process ${alert.status} alert "${alertName}" for service "${serviceName}"`
            );
            // Continue processing other alerts rather than crashing the batch
        }
    }

    return reply.status(200).send({
        success: true,
        message: `Processed webhook payload batch. Alerts processed: ${processedCount} (firing: ${firingCount}, resolved: ${resolvedCount}).`,
        processed: processedCount,
        ignored: ignoredCount,
    });
};

export const handleGithubWebhook: RouteHandler<{ Body: GitHubPushPayload }> = async (request, reply) => {
    const { commits, head_commit, ref } = request.body;

    // Filter: Only process push/merge events targeted at the designated deploy branch (default: main or master)
    const targetBranch = process.env.DEPLOY_BRANCH || "refs/heads/main";
    const isTargetBranch =
        ref === targetBranch ||
        ref === "refs/heads/main" ||
        ref === "refs/heads/master" ||
        ref === "main" ||
        ref === "master";

    if (!isTargetBranch) {
        request.log.info(
            `Ignoring GitHub webhook: push is to branch "${ref}" but target deploy branch is "${targetBranch}".`
        );
        return reply.status(200).send({
            success: true,
            message: `Ignored push event. Target branch is "${targetBranch}" but push was to "${ref}".`,
            processed: 0,
            ignored: commits.length,
        });
    }

    const targetOrgId = (request as unknown as { targetOrgId?: string | null }).targetOrgId;
    if (!targetOrgId) {
        return reply.status(401).send({
            success: false,
            error: "Unauthorized: Missing or invalid organization context for GitHub webhook.",
        });
    }

    const prisma = request.server.prisma;
    const webhookService = new WebhookService(prisma, request.log);

    let processedCount = 0;
    for (const commit of commits) {
        try {
            await webhookService.processDeployment(commit, head_commit, ref, targetOrgId);
            processedCount++;
        } catch (err) {
            request.log.error(
                err,
                `Failed to process deployment "${commit.id || head_commit?.id || "unknown"}" for service "${commit.author?.name || head_commit?.author?.name || "unknown"}"`
            );
            // Continue processing other commits rather than crashing the batch
        }
    }
    return reply.status(200).send({
        success: true,
        message: `Processed deployment payload batch. Deployments registered: ${processedCount}.`,
        processed: processedCount,
        ignored: commits.length - processedCount,
    });
};
