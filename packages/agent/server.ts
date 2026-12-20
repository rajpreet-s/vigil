import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { logger } from "../shared/index.js";
import { decryptSecret } from "../shared/crypto.js";
import { initAgent, runIncidentAnalysis, graph } from "./graph.js";
import { prisma } from "./prisma.js";
import { verifySlackSignature } from "./slack/client.js";
import { Command } from "@langchain/langgraph";

// ─── Environment ──────────────────────────────────────────────────────────────

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(__dirname, ".env") });
dotenv.config({ path: path.resolve(__dirname, "../../.env") });

const PORT = process.env.AGENT_PORT ? parseInt(process.env.AGENT_PORT, 10) : 3001;
const HOST = process.env.HOST ?? "0.0.0.0";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const serverLogger = logger.child({ context: "agent-server" });

// ─── HTTP server ──────────────────────────────────────────────────────────────
// Intentionally minimal — no framework dependency needed for these routes.
// Contract:
//   GET  /health                  →  200 OK
//   POST /analyze/:incidentId     →  202 Accepted  (graph runs async)
//   POST /slack/interactions      →  200 OK (ACK) + async graph resume

export const server = http.createServer((req, res) => {
    const url = req.url ?? "";
    const method = req.method ?? "";

    // Log all incoming requests to help debug webhooks and routing issues
    if (url !== "/health") {
        serverLogger.info({ method, url, headers: req.headers }, `Incoming HTTP request: ${method} ${url}`);
    }

    // ── Health check ──────────────────────────────────────────────────────────
    if (method === "GET" && url === "/health") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "ok" }));
        return;
    }

    // ── POST /analyze/:incidentId ─────────────────────────────────────────────
    const analyzeMatch = url.match(/^\/analyze\/([^/]+)$/);
    if (method === "POST" && analyzeMatch) {
        const incidentId = analyzeMatch[1];

        // Return 202 immediately — the graph runs entirely in the background.
        // The API does not need to wait for analysis to complete.
        res.writeHead(202, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "accepted", incidentId }));

        // Fire and forget — errors are logged internally by the graph.
        runIncidentAnalysis(incidentId).catch((err) => {
            serverLogger.error(
                { incidentId, err: err instanceof Error ? err.message : String(err) },
                "Graph run failed"
            );
        });

        return;
    }

    // ── POST /slack/interactions ──────────────────────────────────────────────
    if (method === "POST" && url === "/slack/interactions") {
        void handleSlackInteraction(req, res);
        return;
    }

    // ── 404 ───────────────────────────────────────────────────────────────────
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Not found" }));
});

// ─── handleSlackInteraction ───────────────────────────────────────────────────
//
// Handles POST /slack/interactions — the webhook Slack fires when an engineer
// clicks an Approve or Dismiss button in the on-call DM sent by human_review_node.
//
// Flow:
//   1. Buffer raw body       — HMAC must be computed on the exact raw bytes BEFORE
//                              any URL-decoding or JSON parsing.
//   2. Check headers         — require X-Slack-Request-Timestamp & X-Slack-Signature.
//   3. Parse payload & UUID  — extract incidentId + decision, validate strict UUID
//                              before querying Postgres (403 on malformed/non-UUID).
//   4. Fetch org secret      — load incident + org, decrypt org.slack_signing_secret
//                              via packages/shared/crypto.ts (403 if missing/invalid).
//   5. Verify signature      — HMAC-SHA256 comparison via verifySlackSignature()
//                              against the organization's decrypted signing secret.
//   6. ACK Slack             — 200 empty response MUST be sent within 3 seconds.
//   7. Resume graph          — fire-and-forget graph.invoke() injects humanDecision.

