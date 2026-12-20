import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { encryptSecret } from '../../shared/crypto.js';
import { AgentError } from '../errors.js';
import type { AgentStateSchema } from '../agentStateSchema.js';

const {
    mockIncidentFindUnique,
    mockQueryRaw,
    mockTopologyFindMany,
    mockDeployEventFindMany,
} = vi.hoisted(() => ({
    mockIncidentFindUnique: vi.fn(),
    mockQueryRaw: vi.fn(),
    mockTopologyFindMany: vi.fn(),
    mockDeployEventFindMany: vi.fn(),
}));

vi.mock('../prisma.js', () => ({
    prisma: {
        incident: {
            findUnique: mockIncidentFindUnique,
        },
        $queryRaw: mockQueryRaw,
        topology: {
            findMany: mockTopologyFindMany,
        },
        deployEvent: {
            findMany: mockDeployEventFindMany,
        },
    },
}));

import { load_node } from './load_node.js';

const TEST_ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

function makeBaseState(incidentId: string): typeof AgentStateSchema.State {
    return {
        messages: [],
        incidentId,
        incidentStartedAt: null,
        status: 'running',
        failureReason: null,
        rawAnomalies: [],
        topology: null,
        causalTimeline: [],
        rootCauseCandidate: null,
        confidence: null,
        scoringBreakdown: null,
        recentDeployments: [],
        deployCorrelation: null,
        runbookChunks: [],
        investigationFindings: null,
        q1WhatBroke: null,
        q2WhatCausedIt: null,
        q3DidWeCauseIt: null,
        rcaSummary: null,
        fixSteps: [],
        rcaConfidence: null,
        humanDecision: null,
        orgConfig: null,
    };
}

