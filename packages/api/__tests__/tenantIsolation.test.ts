import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import authPlugin from '../plugins/auth.js';
import githubWebhookRoutes from '../routes/webhook/github.js';
import onboardingRoutes from '../routes/onboarding.js';
import authRoutes from '../routes/auth.js';
import { decryptSecret, encryptSecret, isEncryptedSecret } from '../lib/crypto.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const TEST_ENCRYPTION_KEY = 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210';

interface OrgRow {
    id: string;
    name: string;
    slug: string;
    api_key: string;
    invite_code: string | null;
    gemini_api_key: string | null;
    gemini_model: string | null;
    prometheus_url: string | null;
    slack_webhook_url: string | null;
    slack_bot_token: string | null;
    slack_oncall_user_id: string | null;
    slack_incidents_channel: string | null;
    slack_signing_secret: string | null;
    deploy_window_minutes: number | null;
    github_webhook_secret: string | null;
    created_at: Date;
    updated_at: Date;
}

interface ServiceRow {
    id: string;
    name: string;
    display_name: string | null;
    org_id: string;
    created_at: Date;
}

interface TopologyRow {
    id: string;
    upstream_service: string;
    downstream_service: string;
    display_name: string | null;
    description: string | null;
    org_id: string;
    created_at: Date;
}

interface RunbookRow {
    id: string;
    external_id: string;
    title: string;
    service_name: string | null;
    file_path: string | null;
    content: string;
    org_id: string;
    created_at: Date;
    updated_at: Date;
}

function makeP2002Error(target: string): Error & { code: string; meta: { target: string } } {
    const err = new Error(`Unique constraint failed on ${target}`) as Error & {
        code: string;
        meta: { target: string };
    };
    err.code = 'P2002';
    err.meta = { target };
    return err;
}

/**
 * In-memory multi-tenant Prisma double enforcing composite unique constraints:
 *   - services: @@unique([org_id, name])
 *   - topology: @@unique([org_id, upstream_service, downstream_service])
 *   - runbooks: @@unique([org_id, external_id])
 */
