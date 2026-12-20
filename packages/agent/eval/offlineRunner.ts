import * as path from 'node:path';
import { v4 as uuidv4 } from 'uuid';
import { IncidentStatus, Prisma, Severity, type Anomaly } from '@prisma/client';
import { prisma } from '../prisma.js';
import { AgentStateSchema } from '../agentStateSchema.js';
import { load_node } from '../nodes/load_node.js';
import { correlate_node } from '../nodes/correlate_node.js';
import {
    EMBEDDING_DIMENSIONS,
    ingestRunbooks,
    queryRunbooks,
    type EmbeddingProvider,
    type RunbookSearchResult,
} from '../runbooks/search.js';
import { loadRunbookFiles } from '../runbooks/seed.js';
import { parseTopology } from '../../shared/topology/parser.js';
import { logger } from '../../shared/index.js';
import { scoreIncident } from './scorer.js';
import type { TestCase, TestCaseResult } from './harness.js';

const offlineLogger = logger.child({ context: 'eval:offlineRunner' });

const EVAL_ORG_SLUG = 'vigil-eval';

// ─── Deterministic Local 768-dim EmbeddingProvider ────────────────────────────
// Used strictly inside packages/agent/eval/ when AGENT_EVAL_OFFLINE === 'true'.
// Produces unit-normalized, non-zero 768-dim semantic + subword vectors so real
// pgvector cosine similarity + tsvector BM25 RRF runs against PostgreSQL.

const SEMANTIC_CONCEPTS: Array<{ terms: string[]; dims: number[] }> = [
    {
        terms: [
            'postgres',
            'postgresql',
            'database',
            'db',
            'connection',
            'connections',
            'pool',
            'pgbouncer',
            'idle',
            'sql',
            'query',
            'lock',
        ],
        dims: [0, 1, 2, 3, 4, 5],
    },
    {
        terms: ['redis', 'cache', 'evict', 'eviction', 'hit', 'miss', 'flushdb', 'key', 'ttl'],
        dims: [10, 11, 12, 13, 14, 15],
    },
    {
        terms: [
            'traffic',
            'ddos',
            'flood',
            'overload',
            'rate',
            'limit',
            'nginx',
            'ingress',
            'request',
            'requests',
            'spike',
            'scale',
            'autoscale',
        ],
        dims: [20, 21, 22, 23, 24, 25],
    },
    {
        terms: [
            'disk',
            'space',
            'storage',
            'volume',
            'mount',
            'partition',
            'log',
            'truncate',
            'rotate',
            'filesystem',
            'df',
        ],
        dims: [30, 31, 32, 33, 34, 35],
    },
    {
        terms: [
            'cpu',
            'processor',
            'compute',
            'thread',
            'runaway',
            'loop',
            'top',
            'core',
            'utilization',
        ],
        dims: [40, 41, 42, 43, 44, 45],
    },
    {
        terms: ['memory', 'ram', 'oom', 'oomkilled', 'heap', 'swap', 'rss', 'leak', 'container'],
        dims: [50, 51, 52, 53, 54, 55],
    },
    {
        terms: [
            'ssl',
            'tls',
            'certificate',
            'cert',
            'expiry',
            'expiring',
            'https',
            'renew',
            'certbot',
            'acme',
        ],
        dims: [60, 61, 62, 63, 64, 65],
    },
    {
        terms: [
            'backup',
            'snapshot',
            'archive',
            'dump',
            'pg_dump',
            'restore',
            'recovery',
            'nightly',
            'cron',
            's3',
        ],
        dims: [70, 71, 72, 73, 74, 75],
    },
];

function fnv1aHash(str: string): number {
    let hash = 2166136261;
    for (let i = 0; i < str.length; i++) {
        hash ^= str.charCodeAt(i);
        hash = Math.imul(hash, 16777619);
    }
    return hash >>> 0;
}

export class LocalEvalEmbeddingProvider implements EmbeddingProvider {
    readonly dimensions = EMBEDDING_DIMENSIONS;

