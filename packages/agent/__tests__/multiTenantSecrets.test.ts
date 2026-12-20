import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import type http from 'node:http';
import { HumanMessage } from '@langchain/core/messages';
import { encryptSecret } from '../../shared/crypto.js';

// Hoisted mocks for LangChain Google GenAI, LangGraph interrupt, Slack WebClient, Prisma, and graph
const mocks = vi.hoisted(() => {
    const llmConstructorCalls: Array<{ apiKey?: string; model?: string }> = [];
    const llmInvoke = vi.fn();
    const slackPostMessage = vi.fn();
    const slackClientTokens: string[] = [];

    const prismaMock = {
        incident: {
            findUnique: vi.fn(),
            update: vi.fn(),
        },
        anomaly: {
            updateMany: vi.fn(),
        },
        deployEvent: {
            findMany: vi.fn(),
        },
    };

    const graphInvoke = vi.fn().mockResolvedValue({});
    const interruptMock = vi.fn(() => {
        const err = new Error('GraphInterrupt');
        err.name = 'GraphInterrupt';
        throw err;
    });

    return {
        llmConstructorCalls,
        llmInvoke,
        slackPostMessage,
        slackClientTokens,
        prismaMock,
        graphInvoke,
        interruptMock,
    };
});

vi.mock('@langchain/google-genai', () => {
    class MockChatGoogleGenerativeAI {
        constructor(opts: { apiKey?: string; model?: string }) {
            mocks.llmConstructorCalls.push(opts);
        }
        bindTools() {
            return this;
        }
        invoke = mocks.llmInvoke;
    }
    return { ChatGoogleGenerativeAI: MockChatGoogleGenerativeAI };
});

vi.mock('@slack/web-api', () => {
    class MockWebClient {
        constructor(token?: string) {
            if (token) mocks.slackClientTokens.push(token);
        }
        chat = {
            postMessage: mocks.slackPostMessage,
        };
    }
    return { WebClient: MockWebClient };
});

vi.mock('../prisma.js', () => ({
    prisma: mocks.prismaMock,
}));

vi.mock('../graph.js', () => ({
    initAgent: vi.fn(),
    runIncidentAnalysis: vi.fn(),
    graph: {
        invoke: mocks.graphInvoke,
    },
}));

vi.mock('@langchain/langgraph', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@langchain/langgraph')>();
    return {
        ...actual,
        interrupt: mocks.interruptMock,
    };
});

import { invokeLlmWithRetryAndFallback } from '../llm.js';
import { instantQuery, rangeQuery } from '../tools/prometheusClient.js';
import {
    makeQueryPrometheusRangeTool,
    makeQueryRelatedMetricsTool,
    makeGetMetricBaselineTool,
    makeGetRecentDeploymentsTool,
} from '../tools/investigationTools.js';
import { createSlackClient, verifySlackSignature } from '../slack/client.js';
import { human_review_node } from '../nodes/human_review_node.js';
import { notify_node } from '../nodes/notify_node.js';
import { handleSlackInteraction } from '../server.js';
import type { AgentStateSchema } from '../agentStateSchema.js';

const TEST_ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

function createMockHttpPair(rawBody: string, headers: Record<string, string>) {
    const req = new EventEmitter() as unknown as http.IncomingMessage;
    req.headers = headers;

    let statusCode = 0;
    let responseBody = '';
    const res = {
        writeHead: vi.fn((code: number) => {
            statusCode = code;
        }),
        end: vi.fn((chunk?: string) => {
            if (chunk) responseBody += chunk;
        }),
    } as unknown as http.ServerResponse;

    const triggerBody = () => {
        process.nextTick(() => {
            req.emit('data', Buffer.from(rawBody, 'utf8'));
            req.emit('end');
        });
    };

    return {
        req,
        res,
        triggerBody,
        getStatus: () => statusCode,
        getBody: () => responseBody,
    };
}