function createMultiTenantPrismaMock() {
    const organizations = new Map<string, OrgRow>();
    const users = new Map<string, { id: string; googleId: string; email: string; name: string | null; picture: string | null }>();
    const memberships = new Map<string, { id: string; org_id: string; user_id: string; role: string }>();
    const services = new Map<string, ServiceRow>();
    const topologies = new Map<string, TopologyRow>();
    const runbooks = new Map<string, RunbookRow>();
    const anomalies: Array<{ id: string; org_id: string }> = [];
    const deployEvents: Array<Record<string, unknown>> = [];

    const serviceKey = (orgId: string, name: string) => `${orgId}::${name}`;
    const topoKey = (orgId: string, up: string, down: string) => `${orgId}::${up}::${down}`;
    const runbookKey = (orgId: string, extId: string) => `${orgId}::${extId}`;

    const prisma = {
        organization: {
            findUnique: async ({ where }: { where: { id?: string; api_key?: string; slug?: string } }) => {
                for (const org of organizations.values()) {
                    if (where.id && org.id === where.id) return { ...org };
                    if (where.api_key && org.api_key === where.api_key) return { ...org };
                    if (where.slug && org.slug === where.slug) return { ...org };
                }
                return null;
            },
            create: async ({ data }: { data: Partial<OrgRow> & { name: string; slug: string; api_key: string } }) => {
                const now = new Date();
                const row: OrgRow = {
                    id: data.id ?? crypto.randomUUID(),
                    name: data.name,
                    slug: data.slug,
                    api_key: data.api_key,
                    invite_code: data.invite_code ?? null,
                    gemini_api_key: data.gemini_api_key ?? null,
                    gemini_model: data.gemini_model ?? 'gemini-3.8-flash',
                    prometheus_url: data.prometheus_url ?? null,
                    slack_webhook_url: data.slack_webhook_url ?? null,
                    slack_bot_token: data.slack_bot_token ?? null,
                    slack_oncall_user_id: data.slack_oncall_user_id ?? null,
                    slack_incidents_channel: data.slack_incidents_channel ?? null,
                    slack_signing_secret: data.slack_signing_secret ?? null,
                    deploy_window_minutes: data.deploy_window_minutes ?? 30,
                    github_webhook_secret: data.github_webhook_secret ?? null,
                    created_at: now,
                    updated_at: now,
                };
                organizations.set(row.id, row);
                return { ...row };
            },
            update: async ({ where, data }: { where: { id: string }; data: Partial<OrgRow> }) => {
                const existing = organizations.get(where.id);
                if (!existing) throw new Error('Org not found');
                const updated: OrgRow = { ...existing, ...data, updated_at: new Date() };
                organizations.set(where.id, updated);
                return { ...updated };
            },
        },
        user: {
            upsert: async ({
                where,
                create,
                update,
            }: {
                where: { email?: string; googleId?: string };
                create: { googleId: string; email: string; name?: string | null; picture?: string | null };
                update: { name?: string | null; googleId?: string; email?: string; picture?: string | null };
            }) => {
                for (const u of users.values()) {
                    if ((where.email && u.email === where.email) || (where.googleId && u.googleId === where.googleId)) {
                        Object.assign(u, update);
                        return { ...u };
                    }
                }
                const row = {
                    id: crypto.randomUUID(),
                    googleId: create.googleId,
                    email: create.email,
                    name: create.name ?? null,
                    picture: create.picture ?? null,
                };
                users.set(row.id, row);
                return { ...row };
            },
        },
        organizationMember: {
            findUnique: async ({ where }: { where: { org_id_user_id: { org_id: string; user_id: string } } }) => {
                const k = `${where.org_id_user_id.org_id}::${where.org_id_user_id.user_id}`;
                return memberships.get(k) ?? null;
            },
            create: async ({ data }: { data: { org_id: string; user_id: string; role: string } }) => {
                const row = { id: crypto.randomUUID(), ...data };
                memberships.set(`${data.org_id}::${data.user_id}`, row);
                return row;
            },
            update: async ({ where, data }: { where: { id: string }; data: { role: string } }) => {
                for (const [k, m] of memberships.entries()) {
                    if (m.id === where.id) {
                        const updated = { ...m, ...data };
                        memberships.set(k, updated);
                        return updated;
                    }
                }
                throw new Error('Membership not found');
            },
        },
        service: {
            count: async ({ where }: { where?: { org_id?: string } } = {}) => {
                return [...services.values()].filter((s) => !where?.org_id || s.org_id === where.org_id).length;
            },
            create: async ({ data }: { data: { name: string; display_name?: string | null; org_id: string } }) => {
                const k = serviceKey(data.org_id, data.name);
                if (services.has(k)) {
                    throw makeP2002Error('services_org_id_name_key');
                }
                const row: ServiceRow = {
                    id: crypto.randomUUID(),
                    name: data.name,
                    display_name: data.display_name ?? null,
                    org_id: data.org_id,
                    created_at: new Date(),
                };
                services.set(k, row);
                return { ...row };
            },
            upsert: async ({
                where,
                create,
                update,
            }: {
                where: { org_id_name: { org_id: string; name: string } };
                create: { name: string; display_name?: string | null; org_id: string };
                update: Partial<ServiceRow>;
            }) => {
                const k = serviceKey(where.org_id_name.org_id, where.org_id_name.name);
                const existing = services.get(k);
                if (existing) {
                    const updated = { ...existing, ...update };
                    services.set(k, updated);
                    return { ...updated };
                }
                return prisma.service.create({ data: create });
            },
        },
        topology: {
            count: async ({ where }: { where?: { org_id?: string } } = {}) => {
                return [...topologies.values()].filter((t) => !where?.org_id || t.org_id === where.org_id).length;
            },
            findMany: async ({ where }: { where?: { org_id?: string } } = {}) => {
                return [...topologies.values()].filter((t) => !where?.org_id || t.org_id === where.org_id);
            },
            create: async ({
                data,
            }: {
                data: {
                    upstream_service: string;
                    downstream_service: string;
                    description?: string | null;
                    display_name?: string | null;
                    org_id: string;
                };
            }) => {
                const k = topoKey(data.org_id, data.upstream_service, data.downstream_service);
                if (topologies.has(k)) {
                    throw makeP2002Error('topology_org_id_upstream_service_downstream_service_key');
                }
                const row: TopologyRow = {
                    id: crypto.randomUUID(),
                    upstream_service: data.upstream_service,
                    downstream_service: data.downstream_service,
                    description: data.description ?? null,
                    display_name: data.display_name ?? null,
                    org_id: data.org_id,
                    created_at: new Date(),
                };
                topologies.set(k, row);
                return { ...row };
            },
            upsert: async ({
                where,
                create,
                update,
            }: {
                where: {
                    org_id_upstream_service_downstream_service: {
                        org_id: string;
                        upstream_service: string;
                        downstream_service: string;
                    };
                };
                create: {
                    upstream_service: string;
                    downstream_service: string;
                    description?: string | null;
                    org_id: string;
                };
                update: Partial<TopologyRow>;
            }) => {
                const { org_id, upstream_service, downstream_service } =
                    where.org_id_upstream_service_downstream_service;
                const k = topoKey(org_id, upstream_service, downstream_service);
                const existing = topologies.get(k);
                if (existing) {
                    const updated = { ...existing, ...update };
                    topologies.set(k, updated);
                    return { ...updated };
                }
                return prisma.topology.create({ data: create });
            },
            deleteMany: async ({
                where,
            }: {
                where: { org_id?: string; upstream_service?: string; downstream_service?: string };
            }) => {
                let count = 0;
                for (const [k, row] of topologies.entries()) {
                    if (
                        (!where.org_id || row.org_id === where.org_id) &&
                        (!where.upstream_service || row.upstream_service === where.upstream_service) &&
                        (!where.downstream_service || row.downstream_service === where.downstream_service)
                    ) {
                        topologies.delete(k);
                        count++;
                    }
                }
                return { count };
            },
        },
        runbook: {
            count: async ({ where }: { where?: { org_id?: string } } = {}) => {
                return [...runbooks.values()].filter((r) => !where?.org_id || r.org_id === where.org_id).length;
            },
            create: async ({
                data,
            }: {
                data: {
                    external_id: string;
                    title: string;
                    service_name?: string | null;
                    file_path?: string | null;
                    content?: string;
                    org_id: string;
                };
            }) => {
                const k = runbookKey(data.org_id, data.external_id);
                if (runbooks.has(k)) {
                    throw makeP2002Error('runbooks_org_id_external_id_key');
                }
                const now = new Date();
                const row: RunbookRow = {
                    id: crypto.randomUUID(),
                    external_id: data.external_id,
                    title: data.title,
                    service_name: data.service_name ?? null,
                    file_path: data.file_path ?? null,
                    content: data.content ?? '',
                    org_id: data.org_id,
                    created_at: now,
                    updated_at: now,
                };
                runbooks.set(k, row);
                return { ...row };
            },
            upsert: async ({
                where,
                create,
                update,
            }: {
                where: { org_id_external_id: { org_id: string; external_id: string } };
                create: {
                    external_id: string;
                    title: string;
                    service_name?: string | null;
                    file_path?: string | null;
                    content?: string;
                    org_id: string;
                };
                update: Partial<RunbookRow>;
            }) => {
                const k = runbookKey(
                    where.org_id_external_id.org_id,
                    where.org_id_external_id.external_id
                );
                const existing = runbooks.get(k);
                if (existing) {
                    const updated = { ...existing, ...update, updated_at: new Date() };
                    runbooks.set(k, updated);
                    return { ...updated };
                }
                return prisma.runbook.create({ data: create });
            },
        },
        anomaly: {
            count: async ({ where }: { where?: { org_id?: string } } = {}) => {
                return anomalies.filter((a) => !where?.org_id || a.org_id === where.org_id).length;
            },
        },
        deployEvent: {
            count: async ({ where }: { where?: { org_id?: string } } = {}) => {
                return deployEvents.filter((d) => !where?.org_id || d.org_id === where.org_id).length;
            },
            create: async ({ data }: { data: Record<string, unknown> }) => {
                const row = { id: crypto.randomUUID(), ...data };
                deployEvents.push(row);
                return row;
            },
            findUnique: async ({ where }: { where: { id: string } }) => {
                return deployEvents.find((d) => d.id === where.id) ?? null;
            },
        },
    };

    return {
        prisma,
        stores: { organizations, services, topologies, runbooks, anomalies, deployEvents },
    };
}

