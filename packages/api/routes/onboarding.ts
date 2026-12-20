import type { FastifyPluginAsync, FastifyRequest, FastifyInstance } from 'fastify';
import crypto from 'node:crypto';
import { WebhookService } from '../services/webhookService.js';
import { IncidentCoordinator } from '../services/incident-coordinator/IncidentCoordinator.js';
import { decryptSecret, encryptSecret, isEncryptedSecret, maskSecret } from '../lib/crypto.js';

function safeDecrypt(value: string | null | undefined): string | null {
    if (!value || value.trim() === '') return null;
    if (!isEncryptedSecret(value)) return value;
    try {
        return decryptSecret(value);
    } catch {
        return null;
    }
}

function safeMask(value: string | null | undefined, visiblePrefixLen = 4): string | null {
    if (!value || value.trim() === '') return null;
    if (isEncryptedSecret(value)) {
        try {
            const decrypted = decryptSecret(value);
            return maskSecret(decrypted, visiblePrefixLen);
        } catch {
            return maskSecret(value, visiblePrefixLen);
        }
    }
    return maskSecret(value, visiblePrefixLen);
}

async function getAuthAndOrg(request: FastifyRequest, fastify: FastifyInstance) {
    const userId = request.user?.id ?? null;
    const orgId = request.user?.org_id ?? null;
    const orgRole = request.user?.org_role ?? null;
    const isOwner = orgRole === 'OWNER';

    if (!orgId) {
        return {
            org: null,
            userId,
            orgRole,
            isOwner,
        };
    }

    const org = await fastify.prisma.organization.findUnique({
        where: { id: orgId },
    });

    return {
        org,
        userId,
        orgRole,
        isOwner,
    };
}

