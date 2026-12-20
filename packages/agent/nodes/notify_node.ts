import { logger } from '../../shared/logger.js';
import { AgentStateSchema } from '../agentStateSchema.js';
import { createSlackClient } from '../slack/client.js';
import { prisma } from '../prisma.js';
import type { KnownBlock } from '@slack/web-api';

const nodeLogger = logger.child({ context: 'notify_node' });

// ─── notify_node ──────────────────────────────────────────────────────────────
//
// Runs only on the APPROVED path (conditional edge from human_review_node).
// Responsibilities:
//   1. Build the public channel Block Kit message.
//   2. Post strictly using per-org Slack credentials from state.orgConfig.
//      Never falls back to global process.env.SLACK_*.
//   3. Persist APPROVED status + notification_sent (true ONLY when sent) + slack_broadcast_ts.
//   4. Mark all related anomalies as processed.

export async function notify_node(
    state: typeof AgentStateSchema.State
): Promise<Partial<typeof AgentStateSchema.State>> {
    const { incidentId } = state;

    nodeLogger.info({ incidentId }, 'notify_node: posting approved RCA to Slack');

    const webhookUrl = state.orgConfig?.slackWebhookUrl?.trim() || null;
    const botToken = state.orgConfig?.slackBotToken?.trim() || null;
    const channel =
        state.orgConfig?.slackIncidentsChannel?.trim() ||
        state.orgConfig?.slackOncallUserId?.trim() ||
        null;

    let sent = false;
    let broadcastTs: string | undefined;

    // ── 1. Post to Slack (Webhook URL preferred, Bot Token second) ───────────
    if (webhookUrl && webhookUrl.startsWith('https://hooks.slack.com/')) {
        try {
            const res = await fetch(webhookUrl, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    text: `[VIGIL] Incident #${shortId(incidentId)} RCA approved`,
                    blocks: buildChannelBlocks(state),
                }),
            });
            if (res.ok) {
                sent = true;
                broadcastTs = new Date().toISOString();
                nodeLogger.info({ incidentId }, 'notify_node: broadcasted to Slack webhook');
            } else {
                nodeLogger.warn(
                    { incidentId, status: res.status },
                    'notify_node: Slack webhook returned non-200'
                );
            }
        } catch (webhookErr) {
            nodeLogger.warn(
                { incidentId, err: webhookErr },
                'notify_node: failed to post to Slack webhook'
            );
        }
    }

    if (!sent && botToken && channel) {
        try {
            const slackClient = createSlackClient(botToken);
            const result = await slackClient.chat.postMessage({
                channel,
                text: `[VIGIL] Incident #${shortId(incidentId)} RCA approved`,
                blocks: buildChannelBlocks(state),
            });
            if (result.ok !== false) {
                sent = true;
                broadcastTs = result.ts ?? undefined;
                nodeLogger.info(
                    { incidentId, channel, ts: broadcastTs },
                    'notify_node: channel message posted via per-org bot token'
                );
            }
        } catch (err) {
            nodeLogger.warn(
                { incidentId, err },
                'notify_node: failed to post to Slack channel via bot token'
            );
        }
    }

    if (!sent) {
        nodeLogger.warn(
            { incidentId, orgId: state.orgConfig?.orgId ?? null },
            'notify_node: notification not sent (per-org Slack credentials missing or delivery failed)'
        );
    }

    // ── 2. Persist approval + accurate notification_sent + broadcast ts ──────
    try {
        await prisma.incident.update({
            where: { id: incidentId },
            data: {
                status: 'APPROVED',
                notification_sent: sent,
                slack_broadcast_ts: broadcastTs ?? null,
            },
        });
    } catch (err) {
        nodeLogger.error({ incidentId, err }, 'notify_node: failed to persist APPROVED status');
    }

    // ── 3. Mark all anomalies as processed ───────────────────────────────────
    try {
        await prisma.anomaly.updateMany({
            where: { incident_id: incidentId },
            data: { processed: true },
        });
    } catch (err) {
        nodeLogger.error({ incidentId, err }, 'notify_node: failed to mark anomalies processed');
    }

    nodeLogger.info({ incidentId, sent }, 'notify_node: done');
    return {};
}

// ─── Block Kit channel message builder — thin renderer ───────────────────────

function buildChannelBlocks(state: typeof AgentStateSchema.State): KnownBlock[] {
    const { incidentId, q1WhatBroke, q2WhatCausedIt, q3DidWeCauseIt, fixSteps, runbookChunks } =
        state;
    const id = shortId(incidentId);

    return [
        {
            type: 'header',
            text: { type: 'plain_text', text: `[VIGIL] Incident #${id}`, emoji: false },
        },
        { type: 'divider' },
        {
            type: 'section',
            text: {
                type: 'mrkdwn',
                text: `*Q1 — What broke?*\n${q1WhatBroke ?? '_Analysis unavailable_'}`,
            },
        },
        {
            type: 'section',
            text: {
                type: 'mrkdwn',
                text: `*Q2 — What caused it?*\n${q2WhatCausedIt ?? '_Analysis unavailable_'}`,
            },
        },
        {
            type: 'section',
            text: {
                type: 'mrkdwn',
                text: `*Q3 — Did we cause it?*\n${q3DidWeCauseIt ?? '_Analysis unavailable_'}`,
            },
        },
        {
            type: 'section',
            text: {
                type: 'mrkdwn',
                text: `*Q4 — What do I do?*\n${formatFixSteps(fixSteps)}${runbookHint(runbookChunks)}`,
            },
        },
        { type: 'divider' },
        {
            type: 'context',
            elements: [
                {
                    type: 'mrkdwn',
                    text: `[APPROVED] *Approved* · ${new Date().toUTCString()} · \`${incidentId}\``,
                },
            ],
        },
    ];
}

// ─── Minimal helpers (structural only, not content) ───────────────────────────

function shortId(id: string): string {
    return id.slice(0, 8).toUpperCase();
}

function formatFixSteps(steps: string[]): string {
    if (steps.length === 0) return '_No fix steps available._\n';
    return steps.map((s, i) => `${i + 1}. ${s}`).join('\n') + '\n';
}

function runbookHint(
    chunks: { content: string | null; metadata: Record<string, unknown> | null }[]
): string {
    if (chunks.length === 0) return '';
    const top = chunks[0];
    const title = (top.metadata?.title as string) ?? 'Runbook';
    const vecSim =
        top.metadata?.vectorSimilarity != null ? Number(top.metadata.vectorSimilarity) : null;
    if (vecSim !== null && Number.isFinite(vecSim)) {
        return `Runbook: _${title} (${Math.round(vecSim * 100)}% match)_`;
    }
    const rrf =
        top.metadata?.rrfScore != null
            ? Number(top.metadata.rrfScore)
            : top.metadata?.score != null
              ? Number(top.metadata.score)
              : null;
    const match = rrf !== null && Number.isFinite(rrf) ? ` (score: ${rrf.toFixed(3)})` : '';
    return `Runbook: _${title}${match}_`;
}
