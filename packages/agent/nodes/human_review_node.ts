import { interrupt } from '@langchain/langgraph';
import { AgentStateSchema } from '../agentStateSchema.js';
import { logger } from '../../shared/logger.js';
import { prisma } from '../prisma.js';
import { createSlackClient } from '../slack/client.js';
import type { KnownBlock } from '@slack/web-api';

const nodeLogger = logger.child({ context: 'human_review_node' });

// ─── human_review_node ────────────────────────────────────────────────────────
//
// Human-in-the-loop gate. Two-phase pattern using LangGraph's interrupt():
//
//   Phase 1 (first invocation — humanDecision is null):
//     1. Build Block Kit DM from the LLM-authored Q1/Q2/Q3/Q4 strings.
//     2. Send notification strictly using per-org Slack credentials from state.orgConfig.
//        Never falls back to global process.env.SLACK_*.
//     3. Mark incident PENDING_REVIEW.
//     4. Call interrupt() — throws GraphInterrupt, checkpoints state, suspends.
//
//   Phase 2 (resume — graph.invoke() called again with humanDecision in state):
//     - dismissed → mark incident DISMISSED + anomalies processed.
//     - approved  → nothing; notify_node handles the channel post.

export async function human_review_node(
    state: typeof AgentStateSchema.State
): Promise<Partial<typeof AgentStateSchema.State>> {
    const { incidentId, humanDecision } = state;

    // ── Phase 2: Resume after human decision (bypassing Phase 1 DM sending) ────
    if (humanDecision !== null) {
        nodeLogger.info(
            { incidentId, humanDecision },
            'human_review_node: Phase 2 — resumed with decision'
        );
        if (humanDecision === 'dismissed') {
            await dismissIncident(incidentId);
        }
        return {};
    }

    // ── Phase 1: First invocation — send notification and suspend ──────────
    nodeLogger.info({ incidentId }, 'human_review_node: Phase 1 — sending review notification');

    const webhookUrl = state.orgConfig?.slackWebhookUrl?.trim() || null;
    const botToken = state.orgConfig?.slackBotToken?.trim() || null;
    const dmTarget =
        state.orgConfig?.slackOncallUserId?.trim() ||
        state.orgConfig?.slackIncidentsChannel?.trim() ||
        null;

    let sent = false;

    if (webhookUrl && webhookUrl.startsWith('https://hooks.slack.com/')) {
        try {
            const res = await fetch(webhookUrl, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    text: `[VIGIL] Incident #${shortId(incidentId)} requires your review in Vigil UI`,
                    blocks: buildDmBlocks(state),
                }),
            });
            if (res.ok) {
                sent = true;
                nodeLogger.info(
                    { incidentId },
                    'human_review_node: Review notification sent to Slack webhook'
                );
            } else {
                nodeLogger.warn(
                    { incidentId, status: res.status },
                    'human_review_node: Slack webhook returned error status'
                );
            }
        } catch (webhookErr) {
            nodeLogger.warn(
                { incidentId, err: webhookErr },
                'human_review_node: Failed to send to Slack webhook'
            );
        }
    }

    if (!sent && botToken && dmTarget) {
        try {
            const slackClient = createSlackClient(botToken);
            const postResult = await slackClient.chat.postMessage({
                channel: dmTarget,
                text: `[VIGIL] Incident #${shortId(incidentId)} requires your review in Vigil UI`,
                blocks: buildDmBlocks(state),
            });
            if (postResult.ok !== false) {
                sent = true;
                nodeLogger.info(
                    { incidentId, dmTarget },
                    'human_review_node: DM sent via per-org bot token'
                );
            }
        } catch (err) {
            nodeLogger.warn({ incidentId, err }, 'human_review_node: Failed to send Slack bot DM');
        }
    }

    if (!sent) {
        nodeLogger.warn(
            { incidentId, orgId: state.orgConfig?.orgId ?? null },
            'human_review_node: no per-org Slack notification delivered (credentials missing or delivery failed)'
        );
    }

    try {
        await prisma.incident.update({
            where: { id: incidentId },
            data: { status: 'PENDING_REVIEW' },
        });
    } catch (err) {
        nodeLogger.error({ incidentId, err }, 'human_review_node: failed to set PENDING_REVIEW');
    }

    // Suspends here — LangGraph checkpoints state and throws GraphInterrupt.
    // When resumed using Command({ resume: decision }), it returns the decision value.
    const decision = interrupt({
        reason: 'awaiting_human_decision',
        incidentId,
    }) as 'approved' | 'dismissed';

    // Fallback Phase 2 (if humanDecision was not updated prior to executing this node)
    nodeLogger.info(
        { incidentId, decision },
        'human_review_node: Phase 2 (fallback) — resumed with decision'
    );
    if (decision === 'dismissed') {
        await dismissIncident(incidentId);
    }

    return { humanDecision: decision };
}

