import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import crypto from 'node:crypto';
import Fastify from 'fastify';
import authPlugin from '../plugins/auth.js';
import incidentsRoutes from '../routes/incidents.js';

/**
 * Regression test for R3:
 * Incident endpoints must fail closed (401/403) when request.user.org_id is null
 * or missing, rather than omitting the org_id filter and leaking/mutating
 * other organizations' incidents.
 */
describe('Incidents routes multi-tenant isolation when JWT org_id is null', () => {
    const originalJwtSecret = process.env.JWT_SECRET;

    beforeEach(() => {
        process.env.JWT_SECRET = 'regression-jwt-secret';
    });

    afterEach(() => {
        if (originalJwtSecret === undefined) {
            delete process.env.JWT_SECRET;
        } else {
            process.env.JWT_SECRET = originalJwtSecret;
        }
    });

    it('rejects GET /api/incidents, GET /api/incidents/:id, and PATCH /api/incidents/:id when org_id is null', async () => {
        const orgAId = crypto.randomUUID();
        const orgAIncidentId = crypto.randomUUID();
        const orgAIncident = {
            id: orgAIncidentId,
            thread_id: orgAIncidentId,
            status: 'OPEN',
            org_id: orgAId,
            services_affected: ['payments-db'],
            root_cause_service: 'payments-db',
            rca_summary: 'Confidential Org A Incident',
            confidence: 'HIGH',
            started_at: new Date(),
            updated_at: new Date(),
            resolved_at: null,
            mttr_seconds: null,
            auto_resolved: false,
            is_flapping: false,
            flap_count: 0,
            timeline: [],
            anomalies: [],
            causal_chain: [],
            blast_radius: [],
            ruled_out: [],
            fix_steps: [],
            root_cause_metric: null,
            scoring_breakdown: null,
            notification_sent: false,
            _count: { anomalies: 0 },
        };

        const prismaMock: any = {
            incident: {
                findMany: async ({ where }: any) => {
                    if (where.org_id) {
                        return where.org_id === orgAId ? [orgAIncident] : [];
                    }
                    return [orgAIncident];
                },
                count: async ({ where }: any) => {
                    if (where?.org_id) {
                        return where.org_id === orgAId ? 1 : 0;
                    }
                    return 1;
                },
                findFirst: async ({ where }: any) => {
                    if (where.id !== orgAIncidentId) return null;
                    if (where.org_id && where.org_id !== orgAId) return null;
                    return orgAIncident;
                },
                update: async ({ data }: any) => ({ ...orgAIncident, ...data }),
            },
        };

        const app = Fastify();
        app.decorate('prisma', prismaMock);
        await app.register(authPlugin);
        await app.register(incidentsRoutes, { prefix: '/api' });
        await app.ready();

        const tokenWithoutOrg = app.jwt.sign({
            id: crypto.randomUUID(),
            email: 'unaffiliated@example.com',
            name: 'No Org User',
            picture: null,
            org_id: null,
            org_role: null,
        });

        const listRes = await app.inject({
            method: 'GET',
            url: '/api/incidents',
            cookies: { session_token: tokenWithoutOrg },
        });
        expect(listRes.statusCode).toBe(401);

        const detailRes = await app.inject({
            method: 'GET',
            url: `/api/incidents/${orgAIncidentId}`,
            cookies: { session_token: tokenWithoutOrg },
        });
        expect(detailRes.statusCode).toBe(401);

        const patchRes = await app.inject({
            method: 'PATCH',
            url: `/api/incidents/${orgAIncidentId}`,
            cookies: { session_token: tokenWithoutOrg },
            payload: { status: 'DISMISSED' },
        });
        expect(patchRes.statusCode).toBe(401);
    });
});