    async embedDocument(text: string): Promise<number[]> {
        return this.encode(text, 1.0);
    }

    async embedQuery(text: string): Promise<number[]> {
        return this.encode(text, 1.15);
    }

    private encode(text: string, conceptBoost: number): number[] {
        const vec = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
        const normalized = normalizeSearchText(text);
        const lower = normalized.toLowerCase();

        for (const concept of SEMANTIC_CONCEPTS) {
            let hits = 0;
            for (const term of concept.terms) {
                const re = new RegExp(`\\b${term}\\b`, 'i');
                if (re.test(lower)) {
                    hits += 1;
                }
            }
            if (hits > 0) {
                const weight = Math.log1p(hits) * conceptBoost;
                for (const dim of concept.dims) {
                    vec[dim] = (vec[dim] ?? 0) + weight;
                }
            }
        }

        const tokens = lower.split(/[^a-z0-9]+/).filter((t) => t.length >= 2);
        for (const token of tokens) {
            const dim = 100 + (fnv1aHash(token) % (EMBEDDING_DIMENSIONS - 100));
            const sign = (fnv1aHash(`sign:${token}`) & 1) === 0 ? 1 : -1;
            vec[dim] = (vec[dim] ?? 0) + 0.35 * sign;

            if (token.length >= 4) {
                for (let i = 0; i <= token.length - 3; i++) {
                    const tri = token.slice(i, i + 3);
                    const triDim = 100 + (fnv1aHash(`tri:${tri}`) % (EMBEDDING_DIMENSIONS - 100));
                    vec[triDim] = (vec[triDim] ?? 0) + 0.12;
                }
            }
        }

        let normSq = 0;
        for (const v of vec) {
            normSq += v * v;
        }
        if (normSq <= 1e-12) {
            vec[0] = 1;
            return vec;
        }

        const norm = Math.sqrt(normSq);
        return vec.map((v) => v / norm);
    }
}

const localEmbedder = new LocalEvalEmbeddingProvider();
let offlineAssetsReadyOrgId: string | null = null;

// ─── Eval Asset Provisioning ────────────────────────────────────────────────

export async function ensureOfflineEvalAssets(): Promise<string> {
    const evalOrg = await prisma.organization.upsert({
        where: { slug: EVAL_ORG_SLUG },
        update: {},
        create: {
            name: 'Vigil Eval Organization',
            slug: EVAL_ORG_SLUG,
            api_key: 'vgl_eval_dedicated_org_key_0000000000000001',
            invite_code: 'vigil_inv_eval_000000000001',
        },
    });

    const orgId = evalOrg.id;

    if (offlineAssetsReadyOrgId === orgId) {
        return orgId;
    }

    const existingTopologyCount = await prisma.topology.count({
        where: { org_id: orgId },
    });

    if (existingTopologyCount === 0) {
        const topologyPath = path.resolve(
            process.cwd(),
            'user-files',
            'topology',
            'topology.yaml'
        );
        const graph = parseTopology(topologyPath);

        for (const node of graph.services.values()) {
            await prisma.service.upsert({
                where: { org_id_name: { org_id: orgId, name: node.id } },
                update: { display_name: node.displayName },
                create: { name: node.id, display_name: node.displayName, org_id: orgId },
            });
        }

        for (const node of graph.services.values()) {
            for (const edge of node.dependsOn) {
                await prisma.topology.upsert({
                    where: {
                        org_id_upstream_service_downstream_service: {
                            org_id: orgId,
                            upstream_service: edge.serviceId,
                            downstream_service: node.id,
                        },
                    },
                    update: {
                        description:
                            edge.description ??
                            `Dependency: ${node.displayName} expects ${edge.serviceId} to be healthy.`,
                        display_name: node.displayName,
                    },
                    create: {
                        org_id: orgId,
                        upstream_service: edge.serviceId,
                        downstream_service: node.id,
                        description:
                            edge.description ??
                            `Dependency: ${node.displayName} expects ${edge.serviceId} to be healthy.`,
                        display_name: node.displayName,
                    },
                });
            }
        }
    }

    // Ensure all 8 runbooks exist with deterministic 768-dim pgvector embeddings + tsvector FTS
    const runbooks = loadRunbookFiles();
    await ingestRunbooks(runbooks, { orgId, embedder: localEmbedder });

    offlineAssetsReadyOrgId = orgId;
    return orgId;
}