export async function handleSlackInteraction(
    req: http.IncomingMessage,
    res: http.ServerResponse
): Promise<void> {
    // ── 1. Buffer raw body ────────────────────────────────────────────────────
    const rawBody = await new Promise<string>((resolve, reject) => {
        const chunks: Buffer[] = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
        req.on("error", reject);
    });

    // ── 2. Check Slack signature headers ──────────────────────────────────────
    const timestamp = req.headers["x-slack-request-timestamp"];
    const signature = req.headers["x-slack-signature"];

    if (typeof timestamp !== "string" || typeof signature !== "string") {
        serverLogger.warn(
            { timestamp, signature },
            "/slack/interactions: missing Slack signature headers"
        );
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Missing Slack signature headers" }));
        return;
    }

    // ── 3. Parse payload and validate incidentId UUID ─────────────────────────
    let payload: Record<string, unknown>;
    try {
        const urlParams = new URLSearchParams(rawBody);
        const payloadStr = urlParams.get("payload");
        if (!payloadStr) {
            throw new Error("Missing payload parameter in request body");
        }
        payload = JSON.parse(payloadStr) as Record<string, unknown>;
    } catch (err) {
        serverLogger.warn({ err }, "/slack/interactions: failed to parse Slack payload");
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Invalid Slack interaction payload" }));
        return;
    }

    const actions = payload.actions as Array<Record<string, string>> | undefined;
    const action = actions?.[0];
    if (!action) {
        serverLogger.warn("/slack/interactions: no actions in payload");
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Invalid Slack interaction action" }));
        return;
    }

    const actionId: string = action.action_id ?? "";
    const actionValue: string = action.value ?? "";

    if (actionValue !== "approved" && actionValue !== "dismissed") {
        serverLogger.warn({ actionId, actionValue }, "/slack/interactions: unexpected action value");
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Invalid Slack action value" }));
        return;
    }

    const incidentIdMatch = actionId.match(/^(?:approve|dismiss):(.+)$/);
    const incidentId = incidentIdMatch?.[1] ?? "";
    if (!UUID_REGEX.test(incidentId)) {
        serverLogger.warn({ actionId }, "/slack/interactions: invalid incidentId UUID format");
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Invalid incident identifier" }));
        return;
    }

    // ── 4. Look up incident + organization signing secret ─────────────────────
    let decryptedSigningSecret: string;
    try {
        const incident = await prisma.incident.findUnique({
            where: { id: incidentId },
            include: { org: true },
        });

        if (!incident?.org?.slack_signing_secret) {
            serverLogger.warn(
                { incidentId, hasIncident: !!incident, hasOrg: !!incident?.org },
                "/slack/interactions: missing incident, org, or org Slack signing secret"
            );
            res.writeHead(403, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Forbidden: Slack signing secret is not configured for organization" }));
            return;
        }

        decryptedSigningSecret = decryptSecret(incident.org.slack_signing_secret);
    } catch (err) {
        serverLogger.warn(
            { incidentId, err: err instanceof Error ? err.message : String(err) },
            "/slack/interactions: failed to resolve/decrypt org signing secret"
        );
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Forbidden: Unable to verify organization Slack signature" }));
        return;
    }

    // ── 5. Verify Slack signature per org ─────────────────────────────────────
    let isValid: boolean;
    try {
        isValid = verifySlackSignature(rawBody, timestamp, signature, decryptedSigningSecret);
    } catch {
        isValid = false;
    }

    if (!isValid) {
        serverLogger.warn(
            { incidentId, timestamp },
            "/slack/interactions: invalid or replayed signature — rejected"
        );
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Invalid signature" }));
        return;
    }

    // ── 6. ACK Slack immediately ──────────────────────────────────────────────
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({}));

    const humanDecision = actionValue as "approved" | "dismissed";
    serverLogger.info({ incidentId, humanDecision }, "/slack/interactions: resuming graph with decision");

    // ── 6.5 Update Slack message to hide actions ──────────────────────────────
    const responseUrl = payload.response_url as string | undefined;
    const originalMessage = payload.message as Record<string, any> | undefined;
    const slackUser = payload.user as { id?: string; name?: string } | undefined;

    if (responseUrl && originalMessage?.blocks) {
        const userId = slackUser?.id;
        const userMention = userId ? ` by <@${userId}>` : "";
        const statusText = humanDecision === "approved"
            ? `✅ *Approved*${userMention}`
            : `✗ *Dismissed*${userMention}`;

        const updatedBlocks = originalMessage.blocks
            .filter((block: any) => block.type !== "actions")
            .concat({
                type: "context",
                elements: [
                    {
                        type: "mrkdwn",
                        text: statusText,
                    },
                ],
            });

        fetch(responseUrl, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                text: originalMessage.text,
                blocks: updatedBlocks,
                replace_original: true,
            }),
        }).catch((err) => {
            serverLogger.error(
                { err: err instanceof Error ? err.message : String(err), incidentId },
                "/slack/interactions: failed to update original message to hide buttons"
            );
        });
    }

    // ── 7. Resume graph — fire and forget ────────────────────────────────────
    graph
        .invoke(
            new Command({
                resume: humanDecision,
                update: { humanDecision }
            }),
            { configurable: { thread_id: incidentId } }
        )
        .then(() => {
            serverLogger.info({ incidentId, humanDecision }, "Graph resumed and completed successfully");
        })
        .catch((err) => {
            serverLogger.error(
                { incidentId, humanDecision, err: err instanceof Error ? err.message : String(err) },
                "Graph resume failed after Slack interaction"
            );
        });
}

// ─── Boot sequence ────────────────────────────────────────────────────────────

async function start() {
    await initAgent();

    await new Promise<void>((resolve, reject) => {
        server.listen(PORT, HOST, resolve);
        server.once("error", reject);
    });

    serverLogger.info({ port: PORT, host: HOST }, "Agent HTTP server listening");
}

// ─── Graceful shutdown ────────────────────────────────────────────────────────

async function shutdown(signal: string) {
    serverLogger.warn(`Received ${signal}. Shutting down agent server...`);

    const forceExit = setTimeout(() => {
        serverLogger.error("Graceful shutdown timed out. Forcing exit.");
        process.exit(1);
    }, 10_000);

    server.close(() => {
        clearTimeout(forceExit);
        serverLogger.info("Agent server shut down cleanly.");
        process.exit(0);
    });
}

if (!process.env.VITEST) {
    process.on("SIGINT", () => shutdown("SIGINT"));
    process.on("SIGTERM", () => shutdown("SIGTERM"));

    start().catch((err) => {
        serverLogger.error(err instanceof Error ? err : new Error(String(err)));
        process.exit(1);
    });
}
