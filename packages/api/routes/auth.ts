import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyPluginAsync } from 'fastify';
import { OAuth2Client } from 'google-auth-library';
import type { UserPayload } from '../plugins/auth.js';
import { encryptSecret } from '../lib/crypto.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function encryptIfPresent(value: string | null | undefined): string | null {
    if (!value || value.trim() === '') {
        return null;
    }
    return encryptSecret(value.trim());
}

function loadRunbookContent(fileName: string, fallbackTitle: string): string {
    const candidates = [
        path.resolve(process.cwd(), 'user-files/runbooks', fileName),
        path.resolve(__dirname, '../../../user-files/runbooks', fileName),
        path.resolve(__dirname, '../../../../user-files/runbooks', fileName),
    ];
    for (const candidate of candidates) {
        if (fs.existsSync(candidate)) {
            return fs.readFileSync(candidate, 'utf-8');
        }
    }
    return `# ${fallbackTitle}`;
}

const authRoutes: FastifyPluginAsync = async (fastify) => {
    const clientId = process.env.GOOGLE_CLIENT_ID;
    const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
    const redirectUri =
        process.env.GOOGLE_REDIRECT_URI || 'http://localhost:8080/api/auth/google/callback';
    const frontendUrl = process.env.FRONTEND_URL || 'http://localhost:5175';

    const oauth2Client = new OAuth2Client(clientId, clientSecret, redirectUri);

    // GET /api/auth/google
    fastify.get(
        '/auth/google',
        {
            schema: {
                description:
                    'Initiates the Google OAuth2 sign-in flow. Generates a secure CSRF state cookie and redirects the user to the Google Consent Screen.',
                tags: ['Authentication'],
                response: {
                    302: {
                        type: 'null',
                        description: 'Redirects browser to Google account consent page.',
                    },
                    500: {
                        type: 'object',
                        properties: {
                            error: { type: 'string' },
                        },
                    },
                },
            },
        },
        async (request, reply) => {
            if (!clientId || !clientSecret) {
                fastify.log.error('Google OAuth client configuration missing on server.');
                return reply.status(500).send({
                    error: 'Authentication service not configured. Please define GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET.',
                });
            }

            // Generate a random cryptographically secure state parameter to prevent CSRF
            const state = crypto.randomBytes(16).toString('hex');

            reply.setCookie('oauth_state', state, {
                path: '/',
                httpOnly: true,
                secure: process.env.NODE_ENV === 'production',
                sameSite: 'lax',
                maxAge: 600, // 10 minutes
            });

            // Generate authorization URL pointing to Google's consent screen
            const authUrl = oauth2Client.generateAuthUrl({
                access_type: 'offline',
                scope: ['openid', 'profile', 'email'],
                state: state,
                prompt: 'select_account',
            });

            return reply.redirect(authUrl);
        }
    );

    // GET /api/auth/google/callback
    fastify.get(
        '/auth/google/callback',
        {
            schema: {
                description:
                    'Callback handler for Google OAuth2. Validates CSRF state, exchanges the auth code for a profile token, upserts the User database record, signs a session JWT, sets it in a secure HttpOnly cookie, and redirects to frontend.',
                tags: ['Authentication'],
                querystring: {
                    type: 'object',
                    properties: {
                        code: { type: 'string', description: 'Google authorization code' },
                        state: {
                            type: 'string',
                            description: 'Anti-forgery state verification token',
                        },
                    },
                    required: ['state'],
                },
                response: {
                    302: {
                        type: 'null',
                        description: 'Redirects to local frontend home page.',
                    },
                    400: {
                        type: 'object',
                        properties: {
                            error: { type: 'string' },
                        },
                    },
                    500: {
                        type: 'object',
                        properties: {
                            error: { type: 'string' },
                        },
                    },
                },
            },
        },
        async (request, reply) => {
            const { code, state } = request.query as {
                code?: string;
                state?: string;
            };
            const cookieState = request.cookies.oauth_state;

            // Verify CSRF state matching
            if (!state || !cookieState || state !== cookieState) {
                return reply.status(400).send({
                    error: 'Security check failed: State verification mismatch. Possible CSRF attack.',
                });
            }

            // Clear the state cookie immediately
            reply.clearCookie('oauth_state', { path: '/' });

            if (!code) {
                return reply
                    .status(400)
                    .send({ error: 'Authorization code missing from redirect' });
            }

            try {
                // Exchange code for ID/access tokens
                const { tokens } = await oauth2Client.getToken(code);
                const idToken = tokens.id_token;

                if (!idToken) {
                    return reply
                        .status(400)
                        .send({ error: 'Failed to fetch id_token from Google' });
                }

                // Securely verify ID token
                const ticket = (await oauth2Client.verifyIdToken({
                    idToken: idToken,
                    audience: clientId!,
                })) as any;

                const payload = ticket.getPayload();
                if (!payload) {
                    return reply
                        .status(400)
                        .send({ error: 'Invalid token signature or payload metadata' });
                }

                const { sub: googleId, email, name, picture } = payload;
                if (!email) {
                    return reply
                        .status(400)
                        .send({ error: 'Google account does not expose email profile scope' });
                }

                // Upsert User profile inside PostgreSQL
                const user = await fastify.prisma.user.upsert({
                    where: { googleId },
                    update: {
                        email,
                        name: name || null,
                        picture: picture || null,
                    },
                    create: {
                        googleId,
                        email,
                        name: name || null,
                        picture: picture || null,
                    },
                });

                // Check if user has an existing Organization membership
                let membership = await fastify.prisma.organizationMember.findFirst({
                    where: { user_id: user.id },
                    include: { org: true },
                });

                // If user has no organization yet, auto-provision a default Organization for them
                if (!membership) {
                    const orgName = user.name
                        ? `${user.name}'s Org`
                        : `${user.email.split('@')[0]}'s Org`;
                    const slug = `${user.email.split('@')[0]}-${crypto.randomBytes(4).toString('hex')}`;
                    const apiKey = `vgl_live_${crypto.randomBytes(24).toString('hex')}`;

                    const inviteCode = `vigil_inv_${crypto.randomBytes(12).toString('hex')}`;

                    const newOrg = await fastify.prisma.organization.create({
                        data: {
                            name: orgName,
                            slug: slug,
                            api_key: apiKey,
                            invite_code: inviteCode,
                        },
                    });

                    membership = await fastify.prisma.organizationMember.create({
                        data: {
                            org_id: newOrg.id,
                            user_id: user.id,
                            role: 'OWNER',
                        },
                        include: { org: true },
                    });
                }

                // Create JWT session
                const sessionPayload: UserPayload = {
                    id: user.id,
                    email: user.email,
                    name: user.name,
                    picture: user.picture,
                    org_id: membership.org_id,
                    org_role: membership.role,
                };

                const token = fastify.jwt.sign(sessionPayload, { expiresIn: '7d' });

                // Set JWT inside HttpOnly cookie
                reply.setCookie('session_token', token, {
                    path: '/',
                    httpOnly: true,
                    secure: process.env.NODE_ENV === 'production',
                    sameSite: 'lax',
                    maxAge: 7 * 24 * 60 * 60, // 7 days
                });

                return reply.redirect(`${frontendUrl}/onboarding`);
            } catch (err) {
                fastify.log.error(err, 'Google OAuth authentication failed');
                return reply.status(500).send({ error: 'Failed to verify credentials and log in' });
            }
        }
    );

    // GET /api/auth/me
    fastify.get(
        '/auth/me',
        {
            preHandler: [fastify.authenticate],
            schema: {
                description:
                    'Returns session details for the currently logged-in user. Requires valid session_token HttpOnly cookie.',
                tags: ['Authentication'],
                response: {
                    200: {
                        type: 'object',
                        properties: {
                            authenticated: { type: 'boolean' },
                            user: {
                                type: 'object',
                                properties: {
                                    id: { type: 'string', format: 'uuid' },
                                    email: { type: 'string', format: 'email' },
                                    name: { type: 'string', nullable: true },
                                    picture: { type: 'string', nullable: true },
                                    org_id: { type: 'string', nullable: true },
                                    org_role: { type: 'string', nullable: true },
                                },
                            },
                        },
                    },
                    401: {
                        type: 'object',
                        properties: {
                            error: { type: 'string' },
                        },
                    },
                },
            },
        },
        async (request, reply) => {
            return reply.send({
                authenticated: true,
                user: request.user,
            });
        }
    );

    // POST /api/auth/dev-login - One-click local developer / demo sign-in
    fastify.post(
        '/auth/dev-login',
        {
            schema: {
                description:
                    'Local development and demo login without external Google OAuth redirect dependencies.',
                tags: ['Authentication'],
                response: {
                    200: {
                        type: 'object',
                        properties: {
                            success: { type: 'boolean' },
                            user: {
                                type: 'object',
                                properties: {
                                    id: { type: 'string' },
                                    email: { type: 'string' },
                                    name: { type: 'string', nullable: true },
                                    picture: { type: 'string', nullable: true },
                                    org_id: { type: 'string' },
                                    org_role: { type: 'string' },
                                },
                            },
                        },
                    },
                    403: {
                        type: 'object',
                        properties: {
                            error: { type: 'string' },
                        },
                    },
                },
            },
        },
        async (request, reply) => {
            // Production guardrail: Never allow quick sign-in in production environments
            const isProduction =
                process.env.NODE_ENV === 'production' && process.env.ENABLE_DEV_LOGIN !== 'true';
            if (isProduction) {
                return reply.status(403).send({
                    error: 'Developer quick sign-in is disabled in production environments.',
                });
            }

            const demoEmail = process.env.DEMO_USER_EMAIL || 'demo@vigil.internal';
            const demoName = process.env.DEMO_USER_NAME || 'Demo SRE (Local Dev)';
            const googleId = 'vigil-demo-account-id';

            // 1. Upsert dedicated Demo User account
            const user = await fastify.prisma.user.upsert({
                where: { email: demoEmail },
                update: {
                    name: demoName,
                    googleId,
                },
                create: {
                    googleId,
                    email: demoEmail,
                    name: demoName,
                },
            });

            const defaultGeminiKey = encryptIfPresent(process.env.GEMINI_API_KEY);
            const defaultGeminiModel = process.env.GEMINI_MODEL || 'gemini-3.8-flash';
            const defaultSlackWebhook = encryptIfPresent(process.env.SLACK_WEBHOOK_URL);
            const defaultSlackBotToken = encryptIfPresent(process.env.SLACK_BOT_TOKEN);
            const defaultSlackSigningSecret = encryptIfPresent(process.env.SLACK_SIGNING_SECRET);
            const defaultPrometheusUrl = encryptIfPresent(process.env.PROMETHEUS_QUERY_URL);
            const defaultGithubSecret = encryptIfPresent(process.env.GITHUB_WEBHOOK_SECRET);

            // 2. Identify or provision the dedicated Demo Organization (isolated from all other accounts)
            let demoOrg = await fastify.prisma.organization.findUnique({
                where: { slug: 'vigil-demo' },
            });

            if (!demoOrg) {
                demoOrg = await fastify.prisma.organization.create({
                    data: {
                        name: 'Demo Organization',
                        slug: 'vigil-demo',
                        api_key: `vgl_live_demo_${crypto.randomBytes(20).toString('hex')}`,
                        invite_code: `vigil_inv_demo_${crypto.randomBytes(6).toString('hex')}`,
                        gemini_api_key: defaultGeminiKey,
                        gemini_model: defaultGeminiModel,
                        slack_webhook_url: defaultSlackWebhook,
                        slack_bot_token: defaultSlackBotToken,
                        slack_signing_secret: defaultSlackSigningSecret,
                        slack_oncall_user_id: process.env.SLACK_ONCALL_USER_ID || null,
                        slack_incidents_channel: process.env.SLACK_INCIDENTS_CHANNEL || null,
                        prometheus_url: defaultPrometheusUrl,
                        github_webhook_secret: defaultGithubSecret,
                    },
                });
            } else if (!demoOrg.gemini_api_key && defaultGeminiKey) {
                demoOrg = await fastify.prisma.organization.update({
                    where: { id: demoOrg.id },
                    data: {
                        gemini_api_key: defaultGeminiKey,
                        gemini_model: demoOrg.gemini_model || defaultGeminiModel,
                    },
                });
            }

            // 3. Ensure Demo User has OWNER membership on Demo Organization
            let membership = await fastify.prisma.organizationMember.findUnique({
                where: {
                    org_id_user_id: {
                        org_id: demoOrg.id,
                        user_id: user.id,
                    },
                },
            });

            if (!membership) {
                membership = await fastify.prisma.organizationMember.create({
                    data: {
                        org_id: demoOrg.id,
                        user_id: user.id,
                        role: 'OWNER',
                    },
                });
            } else if (membership.role !== 'OWNER') {
                membership = await fastify.prisma.organizationMember.update({
                    where: { id: membership.id },
                    data: { role: 'OWNER' },
                });
            }

            // 5. Ensure standard topology edges exist for Demo Org if empty
            const topologyCount = await fastify.prisma.topology.count({
                where: { org_id: demoOrg.id },
            });

            if (topologyCount === 0) {
                const presetEdges = [
                    {
                        upstream: 'api-gateway',
                        downstream: 'auth-service',
                        description: 'User authentication & JWT validation',
                    },
                    {
                        upstream: 'api-gateway',
                        downstream: 'order-service',
                        description: 'Order placement & checkout traffic',
                    },
                    {
                        upstream: 'api-gateway',
                        downstream: 'payment-service',
                        description: 'Transaction and billing requests',
                    },
                    {
                        upstream: 'order-service',
                        downstream: 'payment-service',
                        description: 'Synchronous payment authorization RPC',
                    },
                    {
                        upstream: 'auth-service',
                        downstream: 'postgres-db',
                        description: 'User accounts & credentials storage',
                    },
                    {
                        upstream: 'order-service',
                        downstream: 'postgres-db',
                        description: 'Order records & ledger persistence',
                    },
                    {
                        upstream: 'payment-service',
                        downstream: 'stripe-gateway',
                        description: 'Outbound third-party payment processing',
                    },
                    {
                        upstream: 'api-gateway',
                        downstream: 'redis-cache',
                        description: 'Rate-limiting & session cache',
                    },
                ];

                for (const edge of presetEdges) {
                    await fastify.prisma.service.upsert({
                        where: {
                            org_id_name: {
                                org_id: demoOrg.id,
                                name: edge.upstream,
                            },
                        },
                        create: {
                            name: edge.upstream,
                            display_name: edge.upstream,
                            org_id: demoOrg.id,
                        },
                        update: {},
                    });
                    await fastify.prisma.service.upsert({
                        where: {
                            org_id_name: {
                                org_id: demoOrg.id,
                                name: edge.downstream,
                            },
                        },
                        create: {
                            name: edge.downstream,
                            display_name: edge.downstream,
                            org_id: demoOrg.id,
                        },
                        update: {},
                    });
                    await fastify.prisma.topology.upsert({
                        where: {
                            org_id_upstream_service_downstream_service: {
                                org_id: demoOrg.id,
                                upstream_service: edge.upstream,
                                downstream_service: edge.downstream,
                            },
                        },
                        create: {
                            upstream_service: edge.upstream,
                            downstream_service: edge.downstream,
                            description: edge.description,
                            org_id: demoOrg.id,
                        },
                        update: {
                            description: edge.description,
                        },
                    });
                }
            }

            // 6. Ensure standard runbooks exist for Demo Org if empty
            const runbookCount = await fastify.prisma.runbook.count({
                where: { org_id: demoOrg.id },
            });

            if (runbookCount === 0) {
                const defaultRunbooks = [
                    {
                        external_id: 'runbook-db-connection-pool-exhaustion',
                        title: 'PostgreSQL Connection Pool Exhaustion Mitigation',
                        service_name: 'postgres-db',
                        file_path: 'db_connection_pool_exhaustion.md',
                    },
                    {
                        external_id: 'runbook-redis-outage',
                        title: 'Redis Cluster Replication Failure & Outage Protocol',
                        service_name: 'redis-cache',
                        file_path: 'redis_outage.md',
                    },
                    {
                        external_id: 'runbook-traffic-spike',
                        title: 'Traffic Spike & Inbound Throttling Mitigation',
                        service_name: 'api-gateway',
                        file_path: 'traffic_spike.md',
                    },
                    {
                        external_id: 'runbook-memory-pressure',
                        title: 'Container Memory Pressure & Heap Saturation Protocol',
                        service_name: 'order-service',
                        file_path: 'memory-pressure.md',
                    },
                    {
                        external_id: 'runbook-cpu-spike',
                        title: 'CPU Saturation & Thread Starvation Protocol',
                        service_name: 'api-gateway',
                        file_path: 'cpu-spike.md',
                    },
                    {
                        external_id: 'runbook-disk-space-warning',
                        title: 'Disk Space Saturation Emergency Mitigation',
                        service_name: 'order-service',
                        file_path: 'disk_space_warning.md',
                    },
                    {
                        external_id: 'runbook-ssl-certificate-expiry',
                        title: 'TLS/SSL Certificate Expiration & Renewal Protocol',
                        service_name: 'api-gateway',
                        file_path: 'ssl_certificate_expiry.md',
                    },
                    {
                        external_id: 'runbook-backup-failure',
                        title: 'Database Automated Snapshot & Backup Failure Recovery',
                        service_name: 'postgres-db',
                        file_path: 'backup_failure.md',
                    },
                ];

                for (const rb of defaultRunbooks) {
                    const content = loadRunbookContent(rb.file_path, rb.title);
                    await fastify.prisma.runbook.upsert({
                        where: {
                            org_id_external_id: {
                                org_id: demoOrg.id,
                                external_id: rb.external_id,
                            },
                        },
                        create: {
                            external_id: rb.external_id,
                            title: rb.title,
                            service_name: rb.service_name,
                            file_path: rb.file_path,
                            content,
                            org_id: demoOrg.id,
                        },
                        update: {
                            title: rb.title,
                            service_name: rb.service_name,
                            file_path: rb.file_path,
                            content,
                        },
                    });
                }
            }

            const sessionPayload: UserPayload = {
                id: user.id,
                email: user.email,
                name: user.name,
                picture: null,
                org_id: demoOrg.id,
                org_role: membership.role,
            };

            const token = fastify.jwt.sign(sessionPayload, { expiresIn: '7d' });

            reply.setCookie('session_token', token, {
                path: '/',
                httpOnly: true,
                secure: process.env.NODE_ENV === 'production',
                sameSite: 'lax',
                maxAge: 7 * 24 * 60 * 60,
            });

            return reply.send({
                success: true,
                user: sessionPayload,
            });
        }
    );

    // POST /api/auth/logout
    fastify.post(
        '/auth/logout',
        {
            schema: {
                description: 'Logs out the user and clears the secure session cookie.',
                tags: ['Authentication'],
                response: {
                    200: {
                        type: 'object',
                        properties: {
                            success: { type: 'boolean' },
                        },
                    },
                },
            },
        },
        async (request, reply) => {
            reply.clearCookie('session_token', {
                path: '/',
                httpOnly: true,
                secure: process.env.NODE_ENV === 'production',
                sameSite: 'lax',
            });
            return reply.send({ success: true });
        }
    );
};

export default authRoutes;