// ─── dismissIncident ──────────────────────────────────────────────────────────

async function dismissIncident(incidentId: string): Promise<void> {
    try {
        await prisma.incident.update({
            where: { id: incidentId },
            data: { status: 'DISMISSED' },
        });
        await prisma.anomaly.updateMany({
            where: { incident_id: incidentId },
            data: { processed: true },
        });
        nodeLogger.info({ incidentId }, 'human_review_node: incident dismissed');
    } catch (err) {
        nodeLogger.error(
            { incidentId, err },
            'human_review_node: failed to write DISMISSED status'
        );
    }
}

// ─── Block Kit DM builder — thin renderer ────────────────────────────────────

function buildDmBlocks(state: typeof AgentStateSchema.State): KnownBlock[] {
    const { incidentId, q1WhatBroke, q2WhatCausedIt, q3DidWeCauseIt, fixSteps, runbookChunks } =
        state;
    const id = shortId(incidentId);

    return [
        {
            type: 'header',
            text: { type: 'plain_text', text: `[VIGIL] Incident #${id}`, emoji: false },
        },
        {
            type: 'context',
            elements: [{ type: 'mrkdwn', text: `\`${incidentId}\` · ${new Date().toUTCString()}` }],
        },
        { type: 'divider' },
        {
            type: 'section',
            text: {
                type: 'mrkdwn',
                text: `*Q1 — What broke?*\n${q1WhatBroke ?? '_Analysis pending…_'}`,
            },
        },
        {
            type: 'section',
            text: {
                type: 'mrkdwn',
                text: `*Q2 — What caused it?*\n${q2WhatCausedIt ?? '_Analysis pending…_'}`,
            },
        },
        {
            type: 'section',
            text: {
                type: 'mrkdwn',
                text: `*Q3 — Did we cause it?*\n${q3DidWeCauseIt ?? '_Analysis pending…_'}`,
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
            type: 'actions',
            elements: [
                {
                    type: 'button',
                    text: { type: 'plain_text', text: 'Approve (Publish to Slack)', emoji: false },
                    style: 'primary',
                    value: 'approved',
                    action_id: `approve:${incidentId}`,
                    confirm: {
                        title: { type: 'plain_text', text: 'Approve this RCA?' },
                        text: {
                            type: 'mrkdwn',
                            text: 'This will post the analysis to Slack and mark the incident approved.',
                        },
                        confirm: { type: 'plain_text', text: 'Yes, approve' },
                        deny: { type: 'plain_text', text: 'Cancel' },
                    },
                },
                {
                    type: 'button',
                    text: { type: 'plain_text', text: 'Dismiss', emoji: false },
                    style: 'danger',
                    value: 'dismissed',
                    action_id: `dismiss:${incidentId}`,
                    confirm: {
                        title: { type: 'plain_text', text: 'Dismiss this incident?' },
                        text: {
                            type: 'mrkdwn',
                            text: 'This will mark the incident dismissed. No public notification will be sent.',
                        },
                        confirm: { type: 'plain_text', text: 'Yes, dismiss' },
                        deny: { type: 'plain_text', text: 'Cancel' },
                    },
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