describe('Multi-tenant per-org secrets & fail-closed security (R3)', () => {
    const originalEnv = { ...process.env };
    const originalFetch = globalThis.fetch;

    beforeEach(() => {
        vi.clearAllMocks();
        mocks.llmConstructorCalls.length = 0;
        mocks.slackClientTokens.length = 0;
        process.env.VIGIL_ENCRYPTION_KEY = TEST_ENCRYPTION_KEY;
    });

    afterEach(() => {
        process.env = { ...originalEnv };
        globalThis.fetch = originalFetch;
    });

    describe('Gemini LLM (llm.ts)', () => {
        it('fails closed when per-org apiKey is missing even if process.env.GEMINI_API_KEY is set', async () => {
            process.env.GEMINI_API_KEY = 'global-env-gemini-key-should-be-ignored';

            await expect(
                invokeLlmWithRetryAndFallback([new HumanMessage('hello')], {})
            ).rejects.toThrow(/Missing per-org Gemini API key/);

            await expect(
                invokeLlmWithRetryAndFallback([new HumanMessage('hello')], { apiKey: '   ' })
            ).rejects.toThrow(/Missing per-org Gemini API key/);

            expect(mocks.llmConstructorCalls).toHaveLength(0);
        });

        it('uses the per-org apiKey exclusively when provided', async () => {
            process.env.GEMINI_API_KEY = 'global-env-gemini-key';
            mocks.llmInvoke.mockResolvedValueOnce({ content: 'ok' });

            await invokeLlmWithRetryAndFallback([new HumanMessage('hello')], {
                apiKey: 'org-specific-gemini-key',
                model: 'gemini-3.8-flash',
            });

            expect(mocks.llmConstructorCalls).toHaveLength(1);
            expect(mocks.llmConstructorCalls[0]?.apiKey).toBe('org-specific-gemini-key');
        });
    });

    describe('Prometheus client & investigation tools', () => {
        it('fails closed on instantQuery/rangeQuery when baseUrl is missing even if PROMETHEUS_QUERY_URL is set', async () => {
            process.env.PROMETHEUS_QUERY_URL = 'http://global-prom:9090/api/v1/query';
            const fetchSpy = vi.fn();
            globalThis.fetch = fetchSpy as unknown as typeof fetch;

            await expect(instantQuery('', 'up')).rejects.toThrow(/Prometheus URL is not configured/);
            await expect(
                rangeQuery('', 'up', new Date(Date.now() - 60_000), new Date())
            ).rejects.toThrow(/Prometheus URL is not configured/);
            expect(fetchSpy).not.toHaveBeenCalled();
        });

        it('investigation tools fail closed without calling localhost:9090 or global env when org prometheusUrl is missing', async () => {
            process.env.PROMETHEUS_QUERY_URL = 'http://global-prom:9090/api/v1/query';
            const fetchSpy = vi.fn();
            globalThis.fetch = fetchSpy as unknown as typeof fetch;

            const rangeTool = makeQueryPrometheusRangeTool(null);
            const relatedTool = makeQueryRelatedMetricsTool(undefined);
            const baselineTool = makeGetMetricBaselineTool('   ');

            const [r1, r2, r3] = await Promise.all([
                rangeTool.invoke({ metric: 'cpu_usage_percent', service: 'api', windowMinutes: 30, stepSeconds: 60 }),
                relatedTool.invoke({ service: 'api', timestamp: '2025-01-01T00:00:00Z' }),
                baselineTool.invoke({ metric: 'cpu_usage_percent', service: 'api' }),
            ]);

            expect(r1).toBe('Prometheus URL is not configured for this organization.');
            expect(r2).toBe('Prometheus URL is not configured for this organization.');
            expect(r3).toBe('Prometheus URL is not configured for this organization.');
            expect(fetchSpy).not.toHaveBeenCalled();
        });

        it('routes Prometheus tool queries strictly to the per-org prometheusUrl', async () => {
            process.env.PROMETHEUS_QUERY_URL = 'http://global-prom:9090/api/v1/query';
            const fetchSpy = vi.fn().mockResolvedValue({
                ok: true,
                json: async () => ({
                    status: 'success',
                    data: {
                        resultType: 'matrix',
                        result: [
                            {
                                metric: { service: 'api-gateway' },
                                values: [[1700000000, '42.5']],
                            },
                        ],
                    },
                }),
            });
            globalThis.fetch = fetchSpy as unknown as typeof fetch;

            const anchor = new Date('2025-01-01T12:00:00Z');
            const rangeTool = makeQueryPrometheusRangeTool(
                'https://prom-org-a.internal/api/v1/query',
                anchor
            );
            const result = await rangeTool.invoke({
                metric: 'error_rate',
                service: 'api-gateway',
                windowMinutes: 15,
                stepSeconds: 60,
            });

            expect(fetchSpy).toHaveBeenCalledTimes(1);
            const calledUrl = String(fetchSpy.mock.calls[0]?.[0]);
            expect(calledUrl).toMatch(/^https:\/\/prom-org-a\.internal\/api\/v1\/query_range\?/);
            expect(calledUrl).not.toContain('global-prom');
            expect(result).toContain('42.5000');
        });

        it('scopes get_recent_deployments by orgId and anchorTime', async () => {
            mocks.prismaMock.deployEvent.findMany.mockResolvedValueOnce([]);
            const anchor = new Date('2025-02-10T08:30:00Z');
            const tool = makeGetRecentDeploymentsTool('org-tenant-1', anchor);

            await tool.invoke({ service: 'payment-service', windowMinutes: 60 });

            expect(mocks.prismaMock.deployEvent.findMany).toHaveBeenCalledWith({
                where: {
                    org_id: 'org-tenant-1',
                    service_name: 'payment-service',
                    deployed_at: {
                        gte: new Date('2025-02-10T07:30:00Z'),
                        lte: anchor,
                    },
                },
                orderBy: { deployed_at: 'desc' },
            });

            const missingOrgTool = makeGetRecentDeploymentsTool(null, anchor);
            const msg = await missingOrgTool.invoke({ service: 'payment-service', windowMinutes: 60 });
            expect(msg).toContain('Organization context is missing');
        });
    });

    describe('Slack client, human_review_node, notify_node, and /slack/interactions', () => {
        it('createSlackClient and verifySlackSignature fail closed when org credentials are missing even if global env is set', () => {
            process.env.SLACK_BOT_TOKEN = 'xoxb-global-token';
            process.env.SLACK_SIGNING_SECRET = 'global-signing-secret';

            expect(() => createSlackClient(null)).toThrow(/Slack bot token is not configured/);
            expect(() => createSlackClient('')).toThrow(/Slack bot token is not configured/);

            const ts = String(Math.floor(Date.now() / 1000));
            expect(() => verifySlackSignature('payload=123', ts, 'v0=abc', null)).toThrow(
                /Slack signing secret is not configured/
            );

            const orgSecret = 'org-a-signing-secret';
            const body = 'payload=%7B%7D';
            const sig = `v0=${crypto
                .createHmac('sha256', orgSecret)
                .update(`v0:${ts}:${body}`)
                .digest('hex')}`;

            expect(verifySlackSignature(body, ts, sig, orgSecret)).toBe(true);
            expect(verifySlackSignature(body, ts, sig, 'org-b-signing-secret')).toBe(false);
        });

        it('human_review_node never falls back to global SLACK_* env vars and uses per-org credentials when configured', async () => {
            process.env.SLACK_WEBHOOK_URL = 'https://hooks.slack.com/services/GLOBAL/GLOBAL/GLOBAL';
            process.env.SLACK_BOT_TOKEN = 'xoxb-global-token';
            process.env.SLACK_ONCALL_USER_ID = 'UGLOBAL';

            const fetchSpy = vi.fn().mockResolvedValue({ ok: true });
            globalThis.fetch = fetchSpy as unknown as typeof fetch;
            mocks.prismaMock.incident.update.mockResolvedValue({});

            const baseState = {
                incidentId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
                humanDecision: null,
                q1WhatBroke: 'q1',
                q2WhatCausedIt: 'q2',
                q3DidWeCauseIt: 'q3',
                fixSteps: ['step 1'],
                runbookChunks: [],
                orgConfig: {
                    orgId: 'org-1',
                    slackWebhookUrl: null,
                    slackBotToken: null,
                    slackOncallUserId: null,
                    slackIncidentsChannel: null,
                },
            } as unknown as typeof AgentStateSchema.State;

            await expect(human_review_node(baseState)).rejects.toThrow('GraphInterrupt');
            expect(fetchSpy).not.toHaveBeenCalled();
            expect(mocks.slackPostMessage).not.toHaveBeenCalled();

            // Now configure per-org bot token + oncall user ID
            mocks.slackPostMessage.mockResolvedValueOnce({ ok: true, ts: '123.456' });
            const botState = {
                ...baseState,
                orgConfig: {
                    orgId: 'org-1',
                    slackWebhookUrl: null,
                    slackBotToken: 'xoxb-org-1-token',
                    slackOncallUserId: 'UORG1',
                },
            } as unknown as typeof AgentStateSchema.State;

            await expect(human_review_node(botState)).rejects.toThrow('GraphInterrupt');
            expect(mocks.slackClientTokens).toEqual(['xoxb-org-1-token']);
            expect(mocks.slackPostMessage).toHaveBeenCalledWith(
                expect.objectContaining({ channel: 'UORG1' })
            );
        });

        it('notify_node sets notification_sent accurately (false when unsent/unconfigured, true only when sent)', async () => {
            process.env.SLACK_WEBHOOK_URL = 'https://hooks.slack.com/services/GLOBAL/GLOBAL/GLOBAL';
            process.env.SLACK_BOT_TOKEN = 'xoxb-global-token';
            process.env.SLACK_INCIDENTS_CHANNEL = 'CGLOBAL';

            const fetchSpy = vi.fn();
            globalThis.fetch = fetchSpy as unknown as typeof fetch;
            mocks.prismaMock.incident.update.mockResolvedValue({});
            mocks.prismaMock.anomaly.updateMany.mockResolvedValue({});

            const noCredsState = {
                incidentId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
                q1WhatBroke: 'q1',
                q2WhatCausedIt: 'q2',
                q3DidWeCauseIt: 'q3',
                fixSteps: ['step 1'],
                runbookChunks: [],
                orgConfig: {
                    orgId: 'org-1',
                    slackWebhookUrl: null,
                    slackBotToken: null,
                    slackIncidentsChannel: null,
                },
            } as unknown as typeof AgentStateSchema.State;

            await notify_node(noCredsState);

            expect(fetchSpy).not.toHaveBeenCalled();
            expect(mocks.slackPostMessage).not.toHaveBeenCalled();
            expect(mocks.prismaMock.incident.update).toHaveBeenCalledWith({
                where: { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' },
                data: {
                    status: 'APPROVED',
                    notification_sent: false,
                    slack_broadcast_ts: null,
                },
            });

            // Now with per-org webhook returning 200
            vi.clearAllMocks();
            fetchSpy.mockResolvedValueOnce({ ok: true });
            const orgWebhookState = {
                ...noCredsState,
                orgConfig: {
                    orgId: 'org-1',
                    slackWebhookUrl: 'https://hooks.slack.com/services/ORG1/CHAN1/SECRET',
                },
            } as unknown as typeof AgentStateSchema.State;

            await notify_node(orgWebhookState);

            expect(fetchSpy).toHaveBeenCalledWith(
                'https://hooks.slack.com/services/ORG1/CHAN1/SECRET',
                expect.objectContaining({ method: 'POST' })
            );
            expect(mocks.prismaMock.incident.update).toHaveBeenCalledWith({
                where: { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' },
                data: expect.objectContaining({
                    status: 'APPROVED',
                    notification_sent: true,
                }),
            });
        });

        it('/slack/interactions validates UUID, verifies per-org encrypted signing secret, and rejects global/invalid signatures with 403', async () => {
            process.env.SLACK_SIGNING_SECRET = 'global-signing-secret';
            const ts = String(Math.floor(Date.now() / 1000));

            // 1. Non-UUID incidentId -> 403 without hitting Prisma
            const badUuidBody = new URLSearchParams({
                payload: JSON.stringify({
                    actions: [{ action_id: 'approve:not-a-uuid', value: 'approved' }],
                }),
            }).toString();
            const badUuidPair = createMockHttpPair(badUuidBody, {
                'x-slack-request-timestamp': ts,
                'x-slack-signature': 'v0=deadbeef',
            });
            badUuidPair.triggerBody();
            await handleSlackInteraction(badUuidPair.req, badUuidPair.res);
            expect(badUuidPair.getStatus()).toBe(403);
            expect(mocks.prismaMock.incident.findUnique).not.toHaveBeenCalled();

            // 2. Valid UUID, org has encrypted signing secret
            const incidentId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
            const orgSecret = 'org-a-slack-signing-secret';
            const encryptedSecret = encryptSecret(orgSecret);

            mocks.prismaMock.incident.findUnique.mockResolvedValue({
                id: incidentId,
                org: {
                    id: 'org-a',
                    slack_signing_secret: encryptedSecret,
                },
            });

            const validBody = new URLSearchParams({
                payload: JSON.stringify({
                    actions: [{ action_id: `approve:${incidentId}`, value: 'approved' }],
                }),
            }).toString();

            // Signed with global env secret -> 403
            const globalSig = `v0=${crypto
                .createHmac('sha256', 'global-signing-secret')
                .update(`v0:${ts}:${validBody}`)
                .digest('hex')}`;
            const globalPair = createMockHttpPair(validBody, {
                'x-slack-request-timestamp': ts,
                'x-slack-signature': globalSig,
            });
            globalPair.triggerBody();
            await handleSlackInteraction(globalPair.req, globalPair.res);
            expect(globalPair.getStatus()).toBe(403);
            expect(mocks.graphInvoke).not.toHaveBeenCalled();

            // Signed with org's secret -> 200 & resumes graph
            const orgSig = `v0=${crypto
                .createHmac('sha256', orgSecret)
                .update(`v0:${ts}:${validBody}`)
                .digest('hex')}`;
            const validPair = createMockHttpPair(validBody, {
                'x-slack-request-timestamp': ts,
                'x-slack-signature': orgSig,
            });
            validPair.triggerBody();
            await handleSlackInteraction(validPair.req, validPair.res);
            expect(validPair.getStatus()).toBe(200);
            expect(mocks.graphInvoke).toHaveBeenCalledTimes(1);
        });
    });
});