// ─── Text & Markdown Helpers ────────────────────────────────────────────────

function normalizeSearchText(input: string): string {
    return input
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
        .replace(/[_-]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function extractAlertName(rawPayload: unknown): string {
    if (!rawPayload || typeof rawPayload !== 'object') return '';
    const payload = rawPayload as Record<string, unknown>;
    const labels =
        payload.labels && typeof payload.labels === 'object'
            ? (payload.labels as Record<string, unknown>)
            : undefined;
    const raw = payload.alertname ?? labels?.alertname;
    return typeof raw === 'string' ? raw : '';
}

function buildRetrievalQuery(
    rootCauseCandidate: Anomaly | null,
    timeline: Anomaly[]
): string {
    const terms: string[] = [];
    if (rootCauseCandidate) {
        terms.push(normalizeSearchText(rootCauseCandidate.service_name));
        terms.push(normalizeSearchText(rootCauseCandidate.metric_name));
        const alert = extractAlertName(rootCauseCandidate.raw_payload);
        if (alert) terms.push(normalizeSearchText(alert));
    }

    for (const anomaly of timeline) {
        terms.push(normalizeSearchText(anomaly.service_name));
        terms.push(normalizeSearchText(anomaly.metric_name));
        const alert = extractAlertName(anomaly.raw_payload);
        if (alert) terms.push(normalizeSearchText(alert));
    }

    return Array.from(new Set(terms.filter(Boolean))).join(' ');
}

interface MarkdownSection {
    heading: string;
    body: string;
    priority: number;
}

function classifySectionPriority(heading: string): number {
    const lower = heading.toLowerCase();
    if (/mitigation|resolution|immediate actions|remediation/.test(lower)) return 1;
    if (/triage|diagnosis|verification/.test(lower)) return 2;
    if (/prevention|long-term/.test(lower)) return 3;
    return 4;
}

function splitMarkdownSections(content: string): MarkdownSection[] {
    const lines = content.split('\n');
    const sections: MarkdownSection[] = [];
    let currentH2 = '';
    let currentHeading = '';
    let buffer: string[] = [];

    const flush = () => {
        if (buffer.length === 0) return;
        const heading = currentHeading || currentH2 || 'General';
        sections.push({
            heading,
            body: buffer.join('\n'),
            priority: classifySectionPriority(currentH2 || heading),
        });
        buffer = [];
    };

    for (const line of lines) {
        if (/^##\s+/.test(line)) {
            flush();
            currentH2 = line.replace(/^##\s+/, '').trim();
            currentHeading = currentH2;
        } else if (/^###\s+/.test(line)) {
            flush();
            currentHeading = line.replace(/^###\s+/, '').trim();
        } else {
            buffer.push(line);
        }
    }
    flush();

    return sections;
}

function extractCommandsFromBlock(lang: string, blockBody: string): string[] {
    const normalizedLang = lang.trim().toLowerCase();
    if (normalizedLang === 'sql') {
        const withoutComments = blockBody
            .split('\n')
            .filter((line) => !line.trim().startsWith('--'))
            .join(' ');
        return withoutComments
            .split(';')
            .map((stmt) => stmt.replace(/\s+/g, ' ').trim())
            .filter((stmt) => stmt.length > 0 && !stmt.includes('PID_HERE'))
            .map((stmt) => `${stmt};`);
    }

    const commands: string[] = [];
    const lines = blockBody.split('\n');
    for (const rawLine of lines) {
        const trimmed = rawLine.trim();
        if (!trimmed) continue;
        if (trimmed.startsWith('#') || trimmed.startsWith('//')) continue;
        if (/^(?:server|location\s+.*)\s*\{$/.test(trimmed) || trimmed === '}') continue;
        commands.push(trimmed);
    }
    return commands;
}

function extractPreventionItems(sectionBody: string): string[] {
    const items: string[] = [];
    for (const line of sectionBody.split('\n')) {
        const match = line.trim().match(/^(?:\d+\.|-)\s+(.+)$/);
        if (match && match[1]) {
            const cleaned = match[1].replace(/\*\*/g, '').replace(/`/g, '').trim();
            if (cleaned.length > 10) {
                items.push(cleaned);
            }
        }
    }
    return items;
}

export function extractFixStepsFromRunbooks(
    runbooks: RunbookSearchResult[],
    fallbackService: string | null
): string[] {
    const steps: string[] = [];
    const seen = new Set<string>();

    const addStep = (step: string) => {
        const trimmed = step.trim();
        if (!trimmed) return;
        const key = trimmed.toLowerCase();
        if (seen.has(key)) return;
        seen.add(key);
        steps.push(trimmed);
    };

    const primaryRunbook = runbooks[0];
    if (primaryRunbook) {
        const sections = splitMarkdownSections(primaryRunbook.content);
        const ordered = [...sections].sort((a, b) => a.priority - b.priority);

        // 1. Prioritize commands from Mitigation / Immediate Actions sections
        for (const sec of ordered.filter((s) => s.priority === 1)) {
            const codeRegex = /```([\w-]*)\n([\s\S]*?)```/g;
            let match: RegExpExecArray | null;
            while ((match = codeRegex.exec(sec.body)) !== null) {
                const cmds = extractCommandsFromBlock(match[1] ?? '', match[2] ?? '');
                for (const cmd of cmds) {
                    addStep(cmd);
                    if (steps.length >= 4) break;
                }
                if (steps.length >= 4) break;
            }
            if (steps.length >= 4) break;
        }

        // 2. Include a verification/triage command from Triage sections
        if (steps.length < 4) {
            for (const sec of ordered.filter((s) => s.priority === 2)) {
                const codeRegex = /```([\w-]*)\n([\s\S]*?)```/g;
                let match: RegExpExecArray | null;
                while ((match = codeRegex.exec(sec.body)) !== null) {
                    const cmds = extractCommandsFromBlock(match[1] ?? '', match[2] ?? '');
                    for (const cmd of cmds) {
                        addStep(cmd);
                        break;
                    }
                    if (steps.length >= 4) break;
                }
                if (steps.length >= 4) break;
            }
        }

        // 3. Fill remaining capacity (up to 5) from Prevention recommendations
        if (steps.length < 5) {
            for (const sec of ordered.filter((s) => s.priority === 3)) {
                const items = extractPreventionItems(sec.body);
                for (const item of items) {
                    addStep(item);
                    if (steps.length >= 5) break;
                }
                if (steps.length >= 5) break;
            }
        }
    }

    if (steps.length === 0) {
        const target = fallbackService ?? 'affected-service';
        addStep(`kubectl describe pod -l app=${target}`);
        addStep(`kubectl rollout restart deployment/${target}`);
    }

    return steps.slice(0, 5);
}

// ─── Offline Pipeline Execution ─────────────────────────────────────────────

export async function runOfflineIncidentAnalysis(incidentId: string): Promise<void> {
    const initialState: typeof AgentStateSchema.State = {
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

    // 1. Real load_node (Postgres anomalies, topology graph, started_at-anchored deploys, orgConfig)
    const loadUpdate = await load_node(initialState);
    const stateAfterLoad: typeof AgentStateSchema.State = {
        ...initialState,
        ...loadUpdate,
    };

    // 2. Real correlate_node (4-factor topological scoring + deploy correlation)
    const correlateUpdate = await correlate_node(stateAfterLoad);
    const stateAfterCorrelate: typeof AgentStateSchema.State = {
        ...stateAfterLoad,
        ...correlateUpdate,
    };

    const {
        orgConfig,
        topology,
        rawAnomalies,
        causalTimeline,
        rootCauseCandidate,
        confidence,
        scoringBreakdown,
        deployCorrelation,
    } = stateAfterCorrelate;

    const effectiveTimeline = causalTimeline.length > 0 ? causalTimeline : rawAnomalies;
    const blastRadius =
        topology && rootCauseCandidate
            ? topology.getBlastRadius(rootCauseCandidate.service_name)
            : [];

    // Build causal_chain edges along the unique ordered services in causalTimeline
    const orderedServices: string[] = [];
    for (const anomaly of causalTimeline) {
        if (!orderedServices.includes(anomaly.service_name)) {
            orderedServices.push(anomaly.service_name);
        }
    }
    const causalChain: Array<{ from: string; to: string; reason: string }> = [];
    if (topology && orderedServices.length > 1) {
        for (const upstream of orderedServices) {
            for (const downstream of orderedServices) {
                if (upstream === downstream) continue;
                if (topology.getDownstream(upstream).includes(downstream)) {
                    causalChain.push({
                        from: upstream,
                        to: downstream,
                        reason: `Topology dependency propagation (${upstream} -> ${downstream})`,
                    });
                }
            }
        }
    }

    // 3. Real queryRunbooks against PostgreSQL (pgvector + tsvector RRF hybrid search)
    let retrievedRunbooks: RunbookSearchResult[] = [];
    if (orgConfig?.orgId) {
        const incidentContext = buildRetrievalQuery(rootCauseCandidate, effectiveTimeline);
        if (incidentContext) {
            retrievedRunbooks = await queryRunbooks(incidentContext, {
                orgId: orgConfig.orgId,
                serviceName: rootCauseCandidate?.service_name,
                topK: 3,
                mode: 'hybrid',
                embedder: localEmbedder,
            });
            if (retrievedRunbooks.length === 0) {
                retrievedRunbooks = await queryRunbooks(incidentContext, {
                    orgId: orgConfig.orgId,
                    serviceName: rootCauseCandidate?.service_name,
                    topK: 3,
                    mode: 'keyword',
                });
            }
        }
    }

    // 4. Deterministic Q1–Q4 RCA Synthesis
    const affectedList = Array.from(new Set(effectiveTimeline.map((a) => a.service_name)));
    const timelineLines = effectiveTimeline.map(
        (a) =>
            `*${a.service_name}* (\`${a.metric_name}\`) at ${a.detected_at.toISOString()}`
    );
    const q1WhatBroke =
        `${affectedList.length} service(s) degraded: ${timelineLines.join('; ')}` +
        (blastRadius.length > 0 ? `. Blast radius: ${blastRadius.join(', ')}` : '');

    const topScore = scoringBreakdown?.candidates[0];
    const q2WhatCausedIt = rootCauseCandidate
        ? `Root cause: *${rootCauseCandidate.service_name}* (\`${rootCauseCandidate.metric_name}\`) at ${rootCauseCandidate.detected_at.toISOString()}. ` +
          `Confidence: *${confidence ?? 'LOW'}*` +
          (topScore
              ? ` (score=${topScore.total_score}/100: topo=${topScore.topological_depth_score}, for=${topScore.for_duration_score}, sev=${topScore.severity_score}, deploy=${topScore.deploy_proximity_score})`
              : '')
        : 'Root cause not identified.';

    const deployWindowMinutes = orgConfig?.deployWindowMinutes ?? 30;
    const q3DidWeCauseIt = deployCorrelation
        ? `[DEPLOY] ${deployCorrelation.replace(/\s+/g, ' ').trim()}`
        : `[NO DEPLOY] No deploy found within the ${deployWindowMinutes}-minute window`;

    const topRunbookTitle = retrievedRunbooks[0]?.title ?? null;
    const fixSteps = extractFixStepsFromRunbooks(
        retrievedRunbooks,
        rootCauseCandidate?.service_name ?? null
    );
    const q4Summary = topRunbookTitle
        ? `Runbook (${topRunbookTitle}): ${fixSteps.join(' | ')}`
        : fixSteps.join(' | ');

    const rcaSummary = [q1WhatBroke, q2WhatCausedIt, q3DidWeCauseIt, q4Summary]
        .filter(Boolean)
        .join(' | ');

    // 5. Persist results to Postgres Incident row (PENDING_REVIEW)
    await prisma.incident.update({
        where: { id: incidentId },
        data: {
            status: IncidentStatus.PENDING_REVIEW,
            rca_summary: rcaSummary,
            fix_steps: fixSteps,
            confidence: confidence ?? undefined,
            root_cause_service: rootCauseCandidate?.service_name ?? undefined,
            root_cause_metric: rootCauseCandidate
                ? ({
                      metric: rootCauseCandidate.metric_name,
                      at: rootCauseCandidate.detected_at.toISOString(),
                  } as Prisma.InputJsonValue)
                : undefined,
            scoring_breakdown: scoringBreakdown
                ? (scoringBreakdown as unknown as Prisma.InputJsonValue)
                : undefined,
            blast_radius: blastRadius,
            causal_chain: causalChain as unknown as Prisma.InputJsonValue,
        },
    });

    offlineLogger.info(
        {
            incidentId,
            rootCauseService: rootCauseCandidate?.service_name ?? null,
            confidence,
            runbookMatches: retrievedRunbooks.map((r) => ({
                externalId: r.externalId,
                rrfScore: r.rrfScore,
            })),
        },
        'offlineRunner: persisted deterministic RCA to Postgres'
    );
}

// ─── Offline Test Case Harness ──────────────────────────────────────────────

export async function runOfflineTestCase(testCase: TestCase): Promise<TestCaseResult> {
    const incidentId = uuidv4();
    const baselineTime = new Date();

    console.log(`\n--------------------------------------------------`);
    console.log(`[EVAL:OFFLINE] Starting Test Case: ${testCase.id} (${testCase.scenario})`);
    console.log(`[EVAL:OFFLINE] Description: ${testCase.description}`);

    const createdAnomalyIds: string[] = [];
    const createdDeployIds: string[] = [];

    try {
        const evalOrgId = await ensureOfflineEvalAssets();

        const uniqueServices = new Set<string>([
            ...testCase.anomalies.map((a) => a.service_name),
            ...testCase.deployments.map((d) => d.service_name),
        ]);

        const serviceIdMap = new Map<string, string>();
        for (const serviceName of uniqueServices) {
            const svc = await prisma.service.upsert({
                where: { org_id_name: { org_id: evalOrgId, name: serviceName } },
                update: {},
                create: {
                    name: serviceName,
                    display_name: serviceName
                        .replace(/[-_]/g, ' ')
                        .replace(/\b\w/g, (c) => c.toUpperCase()),
                    org_id: evalOrgId,
                },
            });
            serviceIdMap.set(serviceName, svc.id);
        }

        const affectedServicesList = [...new Set(testCase.anomalies.map((a) => a.service_name))];

        await prisma.incident.create({
            data: {
                id: incidentId,
                thread_id: incidentId,
                status: IncidentStatus.OPEN,
                org_id: evalOrgId,
                services_affected: affectedServicesList,
                started_at: baselineTime,
                updated_at: baselineTime,
            },
        });

        for (const dep of testCase.deployments) {
            const deployedAt = new Date(baselineTime.getTime() + dep.offset_seconds * 1000);
            const deployEvent = await prisma.deployEvent.create({
                data: {
                    service_name: dep.service_name,
                    pr_title: dep.pr_title,
                    branch: dep.branch,
                    author: dep.author,
                    commit_sha: dep.commit_sha,
                    files_changed: dep.files_changed as unknown as object,
                    deployed_at: deployedAt,
                    org_id: evalOrgId,
                },
            });
            createdDeployIds.push(deployEvent.id);
        }

        for (const anomaly of testCase.anomalies) {
            const detectedAt = new Date(baselineTime.getTime() + anomaly.offset_seconds * 1000);
            const rawPayloadWithTime = {
                ...anomaly.raw_payload,
                startsAt: detectedAt.toISOString(),
                labels: {
                    service: anomaly.service_name,
                    severity: anomaly.severity.toLowerCase(),
                    alertname: anomaly.raw_payload.alertname || anomaly.metric_name,
                },
            };

            const createdAnomaly = await prisma.anomaly.create({
                data: {
                    metric_name: anomaly.metric_name,
                    service_name: anomaly.service_name,
                    service_id: serviceIdMap.get(anomaly.service_name) ?? null,
                    severity: anomaly.severity as Severity,
                    detected_at: detectedAt,
                    raw_payload: rawPayloadWithTime as unknown as object,
                    incident_id: incidentId,
                    processed: false,
                    org_id: evalOrgId,
                },
            });
            createdAnomalyIds.push(createdAnomaly.id);
        }

        console.log(
            `[EVAL:OFFLINE] Provisioned ${createdAnomalyIds.length} anomalies and ${createdDeployIds.length} deployments (org=${EVAL_ORG_SLUG}).`
        );

        await runOfflineIncidentAnalysis(incidentId);

        const finishedIncident = await prisma.incident.findUnique({
            where: { id: incidentId },
        });

        if (!finishedIncident) {
            throw new Error(`Incident ${incidentId} was not found in DB after offline run.`);
        }

        const scores = scoreIncident(testCase.ground_truth, finishedIncident);

        console.log(`[EVAL:OFFLINE] Results for ${testCase.id}:`);
        console.log(
            `  - Root Cause Service: ${finishedIncident.root_cause_service} (Expected: ${testCase.ground_truth.root_cause_service}) -> ${scores.rootCauseCorrect ? '✅ PASS' : '❌ FAIL'}`
        );
        console.log(
            `  - Affected Services: [${finishedIncident.services_affected?.join(', ')}] -> ${scores.cascadeCompleteness * 100}% completeness`
        );
        console.log(
            `  - Confidence: ${finishedIncident.confidence} -> calibrated: ${scores.confidenceCalibrated ? '✅ YES' : '❌ NO'}`
        );
        console.log(`  - Fix Step Relevance: ${Math.round(scores.fixStepRelevance * 100)}%`);
        console.log(
            `  - Hallucination: ${scores.hallucinationDetected ? '❌ DETECTED' : '✅ NONE'}`
        );
        console.log(`  - Overall Weighted Score: ${scores.overallScore.toFixed(2)}`);

        return {
            testCaseId: testCase.id,
            scenario: testCase.scenario,
            description: testCase.description,
            success: scores.rootCauseCorrect && scores.overallScore >= 0.7,
            scores,
            actualRootCause: finishedIncident.root_cause_service ?? undefined,
            actualConfidence: finishedIncident.confidence ?? undefined,
            actualFixSteps: (finishedIncident.fix_steps as string[]) ?? undefined,
        };
    } catch (err: unknown) {
        console.error(`[EVAL:OFFLINE] Test Case ${testCase.id} failed with error:`, err);
        return {
            testCaseId: testCase.id,
            scenario: testCase.scenario,
            description: testCase.description,
            success: false,
            scores: {
                rootCauseCorrect: false,
                cascadeCompleteness: 0,
                confidenceCalibrated: false,
                fixStepRelevance: 0,
                hallucinationDetected: false,
                overallScore: 0,
            },
            error: err instanceof Error ? err.message : String(err),
        };
    } finally {
        console.log(`[EVAL:OFFLINE] Cleaning up database records for this run...`);
        try {
            if (createdAnomalyIds.length > 0) {
                await prisma.anomaly.deleteMany({
                    where: { id: { in: createdAnomalyIds } },
                });
            }
            if (createdDeployIds.length > 0) {
                await prisma.deployEvent.deleteMany({
                    where: { id: { in: createdDeployIds } },
                });
            }
            await prisma.incident.deleteMany({
                where: { id: incidentId },
            });
            console.log(`[EVAL:OFFLINE] Cleanup completed.`);
        } catch (cleanupErr) {
            console.error(`[EVAL:OFFLINE] DB Cleanup failed:`, cleanupErr);
        }
    }
}