describe('load_node', () => {
    const originalEnvKey = process.env.VIGIL_ENCRYPTION_KEY;

    beforeEach(() => {
        vi.clearAllMocks();
        process.env.VIGIL_ENCRYPTION_KEY = TEST_ENCRYPTION_KEY;
    });

    afterEach(() => {
        if (originalEnvKey === undefined) {
            delete process.env.VIGIL_ENCRYPTION_KEY;
        } else {
            process.env.VIGIL_ENCRYPTION_KEY = originalEnvKey;
        }
    });

    it('fails closed with AgentError when incident or organization is missing', async () => {
        mockIncidentFindUnique.mockResolvedValueOnce(null);

        await expect(
            load_node(makeBaseState('00000000-0000-0000-0000-000000000001'))
        ).rejects.toThrow(AgentError);
    });

    it('queries deploys relative to incident.started_at (historical replay) and decrypts per-org secrets', async () => {
        const historicalStartedAt = new Date('2024-03-10T12:00:00Z');
        const anomaly2At = new Date('2024-03-10T12:03:00Z');
        const deployAt = new Date('2024-03-10T11:45:00Z'); // 15m before started_at
        const orgId = '11111111-1111-1111-1111-111111111111';
        const incidentId = '22222222-2222-2222-2222-222222222222';

        mockIncidentFindUnique.mockResolvedValueOnce({
            id: incidentId,
            started_at: historicalStartedAt,
            org_id: orgId,
            org: {
                id: orgId,
                gemini_api_key: encryptSecret('gemini-org-secret'),
                gemini_model: 'gemini-2.5-flash',
                prometheus_url: encryptSecret('https://prom.org-a.internal/api/v1/query'),
                slack_webhook_url: encryptSecret('https://hooks.slack.com/services/T/B/X'),
                slack_bot_token: encryptSecret('xoxb-org-token'),
                slack_oncall_user_id: 'U12345',
                slack_incidents_channel: 'C67890',
                slack_signing_secret: encryptSecret('signing-secret-org-a'),
                deploy_window_minutes: 30,
            },
        });

        mockQueryRaw.mockResolvedValueOnce([
            {
                id: 'anom-1',
                service_name: 'postgresql',
                metric_name: 'db_connections',
                severity: 'CRITICAL',
                detected_at: historicalStartedAt,
                raw_payload: {},
                incident_id: incidentId,
                processed: false,
                org_id: orgId,
            },
            {
                id: 'anom-2',
                service_name: 'api_service',
                metric_name: 'error_rate',
                severity: 'CRITICAL',
                detected_at: anomaly2At,
                raw_payload: {},
                incident_id: incidentId,
                processed: false,
                org_id: orgId,
            },
        ]);

        mockTopologyFindMany.mockResolvedValueOnce([
            {
                id: 'edge-1',
                upstream_service: 'postgresql',
                downstream_service: 'api_service',
                display_name: 'API Service',
                description: 'Reads DB',
                org_id: orgId,
            },
        ]);

        mockDeployEventFindMany.mockResolvedValueOnce([
            {
                id: 'dep-1',
                service_name: 'postgresql',
                pr_title: 'Tune pool',
                branch: 'main',
                author: 'alice',
                commit_sha: 'deadbeef',
                files_changed: ['db/pool.ts'],
                deployed_at: deployAt,
                org_id: orgId,
            },
        ]);

        const result = await load_node(makeBaseState(incidentId));

        // 1. Topology strictly scoped by org_id
        expect(mockTopologyFindMany).toHaveBeenCalledWith({
            where: { org_id: orgId },
        });

        // 2. Deploy query anchored to historicalStartedAt, NOT Date.now(), and scoped to org_id
        expect(mockDeployEventFindMany).toHaveBeenCalledTimes(1);
        const deployQueryArgs = mockDeployEventFindMany.mock.calls[0][0];
        expect(deployQueryArgs.where.org_id).toBe(orgId);
        expect(deployQueryArgs.where.service_name).toEqual({ in: ['postgresql', 'api_service'] });

        const expectedSince = new Date(historicalStartedAt.getTime() - 60 * 60 * 1000);
        expect(deployQueryArgs.where.deployed_at.gte.getTime()).toBe(expectedSince.getTime());
        expect(deployQueryArgs.where.deployed_at.lte.getTime()).toBe(anomaly2At.getTime());

        // 3. Per-org secrets decrypted cleanly
        expect(result.orgConfig).toEqual({
            orgId,
            geminiApiKey: 'gemini-org-secret',
            geminiModel: 'gemini-2.5-flash',
            prometheusUrl: 'https://prom.org-a.internal/api/v1/query',
            slackWebhookUrl: 'https://hooks.slack.com/services/T/B/X',
            slackBotToken: 'xoxb-org-token',
            slackOncallUserId: 'U12345',
            slackIncidentsChannel: 'C67890',
            slackSigningSecret: 'signing-secret-org-a',
            deployWindowMinutes: 30,
        });

        expect(result.incidentStartedAt?.getTime()).toBe(historicalStartedAt.getTime());
        expect(result.recentDeployments).toHaveLength(1);
        expect(result.topology?.isUpstreamOf('postgresql', 'api_service')).toBe(true);
    });

    it('fails closed if encrypted org credential cannot be decrypted', async () => {
        const orgId = '11111111-1111-1111-1111-111111111111';
        const incidentId = '22222222-2222-2222-2222-222222222222';

        mockIncidentFindUnique.mockResolvedValueOnce({
            id: incidentId,
            started_at: new Date('2024-03-10T12:00:00Z'),
            org_id: orgId,
            org: {
                id: orgId,
                gemini_api_key: 'plaintext-invalid-secret',
                gemini_model: null,
                prometheus_url: null,
                slack_webhook_url: null,
                slack_bot_token: null,
                slack_oncall_user_id: null,
                slack_incidents_channel: null,
                slack_signing_secret: null,
                deploy_window_minutes: 30,
            },
        });

        await expect(load_node(makeBaseState(incidentId))).rejects.toThrow(AgentError);
    });
});