function signGithubBody(secret: string, body: string): string {
    return 'sha256=' + crypto.createHmac('sha256', secret).update(body, 'utf8').digest('hex');
}

describe('API multi-tenant isolation & encrypted secret enforcement (R3)', () => {
    const originalEnv = { ...process.env };

    beforeEach(() => {
        process.env.VIGIL_ENCRYPTION_KEY = TEST_ENCRYPTION_KEY;
        process.env.JWT_SECRET = 'test-jwt-secret';
    });

    afterEach(() => {
        process.env = { ...originalEnv };
    });

    it('enforces per-org [org_id, name] on Service and [org_id, upstream, downstream] on Topology in schema and runtime', async () => {
        const schemaPath = path.resolve(__dirname, '../../../prisma/schema.prisma');
        const schemaSql = fs.readFileSync(schemaPath, 'utf8');
        expect(schemaSql).toContain('@@unique([org_id, name])');
        expect(schemaSql).toContain('@@unique([org_id, upstream_service, downstream_service])');

        const { prisma } = createMultiTenantPrismaMock();
        const orgA = await prisma.organization.create({
            data: { name: 'Org A', slug: 'org-a', api_key: 'key_a' },
        });
        const orgB = await prisma.organization.create({
            data: { name: 'Org B', slug: 'org-b', api_key: 'key_b' },
        });

        // Two different orgs can create identically named services and topology edges
        await prisma.service.create({ data: { name: 'api-gateway', org_id: orgA.id } });
        await prisma.service.create({ data: { name: 'api-gateway', org_id: orgB.id } });
        await prisma.topology.create({
            data: {
                upstream_service: 'postgres-db',
                downstream_service: 'api-gateway',
                org_id: orgA.id,
            },
        });
        await prisma.topology.create({
            data: {
                upstream_service: 'postgres-db',
                downstream_service: 'api-gateway',
                org_id: orgB.id,
            },
        });

        // Intra-org duplicates are rejected with P2002
        await expect(
            prisma.service.create({ data: { name: 'api-gateway', org_id: orgA.id } })
        ).rejects.toMatchObject({ code: 'P2002' });

        await expect(
            prisma.topology.create({
                data: {
                    upstream_service: 'postgres-db',
                    downstream_service: 'api-gateway',
                    org_id: orgA.id,
                },
            })
        ).rejects.toMatchObject({ code: 'P2002' });
    });

    it('GitHub webhook fails closed on missing api_key, ?org_id= spoofing, missing secret, or development_secret / global env fallback', async () => {
        process.env.GITHUB_WEBHOOK_SECRET = 'global-github-secret-ignored';

        const { prisma, stores } = createMultiTenantPrismaMock();
        const orgASecret = 'org-a-real-webhook-secret';
        const orgA = await prisma.organization.create({
            data: {
                name: 'Org A',
                slug: 'org-a',
                api_key: 'vgl_org_a_1234567890abcdef',
                github_webhook_secret: encryptSecret(orgASecret),
            },
        });
        const orgBNoSecret = await prisma.organization.create({
            data: {
                name: 'Org B',
                slug: 'org-b',
                api_key: 'vgl_org_b_1234567890abcdef',
                github_webhook_secret: null,
            },
        });

        const app = Fastify();
        app.decorate('prisma', prisma as any);
        await app.register(githubWebhookRoutes, { prefix: '/api/webhook' });

        const payloadObj = {
            ref: 'refs/heads/main',
            repository: { full_name: 'acme/payments' },
            commits: [
                {
                    id: 'abc1234567890',
                    message: 'feat: deploy payment service',
                    timestamp: new Date().toISOString(),
                    author: { name: 'alice' },
                    added: ['packages/payment/src/index.ts'],
                    removed: [],
                    modified: [],
                },
            ],
            head_commit: null,
        };
        const rawBody = JSON.stringify(payloadObj);

        // 1. Missing api_key (even with ?org_id= spoofing) -> 401
        const missingKeyRes = await app.inject({
            method: 'POST',
            url: `/api/webhook/github?org_id=${orgA.id}`,
            headers: {
                'content-type': 'application/json',
                'x-hub-signature-256': signGithubBody(orgASecret, rawBody),
            },
            payload: rawBody,
        });
        expect(missingKeyRes.statusCode).toBe(401);

        // 2. Org without github_webhook_secret -> 401 (even if signed with global env or development_secret)
        const noSecretRes = await app.inject({
            method: 'POST',
            url: `/api/webhook/github?api_key=${orgBNoSecret.api_key}`,
            headers: {
                'content-type': 'application/json',
                'x-hub-signature-256': signGithubBody('global-github-secret-ignored', rawBody),
            },
            payload: rawBody,
        });
        expect(noSecretRes.statusCode).toBe(401);

        // 3. Missing signature header -> 401
        const missingSigRes = await app.inject({
            method: 'POST',
            url: `/api/webhook/github?api_key=${orgA.api_key}`,
            headers: { 'content-type': 'application/json' },
            payload: rawBody,
        });
        expect(missingSigRes.statusCode).toBe(401);

        // 4. Signed with "development_secret", derived whsec_, or global env -> 403
        for (const badSecret of [
            'development_secret',
            `whsec_${orgA.api_key.slice(0, 16)}`,
            'global-github-secret-ignored',
        ]) {
            const badSigRes = await app.inject({
                method: 'POST',
                url: `/api/webhook/github?api_key=${orgA.api_key}`,
                headers: {
                    'content-type': 'application/json',
                    'x-hub-signature-256': signGithubBody(badSecret, rawBody),
                },
                payload: rawBody,
            });
            expect(badSigRes.statusCode).toBe(403);
        }

        // 5. Valid per-org signature (even with ?org_id=<orgB> spoofing attempt) -> 200 and recorded under Org A
        const validRes = await app.inject({
            method: 'POST',
            url: `/api/webhook/github?api_key=${orgA.api_key}&org_id=${orgBNoSecret.id}`,
            headers: {
                'content-type': 'application/json',
                'x-hub-signature-256': signGithubBody(orgASecret, rawBody),
            },
            payload: rawBody,
        });
        expect(validRes.statusCode).toBe(200);
        expect(stores.deployEvents).toHaveLength(1);
        expect(stores.deployEvents[0]?.org_id).toBe(orgA.id);

        // 6. Also supports Bearer token api_key
        const bearerRes = await app.inject({
            method: 'POST',
            url: '/api/webhook/github',
            headers: {
                'content-type': 'application/json',
                authorization: `Bearer ${orgA.api_key}`,
                'x-hub-signature-256': signGithubBody(orgASecret, rawBody),
            },
            payload: rawBody,
        });
        expect(bearerRes.statusCode).toBe(200);
        expect(stores.deployEvents).toHaveLength(2);
    });

    it('onboarding encrypts secrets, masks status responses without leaking raw secrets, and isolates topology/runbooks per org', async () => {
        process.env.GEMINI_API_KEY = 'global-gemini-should-not-leak';
        process.env.SLACK_WEBHOOK_URL = 'https://hooks.slack.com/services/GLOBAL/GLOBAL/GLOBAL';

        const { prisma, stores } = createMultiTenantPrismaMock();
        const orgA = await prisma.organization.create({
            data: {
                name: 'Org A',
                slug: 'org-a',
                api_key: 'vgl_org_a_key',
                gemini_api_key: encryptSecret('AIzaOrgASecretKey12345'),
            },
        });
        const orgB = await prisma.organization.create({
            data: {
                name: 'Org B',
                slug: 'org-b',
                api_key: 'vgl_org_b_key',
            },
        });

        stores.anomalies.push({ id: 'anom-b1', org_id: orgB.id });

        const app = Fastify();
        app.decorate('prisma', prisma as any);
        await app.register(authPlugin);
        await app.register(onboardingRoutes, { prefix: '/api' });
        await app.ready();

        const tokenOrgA = app.jwt.sign({
            id: crypto.randomUUID(),
            email: 'owner-a@example.com',
            name: 'Owner A',
            picture: null,
            org_id: orgA.id,
            org_role: 'OWNER',
        });
        const tokenOrgB = app.jwt.sign({
            id: crypto.randomUUID(),
            email: 'owner-b@example.com',
            name: 'Owner B',
            picture: null,
            org_id: orgB.id,
            org_role: 'OWNER',
        });

        // Unauthenticated request fails closed (401)
        const unauthRes = await app.inject({ method: 'GET', url: '/api/onboarding/status' });
        expect(unauthRes.statusCode).toBe(401);

        // Save Prometheus URL, Slack credentials, GitHub secret, Topology, and Runbook for Org A
        const promSave = await app.inject({
            method: 'POST',
            url: '/api/onboarding/prometheus',
            cookies: { session_token: tokenOrgA },
            payload: { prometheusUrl: 'https://prom.org-a.internal:9090' },
        });
        expect(promSave.statusCode).toBe(200);

        const slackSave = await app.inject({
            method: 'POST',
            url: '/api/onboarding/slack',
            cookies: { session_token: tokenOrgA },
            payload: {
                slackBotToken: 'xoxb-org-a-secret-token',
                slackSigningSecret: 'org-a-signing-secret',
                slackOncallUserId: 'UORGA123',
                slackIncidentsChannel: 'CORGA999',
            },
        });
        expect(slackSave.statusCode).toBe(200);

        const ghSave = await app.inject({
            method: 'POST',
            url: '/api/onboarding/github',
            cookies: { session_token: tokenOrgA },
            payload: { deployWindowMinutes: 45, secret: 'whsec_org_a_secret' },
        });
        expect(ghSave.statusCode).toBe(200);
        expect(ghSave.json().secret).toBeNull();

        // Verify stored encrypted values in DB
        const savedOrgA = stores.organizations.get(orgA.id)!;
        expect(isEncryptedSecret(savedOrgA.prometheus_url)).toBe(true);
        expect(decryptSecret(savedOrgA.prometheus_url!)).toBe('https://prom.org-a.internal:9090');
        expect(isEncryptedSecret(savedOrgA.slack_bot_token)).toBe(true);
        expect(decryptSecret(savedOrgA.slack_bot_token!)).toBe('xoxb-org-a-secret-token');
        expect(isEncryptedSecret(savedOrgA.slack_signing_secret)).toBe(true);
        expect(decryptSecret(savedOrgA.slack_signing_secret!)).toBe('org-a-signing-secret');
        expect(isEncryptedSecret(savedOrgA.github_webhook_secret)).toBe(true);
        expect(decryptSecret(savedOrgA.github_webhook_secret!)).toBe('whsec_org_a_secret');

        // Save identical topology edge in BOTH Org A and Org B
        const topoA = await app.inject({
            method: 'POST',
            url: '/api/onboarding/topology',
            cookies: { session_token: tokenOrgA },
            payload: { edges: [{ upstream: 'postgres-db', downstream: 'api-gateway' }] },
        });
        expect(topoA.statusCode).toBe(200);

        const topoB = await app.inject({
            method: 'POST',
            url: '/api/onboarding/topology',
            cookies: { session_token: tokenOrgB },
            payload: { edges: [{ upstream: 'postgres-db', downstream: 'api-gateway' }] },
        });
        expect(topoB.statusCode).toBe(200);
        expect(stores.topologies.size).toBe(2);

        // Deleting edge in Org A does not affect Org B
        await app.inject({
            method: 'DELETE',
            url: '/api/onboarding/topology',
            cookies: { session_token: tokenOrgA },
            payload: { upstream: 'postgres-db', downstream: 'api-gateway' },
        });
        expect(stores.topologies.size).toBe(1);
        expect([...stores.topologies.values()][0]?.org_id).toBe(orgB.id);

        // Runbook onboarding persists external_id and content scoped to org
        const rbRes = await app.inject({
            method: 'POST',
            url: '/api/onboarding/runbooks',
            cookies: { session_token: tokenOrgA },
            payload: { title: 'DB Pool Mitigation', service_name: 'postgres-db', content: 'SELECT 1;' },
        });
        expect(rbRes.statusCode).toBe(200);
        expect(rbRes.json().runbook.content).toBe('SELECT 1;');
        expect(rbRes.json().runbook.external_id).toBeTruthy();

        // Status for Org A never exposes raw decrypted secrets and scopes counts strictly to Org A
        const statusA = await app.inject({
            method: 'GET',
            url: '/api/onboarding/status',
            cookies: { session_token: tokenOrgA },
        });
        const bodyA = statusA.json();
        const rawJsonA = JSON.stringify(bodyA);
        expect(rawJsonA).not.toContain('AIzaOrgASecretKey12345');
        expect(rawJsonA).not.toContain('xoxb-org-a-secret-token');
        expect(rawJsonA).not.toContain('org-a-signing-secret');
        expect(rawJsonA).not.toContain('whsec_org_a_secret');
        expect(rawJsonA).not.toContain('development_secret');
        expect(bodyA.integrations.gemini.configured).toBe(true);
        expect(bodyA.integrations.gemini.apiKey).toBeNull();
        expect(bodyA.integrations.prometheus.anomalyCount).toBe(0); // Org B's anomaly is NOT counted
        expect(bodyA.integrations.runbooks.documentCount).toBe(1);

        // Status for Org B never leaks global env vars
        const statusB = await app.inject({
            method: 'GET',
            url: '/api/onboarding/status',
            cookies: { session_token: tokenOrgB },
        });
        const bodyB = statusB.json();
        expect(bodyB.integrations.gemini.configured).toBe(false);
        expect(bodyB.integrations.slack.configured).toBe(false);
        expect(bodyB.integrations.prometheus.anomalyCount).toBe(1);
        expect(bodyB.integrations.runbooks.documentCount).toBe(0);
    });

    it('/auth/dev-login encrypts seeded secrets and uses composite multi-tenant keys', async () => {
        process.env.NODE_ENV = 'development';
        process.env.GEMINI_API_KEY = 'dev-gemini-seed-key';
        process.env.SLACK_WEBHOOK_URL = 'https://hooks.slack.com/services/DEV/DEV/DEV';
        process.env.GITHUB_WEBHOOK_SECRET = 'dev-github-secret';

        const { prisma, stores } = createMultiTenantPrismaMock();
        const app = Fastify();
        app.decorate('prisma', prisma as any);
        await app.register(authPlugin);
        await app.register(authRoutes, { prefix: '/api' });

        const res = await app.inject({ method: 'POST', url: '/api/auth/dev-login' });
        expect(res.statusCode).toBe(200);

        const demoOrg = [...stores.organizations.values()].find((o) => o.slug === 'vigil-demo');
        expect(demoOrg).toBeDefined();
        expect(isEncryptedSecret(demoOrg!.gemini_api_key)).toBe(true);
        expect(decryptSecret(demoOrg!.gemini_api_key!)).toBe('dev-gemini-seed-key');
        expect(isEncryptedSecret(demoOrg!.slack_webhook_url)).toBe(true);
        expect(isEncryptedSecret(demoOrg!.github_webhook_secret)).toBe(true);
        expect(stores.runbooks.size).toBe(8);
        for (const rb of stores.runbooks.values()) {
            expect(rb.org_id).toBe(demoOrg!.id);
            expect(rb.external_id).toBeTruthy();
            expect(rb.content.length).toBeGreaterThan(10);
        }
    });
});
