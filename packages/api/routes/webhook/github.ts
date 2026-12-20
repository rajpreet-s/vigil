import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { Readable } from "node:stream";
import crypto from "node:crypto";
import { handleGithubWebhook } from "./handler.js";
import { githubWebhookSchema } from "./schemas.js";
import type { GitHubPushPayload } from "../../types/webhook.js";
import { decryptSecret } from "../../lib/crypto.js";

function extractApiKey(request: FastifyRequest): string | null {
    const urlObj = new URL(request.url, "http://localhost");
    const query = request.query as Record<string, unknown> | undefined;
    const queryApiKey =
        (typeof query?.api_key === "string" ? query.api_key : null) ||
        (typeof query?.apiKey === "string" ? query.apiKey : null) ||
        urlObj.searchParams.get("api_key") ||
        urlObj.searchParams.get("apiKey");

    if (queryApiKey && queryApiKey.trim().length > 0) {
        return queryApiKey.trim();
    }

    const headerKey = request.headers["x-api-key"];
    if (typeof headerKey === "string" && headerKey.trim().length > 0) {
        return headerKey.trim();
    }

    const authHeader = request.headers.authorization;
    if (typeof authHeader === "string" && authHeader.startsWith("Bearer ")) {
        const token = authHeader.slice(7).trim();
        if (token.length > 0) {
            return token;
        }
    }

    return null;
}

/**
 * Fastify route registration plugin for GitHub deployment webhooks.
 * Due to the @fastify/autoload directory structure configuration, this route
 * is mounted under: POST /api/webhook/github
 */
export default async function githubWebhookRoutes(fastify: FastifyInstance) {
    fastify.post<{ Body: GitHubPushPayload }>(
        "/github",
        {
            schema: githubWebhookSchema,
            preParsing: async (request: FastifyRequest, reply: FastifyReply, payload: Readable) => {
                // Strictly resolve org via api_key (query/header/Bearer). Never trust ?org_id=.
                const apiKey = extractApiKey(request);
                if (!apiKey) {
                    request.log.warn("Missing api_key on GitHub webhook request.");
                    await reply.status(401).send({
                        success: false,
                        message: "Unauthorized: Missing organization api_key.",
                    });
                    return;
                }

                const targetOrg = await fastify.prisma.organization.findUnique({
                    where: { api_key: apiKey },
                });

                if (!targetOrg) {
                    request.log.warn("Invalid api_key on GitHub webhook request.");
                    await reply.status(401).send({
                        success: false,
                        message: "Unauthorized: Invalid organization api_key.",
                    });
                    return;
                }

                if (!targetOrg.github_webhook_secret) {
                    request.log.warn(
                        { orgId: targetOrg.id },
                        "Organization does not have a GitHub webhook secret configured."
                    );
                    await reply.status(401).send({
                        success: false,
                        message: "Unauthorized: GitHub webhook secret is not configured for this organization.",
                    });
                    return;
                }

                let decryptedSecret: string;
                try {
                    decryptedSecret = decryptSecret(targetOrg.github_webhook_secret);
                } catch (err) {
                    request.log.error(
                        { orgId: targetOrg.id, err },
                        "Failed to decrypt organization GitHub webhook secret."
                    );
                    await reply.status(401).send({
                        success: false,
                        message: "Unauthorized: Organization GitHub webhook secret is invalid.",
                    });
                    return;
                }

                if (!decryptedSecret || decryptedSecret.trim().length === 0) {
                    await reply.status(401).send({
                        success: false,
                        message: "Unauthorized: GitHub webhook secret is empty.",
                    });
                    return;
                }

                const signatureHeader = request.headers["x-hub-signature-256"];
                const signature = typeof signatureHeader === "string" ? signatureHeader : null;
                if (!signature) {
                    request.log.warn(
                        { orgId: targetOrg.id },
                        "Missing x-hub-signature-256 header on GitHub webhook request."
                    );
                    await reply.status(401).send({
                        success: false,
                        message: "Missing x-hub-signature-256 signature header.",
                    });
                    return;
                }

                // Consume payload stream safely to compute exact HMAC-SHA256 over raw bytes
                const chunks: Buffer[] = [];
                for await (const chunk of payload) {
                    chunks.push(chunk as Buffer);
                }
                const rawBuffer = Buffer.concat(chunks);

                const hmac = crypto.createHmac("sha256", decryptedSecret);
                const digest = "sha256=" + hmac.update(rawBuffer).digest("hex");

                let isValid = false;
                try {
                    const sigBuf = Buffer.from(signature, "utf8");
                    const digestBuf = Buffer.from(digest, "utf8");
                    if (sigBuf.length === digestBuf.length) {
                        isValid = crypto.timingSafeEqual(sigBuf, digestBuf);
                    }
                } catch {
                    isValid = false;
                }

                if (!isValid) {
                    request.log.warn({ orgId: targetOrg.id }, "Invalid GitHub HMAC signature.");
                    await reply.status(403).send({
                        success: false,
                        message: "Forbidden: Invalid GitHub webhook signature.",
                    });
                    return;
                }

                (request as unknown as { targetOrgId: string }).targetOrgId = targetOrg.id;

                // Create a new readable stream so fastify's downstream JSON parser can parse the body
                const newStream = new Readable();
                newStream.push(rawBuffer);
                newStream.push(null);
                return newStream;
            },
            preValidation: async (request: FastifyRequest, reply: FastifyReply) => {
                // Short-circuit the standard GitHub 'ping' event to prevent schema validation failures
                if (request.headers["x-github-event"] === "ping") {
                    request.log.info("Received GitHub ping event. Responding with 200 OK.");
                    return reply.status(200).send({ success: true, message: "pong" });
                }
            },
        },
        handleGithubWebhook
    );
}