const onboardingRoutes: FastifyPluginAsync = async (fastify) => {
    fastify.addHook('preHandler', fastify.authenticate);

    // GET /api/onboarding/status - Check onboarding status & metrics
    fastify.get(
        '/onboarding/status',
        {
            schema: {
                description:
                    'Returns configuration status of Gemini, Slack, Webhooks, Topology, and Runbooks.',
                tags: ['Onboarding'],
            },
        },
        async (request, reply) => {
            try {
                const { org, orgRole, isOwner } = await getAuthAndOrg(request, fastify);
                if (!org) {
                    return reply.status(404).send({ error: 'Organization not found' });
                }

                const [topologyCount, runbooksCount, servicesCount, anomalyCount, deployCount] =
                    await Promise.all([
                        fastify.prisma.topology.count({ where: { org_id: org.id } }),
                        fastify.prisma.runbook.count({ where: { org_id: org.id } }),
                        fastify.prisma.service.count({ where: { org_id: org.id } }),
                        fastify.prisma.anomaly.count({ where: { org_id: org.id } }),
                        fastify.prisma.deployEvent.count({ where: { org_id: org.id } }),
                    ]);

                const deployWindowMinutes = org.deploy_window_minutes ?? 30;
                const geminiModel = org.gemini_model || 'gemini-3.8-flash';

                const hasGemini = !!org.gemini_api_key && org.gemini_api_key.trim().length > 0;
                const hasSlackWebhook =
                    !!org.slack_webhook_url && org.slack_webhook_url.trim().length > 0;
                const hasSlackBotToken =
                    !!org.slack_bot_token && org.slack_bot_token.trim().length > 0;
                const hasSlackSigningSecret =
                    !!org.slack_signing_secret && org.slack_signing_secret.trim().length > 0;
                const hasSlack = hasSlackWebhook || hasSlackBotToken;
                const hasPrometheus =
                    !!org.prometheus_url && org.prometheus_url.trim().length > 0;
                const hasTopology = topologyCount > 0;
                const hasRunbooks = runbooksCount > 0;
                const hasWebhooks = anomalyCount > 0;
                const hasGithubSecret =
                    !!org.github_webhook_secret && org.github_webhook_secret.trim().length > 0;
                const hasGithub = deployCount > 0 || hasGithubSecret;

                // Setup is considered complete if Gemini is configured (or Slack) and Topology has at least 1 edge
                const isComplete = (hasGemini || hasSlack) && hasTopology;

                const orgApiKey = org.api_key;
                const webhookEndpoint = `/api/webhook/alertmanager?api_key=${orgApiKey}`;
                const githubEndpoint = `/api/webhook/github?api_key=${orgApiKey}`;

                return reply.send({
                    status: 'OK',
                    isComplete,
                    isOwner,
                    orgRole: orgRole || 'MEMBER',
                    orgId: org.id,
                    orgName: org.name,
                    orgApiKey,
                    integrations: {
                        gemini: {
                            configured: hasGemini,
                            model: geminiModel,
                            keyPreview: isOwner && hasGemini ? safeMask(org.gemini_api_key, 4) : null,
                            apiKey: null,
                        },
                        slack: {
                            configured: hasSlack,
                            webhookUrl: null,
                            webhookUrlPreview:
                                isOwner && hasSlackWebhook
                                    ? safeMask(org.slack_webhook_url, 12)
                                    : null,
                            botTokenConfigured: hasSlackBotToken,
                            botTokenPreview:
                                isOwner && hasSlackBotToken
                                    ? safeMask(org.slack_bot_token, 5)
                                    : null,
                            signingSecretConfigured: hasSlackSigningSecret,
                            signingSecretPreview:
                                isOwner && hasSlackSigningSecret
                                    ? safeMask(org.slack_signing_secret, 4)
                                    : null,
                            oncallUserId: org.slack_oncall_user_id ?? null,
                            incidentsChannel: org.slack_incidents_channel ?? null,
                        },
                        prometheus: {
                            configured: hasPrometheus || hasWebhooks,
                            urlConfigured: hasPrometheus,
                            urlPreview:
                                isOwner && hasPrometheus ? safeMask(org.prometheus_url, 12) : null,
                            endpoint: webhookEndpoint,
                            anomalyCount,
                        },
                        github: {
                            configured: hasGithub,
                            endpoint: githubEndpoint,
                            secretConfigured: hasGithubSecret,
                            secretPreview:
                                isOwner && hasGithubSecret
                                    ? safeMask(org.github_webhook_secret, 4)
                                    : null,
                            secret: null,
                            deployWindowMinutes,
                            deployCount,
                            targetBranch: process.env.DEPLOY_BRANCH || 'main',
                        },
                        topology: { configured: hasTopology, edgeCount: topologyCount },
                        runbooks: { configured: hasRunbooks, documentCount: runbooksCount },
                        services: { count: servicesCount },
                    },
                });
            } catch (err: unknown) {
                fastify.log.error(err, 'Failed to get onboarding status');
                return reply.status(500).send({ error: 'Failed to retrieve onboarding status' });
            }
        }
    );

    // POST /api/onboarding/validate-gemini - Validates Google Gemini API Key and persists encrypted at org level
    fastify.post(
        '/onboarding/validate-gemini',
        {
            schema: {
                description:
                    'Validates Google Gemini API key by making a live lightweight prompt call and persists encrypted to org.',
                tags: ['Onboarding'],
                body: {
                    type: 'object',
                    properties: {
                        apiKey: { type: 'string' },
                        model: { type: 'string' },
                    },
                },
            },
        },
        async (request, reply) => {
            const { org, isOwner } = await getAuthAndOrg(request, fastify);
            if (!org) {
                return reply.status(404).send({ success: false, error: 'Organization not found' });
            }

            if (!isOwner) {
                return reply.status(403).send({
                    success: false,
                    error: 'Forbidden: Only organization owners can configure Gemini API keys.',
                });
            }

            const body = (request.body as { apiKey?: string; model?: string } | undefined) ?? {};
            const providedKey = body.apiKey?.trim();
            const key = providedKey || safeDecrypt(org.gemini_api_key);

            let model = body.model || org.gemini_model || 'gemini-3.8-flash';
            if (model === 'gemini-2.5-flash' || model === 'gemini-2.5-pro') {
                model = 'gemini-3.8-flash';
            }

            if (!key) {
                return reply.status(400).send({
                    success: false,
                    error: 'Missing Gemini API Key. Provide a valid Google AI Studio key (starts with AIzaSy...).',
                });
            }

            const attemptValidation = async (targetModel: string) => {
                const startTime = Date.now();
                const url = `https://generativelanguage.googleapis.com/v1beta/models/${targetModel}:generateContent?key=${key}`;
                const res = await fetch(url, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        contents: [{ parts: [{ text: 'Respond with "PONG"' }] }],
                    }),
                });
                const latencyMs = Date.now() - startTime;
                return { res, latencyMs };
            };

            try {
                let { res, latencyMs } = await attemptValidation(model);

                // If target model failed and wasn't gemini-3.8-flash, fallback to gemini-3.8-flash
                if (!res.ok && model !== 'gemini-3.8-flash') {
                    const fallback = await attemptValidation('gemini-3.8-flash');
                    if (fallback.res.ok) {
                        res = fallback.res;
                        latencyMs = fallback.latencyMs;
                        model = 'gemini-3.8-flash';
                    }
                }

                if (!res.ok) {
                    const errJson = (await res.json().catch(() => ({}))) as {
                        error?: { message?: string };
                    };
                    const errMsg =
                        errJson?.error?.message || res.statusText || 'Invalid API key or model';
                    return reply.status(400).send({
                        success: false,
                        error: `Gemini API validation failed: ${errMsg}`,
                        latencyMs,
                    });
                }

                // Persist encrypted Gemini key & model to organization
                const encryptedKey = encryptSecret(key);
                await fastify.prisma.organization.update({
                    where: { id: org.id },
                    data: {
                        gemini_api_key: encryptedKey,
                        gemini_model: model,
                    },
                });

                return reply.send({
                    success: true,
                    model,
                    latencyMs,
                    message: `Verified Gemini AI Engine (${model}) in ${latencyMs}ms! Saved to organization settings.`,
                });
            } catch (err: unknown) {
                fastify.log.error(err, 'Gemini validation request failed');
                return reply.status(500).send({
                    success: false,
                    error:
                        err instanceof Error
                            ? err.message
                            : 'Network error communicating with Google Gemini API.',
                });
            }
        }
    );

    // POST /api/onboarding/prometheus - Save per-org Prometheus URL (encrypted)
    fastify.post(
        '/onboarding/prometheus',
        {
            schema: {
                description: 'Saves the encrypted Prometheus query URL for the active organization.',
                tags: ['Onboarding'],
                body: {
                    type: 'object',
                    required: ['prometheusUrl'],
                    properties: {
                        prometheusUrl: { type: 'string' },
                    },
                },
            },
        },
        async (request, reply) => {
            const { org, isOwner } = await getAuthAndOrg(request, fastify);
            if (!org) {
                return reply.status(404).send({ success: false, error: 'Organization not found' });
            }
            if (!isOwner) {
                return reply.status(403).send({
                    success: false,
                    error: 'Forbidden: Only organization owners can configure Prometheus URLs.',
                });
            }

            const body = request.body as { prometheusUrl: string };
            const rawUrl = body.prometheusUrl.trim();
            if (!rawUrl) {
                await fastify.prisma.organization.update({
                    where: { id: org.id },
                    data: { prometheus_url: null },
                });
                return reply.send({
                    success: true,
                    urlConfigured: false,
                    urlPreview: null,
                });
            }

            if (!/^https?:\/\/.+/i.test(rawUrl)) {
                return reply.status(400).send({
                    success: false,
                    error: 'Provide a valid HTTP or HTTPS Prometheus URL.',
                });
            }

            const encryptedUrl = encryptSecret(rawUrl);
            await fastify.prisma.organization.update({
                where: { id: org.id },
                data: { prometheus_url: encryptedUrl },
            });

            return reply.send({
                success: true,
                urlConfigured: true,
                urlPreview: maskSecret(rawUrl, 12),
                message: 'Prometheus URL encrypted and saved to organization settings.',
            });
        }
    );

    // POST /api/onboarding/slack - Save per-org Slack credentials (webhook, bot token, signing secret, channels)
    fastify.post(
        '/onboarding/slack',
        {
            schema: {
                description: 'Saves encrypted Slack integration credentials for the active organization.',
                tags: ['Onboarding'],
                body: {
                    type: 'object',
                    properties: {
                        webhookUrl: { type: 'string' },
                        slackBotToken: { type: 'string' },
                        slackSigningSecret: { type: 'string' },
                        slackOncallUserId: { type: 'string' },
                        slackIncidentsChannel: { type: 'string' },
                    },
                },
            },
        },
        async (request, reply) => {
            const { org, isOwner } = await getAuthAndOrg(request, fastify);
            if (!org) {
                return reply.status(404).send({ success: false, error: 'Organization not found' });
            }
            if (!isOwner) {
                return reply.status(403).send({
                    success: false,
                    error: 'Forbidden: Only organization owners can configure Slack settings.',
                });
            }

            const body =
                (request.body as {
                    webhookUrl?: string;
                    slackBotToken?: string;
                    slackSigningSecret?: string;
                    slackOncallUserId?: string;
                    slackIncidentsChannel?: string;
                }) ?? {};

            const updateData: {
                slack_webhook_url?: string | null;
                slack_bot_token?: string | null;
                slack_signing_secret?: string | null;
                slack_oncall_user_id?: string | null;
                slack_incidents_channel?: string | null;
            } = {};

            if (body.webhookUrl !== undefined) {
                const trimmed = body.webhookUrl.trim();
                if (trimmed && !trimmed.startsWith('https://hooks.slack.com/')) {
                    return reply.status(400).send({
                        success: false,
                        error: 'Provide a valid Slack Incoming Webhook URL (starts with https://hooks.slack.com/).',
                    });
                }
                updateData.slack_webhook_url = trimmed ? encryptSecret(trimmed) : null;
            }

            if (body.slackBotToken !== undefined) {
                const trimmed = body.slackBotToken.trim();
                updateData.slack_bot_token = trimmed ? encryptSecret(trimmed) : null;
            }

            if (body.slackSigningSecret !== undefined) {
                const trimmed = body.slackSigningSecret.trim();
                updateData.slack_signing_secret = trimmed ? encryptSecret(trimmed) : null;
            }

            if (body.slackOncallUserId !== undefined) {
                const trimmed = body.slackOncallUserId.trim();
                updateData.slack_oncall_user_id = trimmed || null;
            }

            if (body.slackIncidentsChannel !== undefined) {
                const trimmed = body.slackIncidentsChannel.trim();
                updateData.slack_incidents_channel = trimmed || null;
            }

            const updated = await fastify.prisma.organization.update({
                where: { id: org.id },
                data: updateData,
            });

            return reply.send({
                success: true,
                configured: !!(updated.slack_webhook_url || updated.slack_bot_token),
                botTokenConfigured: !!updated.slack_bot_token,
                signingSecretConfigured: !!updated.slack_signing_secret,
                oncallUserId: updated.slack_oncall_user_id ?? null,
                incidentsChannel: updated.slack_incidents_channel ?? null,
                message: 'Slack settings saved and encrypted for organization.',
            });
        }
    );

    // POST /api/onboarding/test-slack - Test Slack Incoming Webhook and persist encrypted to org
    fastify.post(
        '/onboarding/test-slack',
        {
            schema: {
                description: 'Tests Slack Incoming Webhook and saves encrypted to organization.',
                tags: ['Onboarding'],
                body: {
                    type: 'object',
                    properties: {
                        webhookUrl: { type: 'string' },
                        rca_summary: { type: 'string' },
                        slackBotToken: { type: 'string' },
                        slackSigningSecret: { type: 'string' },
                        slackOncallUserId: { type: 'string' },
                        slackIncidentsChannel: { type: 'string' },
                    },
                },
            },
        },
        async (request, reply) => {
            const { org, isOwner } = await getAuthAndOrg(request, fastify);
            if (!org) {
                return reply.status(404).send({ success: false, error: 'Organization not found' });
            }

            if (!isOwner) {
                return reply.status(403).send({
                    success: false,
                    error: 'Forbidden: Only organization owners can configure Slack Incoming Webhook.',
                });
            }

            const body =
                (request.body as {
                    webhookUrl?: string;
                    rca_summary?: string;
                    slackBotToken?: string;
                    slackSigningSecret?: string;
                    slackOncallUserId?: string;
                    slackIncidentsChannel?: string;
                }) ?? {};

            const providedWebhook = body.webhookUrl?.trim();
            const webhookUrl = providedWebhook || safeDecrypt(org.slack_webhook_url);

            if (!webhookUrl || !webhookUrl.startsWith('https://hooks.slack.com/')) {
                return reply.status(400).send({
                    success: false,
                    error: 'Provide a valid Slack Incoming Webhook URL (starts with https://hooks.slack.com/).',
                });
            }

            try {
                const messageText = body.rca_summary
                    ? `[VIGIL INCIDENT RCA REPORT DISPATCHED]\n\n${body.rca_summary}`
                    : '[VIGIL] SRE Copilot Connected. Real-time incident RCA reports and triage alerts will be broadcast to this channel.';

                const res = await fetch(webhookUrl, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ text: messageText }),
                });

                if (res.ok) {
                    const updateData: {
                        slack_webhook_url: string;
                        slack_bot_token?: string | null;
                        slack_signing_secret?: string | null;
                        slack_oncall_user_id?: string | null;
                        slack_incidents_channel?: string | null;
                    } = {
                        slack_webhook_url: encryptSecret(webhookUrl),
                    };

                    if (body.slackBotToken !== undefined) {
                        const t = body.slackBotToken.trim();
                        updateData.slack_bot_token = t ? encryptSecret(t) : null;
                    }
                    if (body.slackSigningSecret !== undefined) {
                        const s = body.slackSigningSecret.trim();
                        updateData.slack_signing_secret = s ? encryptSecret(s) : null;
                    }
                    if (body.slackOncallUserId !== undefined) {
                        updateData.slack_oncall_user_id = body.slackOncallUserId.trim() || null;
                    }
                    if (body.slackIncidentsChannel !== undefined) {
                        updateData.slack_incidents_channel =
                            body.slackIncidentsChannel.trim() || null;
                    }

                    await fastify.prisma.organization.update({
                        where: { id: org.id },
                        data: updateData,
                    });

                    return reply.send({
                        success: true,
                        message:
                            'Connected to Slack webhook successfully. Test alert sent and saved to organization.',
                    });
                } else {
                    const errText = await res.text();
                    return reply.status(400).send({
                        success: false,
                        error: `Slack webhook returned HTTP ${res.status}: ${errText}`,
                    });
                }
            } catch (err: unknown) {
                return reply.status(500).send({
                    success: false,
                    error:
                        err instanceof Error
                            ? err.message
                            : 'Failed to send payload to Slack Incoming Webhook.',
                });
            }
        }
    );

    // POST /api/onboarding/test-webhook & /api/onboarding/simulate-alert - Real anomaly ingestion
    const handleSimulateAlert = async (request: FastifyRequest, reply: any) => {
        try {
            const { org } = await getAuthAndOrg(request, fastify);
            if (!org) {
                return reply.status(404).send({ success: false, error: 'Organization not found' });
            }

            const body =
                (request.body as {
                    service?: string;
                    alertname?: string;
                    severity?: string;
                }) ?? {};
            const serviceName = body.service || 'payment-service';
            const alertName = body.alertname || 'High5xxRate';
            const severity = body.severity || 'warning';

            const sampleAlert = {
                status: 'firing' as const,
                labels: {
                    alertname: alertName,
                    service: serviceName,
                    severity,
                },
                annotations: {
                    summary: `Simulated Alertmanager anomaly for ${serviceName}: elevated error responses`,
                    description: `Threshold exceeded on ${serviceName}. Ingested via Vigil Onboarding Setup.`,
                },
                startsAt: new Date().toISOString(),
            };

            const webhookService = new WebhookService(fastify.prisma, request.log);
            await webhookService.processAlert(sampleAlert, org.id);

            const totalAnomalies = await fastify.prisma.anomaly.count({
                where: { org_id: org.id },
            });

            return reply.send({
                success: true,
                message: `Test anomaly successfully ingested for ${serviceName}! Registered in database.`,
                alert: sampleAlert,
                totalAnomalies,
            });
        } catch (err: unknown) {
            fastify.log.error(err, 'Failed to simulate alert');
            return reply.status(500).send({
                success: false,
                error: err instanceof Error ? err.message : 'Failed to simulate alert',
            });
        }
    };

    fastify.post('/onboarding/test-webhook', handleSimulateAlert);
    fastify.post('/onboarding/simulate-alert', handleSimulateAlert);

    // POST /api/onboarding/github - Save GitHub deployment lookback window and encrypted secret
    fastify.post(
        '/onboarding/github',
        {
            schema: {
                description:
                    'Configures GitHub webhook deploy lookback window and encrypted secret for the active org.',
                tags: ['Onboarding'],
                body: {
                    type: 'object',
                    properties: {
                        deployWindowMinutes: { type: 'number' },
                        secret: { type: 'string' },
                    },
                },
            },
        },
        async (request, reply) => {
            const { org, isOwner } = await getAuthAndOrg(request, fastify);
            if (!org) {
                return reply.status(404).send({ success: false, error: 'Organization not found' });
            }
            if (!isOwner) {
                return reply.status(403).send({
                    success: false,
                    error: 'Forbidden: Only organization owners can configure GitHub settings.',
                });
            }

            const body =
                (request.body as { deployWindowMinutes?: number; secret?: string }) ?? {};
            const deployWindowMinutes =
                typeof body.deployWindowMinutes === 'number'
                    ? Math.max(5, Math.min(720, Math.round(body.deployWindowMinutes)))
                    : 30;
            const rawSecret = body.secret !== undefined ? String(body.secret).trim() : undefined;

            const updated = await fastify.prisma.organization.update({
                where: { id: org.id },
                data: {
                    deploy_window_minutes: deployWindowMinutes,
                    ...(rawSecret !== undefined
                        ? {
                              github_webhook_secret: rawSecret
                                  ? encryptSecret(rawSecret)
                                  : null,
                          }
                        : {}),
                },
            });

            return reply.send({
                success: true,
                deployWindowMinutes: updated.deploy_window_minutes ?? 30,
                secretConfigured: !!updated.github_webhook_secret,
                secretPreview: safeMask(updated.github_webhook_secret, 4),
                secret: null,
                message: 'GitHub deployment configuration updated successfully.',
            });
        }
    );

    // POST /api/onboarding/simulate-deploy - Simulate a deployment event for live verification
    fastify.post(
        '/onboarding/simulate-deploy',
        {
            schema: {
                description:
                    'Simulates a GitHub push deployment event for live testing in onboarding.',
                tags: ['Onboarding'],
                body: {
                    type: 'object',
                    properties: {
                        service: { type: 'string' },
                        prTitle: { type: 'string' },
                        author: { type: 'string' },
                        branch: { type: 'string' },
                    },
                },
            },
        },
        async (request, reply) => {
            try {
                const { org } = await getAuthAndOrg(request, fastify);
                if (!org) {
                    return reply
                        .status(404)
                        .send({ success: false, error: 'Organization not found' });
                }

                const body =
                    (request.body as {
                        service?: string;
                        prTitle?: string;
                        author?: string;
                        branch?: string;
                    }) ?? {};
                const serviceName = body.service || 'payment-service';
                const prTitle =
                    body.prTitle || 'fix: update connection pool timeout [test simulation]';
                const author = body.author || 'vigil-deployer';
                const branch = body.branch || 'main';
                const commitSha = crypto.randomBytes(20).toString('hex');
                const filesChanged = [
                    `packages/${serviceName}/src/index.ts`,
                    `packages/${serviceName}/config.ts`,
                ];
                const deployedAt = new Date();

                const deployEvent = await fastify.prisma.deployEvent.create({
                    data: {
                        service_name: serviceName,
                        pr_title: prTitle,
                        branch,
                        author,
                        commit_sha: commitSha,
                        files_changed: filesChanged,
                        deployed_at: deployedAt,
                        org_id: org.id,
                    },
                });

                // Notify coordinator
                await IncidentCoordinator.onDeployArrived(
                    deployEvent.id,
                    fastify.prisma,
                    request.log
                );

                const totalDeployments = await fastify.prisma.deployEvent.count({
                    where: { org_id: org.id },
                });

                return reply.send({
                    success: true,
                    message: `Simulated deployment for "${serviceName}" registered successfully!`,
                    deployEvent,
                    totalDeployments,
                });
            } catch (err: unknown) {
                fastify.log.error(err, 'Failed to simulate deployment');
                return reply.status(500).send({
                    success: false,
                    error: err instanceof Error ? err.message : 'Failed to simulate deployment',
                });
            }
        }
    );

    // GET /api/onboarding/topology - List existing topology edges from database
    fastify.get(
        '/onboarding/topology',
        {
            schema: {
                description: 'Fetches all configured topology edges from PostgreSQL for active org.',
                tags: ['Onboarding'],
            },
        },
        async (request, reply) => {
            try {
                const { org } = await getAuthAndOrg(request, fastify);
                if (!org) {
                    return reply.status(404).send({ success: false, error: 'Organization not found' });
                }

                const edges = await fastify.prisma.topology.findMany({
                    where: { org_id: org.id },
                    orderBy: { created_at: 'desc' },
                });

                const formatted = edges.map((e) => ({
                    id: e.id,
                    upstream: e.upstream_service,
                    downstream: e.downstream_service,
                    description: e.description || '',
                }));

                return reply.send({ success: true, count: formatted.length, edges: formatted });
            } catch (err: unknown) {
                fastify.log.error(err, 'Failed to fetch topology');
                return reply.status(500).send({
                    success: false,
                    error: err instanceof Error ? err.message : 'Failed to fetch topology',
                });
            }
        }
    );

    // POST /api/onboarding/topology - Create or update service topology rules
    fastify.post(
        '/onboarding/topology',
        {
            schema: {
                description: 'Creates service dependency edges in the topology database.',
                tags: ['Onboarding'],
                body: {
                    type: 'object',
                    required: ['edges'],
                    properties: {
                        edges: {
                            type: 'array',
                            items: {
                                type: 'object',
                                required: ['upstream', 'downstream'],
                                properties: {
                                    upstream: { type: 'string' },
                                    downstream: { type: 'string' },
                                    description: { type: 'string' },
                                },
                            },
                        },
                    },
                },
            },
        },
        async (request, reply) => {
            try {
                const { org, isOwner } = await getAuthAndOrg(request, fastify);
                if (!org) {
                    return reply.status(404).send({ success: false, error: 'Organization not found' });
                }

                if (!isOwner) {
                    return reply.status(403).send({
                        success: false,
                        error: 'Forbidden: Only organization owners can modify service topology.',
                    });
                }

                const { edges } = request.body as {
                    edges: Array<{ upstream: string; downstream: string; description?: string }>;
                };

                for (const edge of edges) {
                    await fastify.prisma.service.upsert({
                        where: {
                            org_id_name: {
                                org_id: org.id,
                                name: edge.upstream,
                            },
                        },
                        create: {
                            name: edge.upstream,
                            display_name: edge.upstream,
                            org_id: org.id,
                        },
                        update: {},
                    });
                    await fastify.prisma.service.upsert({
                        where: {
                            org_id_name: {
                                org_id: org.id,
                                name: edge.downstream,
                            },
                        },
                        create: {
                            name: edge.downstream,
                            display_name: edge.downstream,
                            org_id: org.id,
                        },
                        update: {},
                    });

                    await fastify.prisma.topology.upsert({
                        where: {
                            org_id_upstream_service_downstream_service: {
                                org_id: org.id,
                                upstream_service: edge.upstream,
                                downstream_service: edge.downstream,
                            },
                        },
                        create: {
                            upstream_service: edge.upstream,
                            downstream_service: edge.downstream,
                            description: edge.description || 'Configured via Onboarding Wizard',
                            org_id: org.id,
                        },
                        update: {
                            description: edge.description || 'Configured via Onboarding Wizard',
                        },
                    });
                }

                const allEdges = await fastify.prisma.topology.findMany({
                    where: { org_id: org.id },
                    orderBy: { created_at: 'desc' },
                });

                const formatted = allEdges.map((e) => ({
                    id: e.id,
                    upstream: e.upstream_service,
                    downstream: e.downstream_service,
                    description: e.description || '',
                }));

                return reply.send({ success: true, count: formatted.length, edges: formatted });
            } catch (err: unknown) {
                fastify.log.error(err, 'Failed to save topology');
                return reply.status(500).send({
                    success: false,
                    error: err instanceof Error ? err.message : 'Failed to save topology',
                });
            }
        }
    );

    // DELETE /api/onboarding/topology - Delete an edge from database
    fastify.delete(
        '/onboarding/topology',
        {
            schema: {
                description: 'Deletes a service dependency edge from PostgreSQL for active org.',
                tags: ['Onboarding'],
                body: {
                    type: 'object',
                    required: ['upstream', 'downstream'],
                    properties: {
                        upstream: { type: 'string' },
                        downstream: { type: 'string' },
                    },
                },
            },
        },
        async (request, reply) => {
            try {
                const { org, isOwner } = await getAuthAndOrg(request, fastify);
                if (!org) {
                    return reply.status(404).send({ success: false, error: 'Organization not found' });
                }

                if (!isOwner) {
                    return reply.status(403).send({
                        success: false,
                        error: 'Forbidden: Only organization owners can modify service topology.',
                    });
                }

                const { upstream, downstream } = request.body as {
                    upstream: string;
                    downstream: string;
                };

                await fastify.prisma.topology.deleteMany({
                    where: {
                        org_id: org.id,
                        upstream_service: upstream,
                        downstream_service: downstream,
                    },
                });

                const allEdges = await fastify.prisma.topology.findMany({
                    where: { org_id: org.id },
                    orderBy: { created_at: 'desc' },
                });

                const formatted = allEdges.map((e) => ({
                    id: e.id,
                    upstream: e.upstream_service,
                    downstream: e.downstream_service,
                    description: e.description || '',
                }));

                return reply.send({ success: true, count: formatted.length, edges: formatted });
            } catch (err: unknown) {
                fastify.log.error(err, 'Failed to delete topology edge');
                return reply.status(500).send({
                    success: false,
                    error: err instanceof Error ? err.message : 'Failed to delete topology edge',
                });
            }
        }
    );

    // POST /api/onboarding/runbooks - Add runbooks
    fastify.post(
        '/onboarding/runbooks',
        {
            schema: {
                description: 'Ingests a runbook file into Vigil database.',
                tags: ['Onboarding'],
                body: {
                    type: 'object',
                    required: ['title', 'content'],
                    properties: {
                        title: { type: 'string' },
                        service_name: { type: 'string' },
                        content: { type: 'string' },
                    },
                },
            },
        },
        async (request, reply) => {
            try {
                const { org, isOwner } = await getAuthAndOrg(request, fastify);
                if (!org) {
                    return reply.status(404).send({ success: false, error: 'Organization not found' });
                }

                if (!isOwner) {
                    return reply.status(403).send({
                        success: false,
                        error: 'Forbidden: Only organization owners can upload runbooks.',
                    });
                }

                const { title, service_name, content } = request.body as {
                    title: string;
                    service_name?: string;
                    content: string;
                };

                const externalId = `rb_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;

                const runbook = await fastify.prisma.runbook.create({
                    data: {
                        external_id: externalId,
                        title,
                        service_name: service_name || null,
                        file_path: `onboarding_${title.toLowerCase().replace(/[^a-z0-9]/g, '_')}.md`,
                        content,
                        org_id: org.id,
                    },
                });

                return reply.send({ success: true, runbook });
            } catch (err: unknown) {
                fastify.log.error(err, 'Failed to add runbook');
                return reply.status(500).send({
                    success: false,
                    error: err instanceof Error ? err.message : 'Failed to add runbook',
                });
            }
        }
    );

    // POST /api/onboarding/apply-preset-topology - Seed 1-click standard microservices topology
    fastify.post(
        '/onboarding/apply-preset-topology',
        {
            schema: {
                description: 'Seeds a standard microservices dependency graph into PostgreSQL.',
                tags: ['Onboarding'],
                body: {
                    type: 'object',
                    properties: {
                        preset: { type: 'string' },
                    },
                },
            },
        },
        async (request, reply) => {
            try {
                const { org, isOwner } = await getAuthAndOrg(request, fastify);
                if (!org) {
                    return reply.status(404).send({ success: false, error: 'Organization not found' });
                }

                if (!isOwner) {
                    return reply.status(403).send({
                        success: false,
                        error: 'Forbidden: Only organization owners can apply preset topology.',
                    });
                }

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
                                org_id: org.id,
                                name: edge.upstream,
                            },
                        },
                        create: {
                            name: edge.upstream,
                            display_name: edge.upstream,
                            org_id: org.id,
                        },
                        update: {},
                    });
                    await fastify.prisma.service.upsert({
                        where: {
                            org_id_name: {
                                org_id: org.id,
                                name: edge.downstream,
                            },
                        },
                        create: {
                            name: edge.downstream,
                            display_name: edge.downstream,
                            org_id: org.id,
                        },
                        update: {},
                    });

                    await fastify.prisma.topology.upsert({
                        where: {
                            org_id_upstream_service_downstream_service: {
                                org_id: org.id,
                                upstream_service: edge.upstream,
                                downstream_service: edge.downstream,
                            },
                        },
                        create: {
                            upstream_service: edge.upstream,
                            downstream_service: edge.downstream,
                            description: edge.description,
                            org_id: org.id,
                        },
                        update: {
                            description: edge.description,
                        },
                    });
                }

                const allEdges = await fastify.prisma.topology.findMany({
                    where: { org_id: org.id },
                    orderBy: { created_at: 'desc' },
                });

                const formatted = allEdges.map((e) => ({
                    id: e.id,
                    upstream: e.upstream_service,
                    downstream: e.downstream_service,
                    description: e.description || '',
                }));

                return reply.send({ success: true, count: formatted.length, edges: formatted });
            } catch (err: unknown) {
                fastify.log.error(err, 'Failed to apply preset topology');
                return reply.status(500).send({
                    success: false,
                    error: err instanceof Error ? err.message : 'Failed to apply preset topology',
                });
            }
        }
    );

    // POST /api/onboarding/complete - Mark onboarding as finalized
    fastify.post(
        '/onboarding/complete',
        {
            schema: {
                description: 'Finalizes the onboarding process.',
                tags: ['Onboarding'],
            },
        },
        async (_request, reply) => {
            return reply.send({
                success: true,
                message: 'Onboarding completed successfully!',
                timestamp: new Date().toISOString(),
            });
        }
    );

    // POST /api/onboarding/reset-demo - Restore demo account setup
    fastify.post(
        '/onboarding/reset-demo',
        {
            schema: {
                description: 'Restores the pre-configured demo account onboarding state and topology.',
                tags: ['Onboarding'],
            },
        },
        async (request, reply) => {
            const { org, isOwner } = await getAuthAndOrg(request, fastify);
            if (!org) {
                return reply.status(404).send({ success: false, error: 'Organization not found' });
            }
            if (!isOwner) {
                return reply.status(403).send({
                    success: false,
                    error: 'Forbidden: Only organization owners can reset demo settings.',
                });
            }
            await fastify.prisma.organization.update({
                where: { id: org.id },
                data: {
                    gemini_model: org.gemini_model || 'gemini-3.8-flash',
                },
            });
            return reply.send({
                success: true,
                message: 'Demo setup restored successfully.',
            });
        }
    );
};

export default onboardingRoutes;
