import * as path from 'node:path';
import { prisma } from '../prisma.js';
import { runIncidentAnalysis } from '../graph.js';
import { Severity, IncidentStatus } from '@prisma/client';
import { scoreIncident, GroundTruth, ScoreResult } from './scorer.js';
import { v4 as uuidv4 } from 'uuid';
import { encryptSecret } from '../../shared/crypto.js';
import { parseTopology } from '../../shared/topology/parser.js';
import { GeminiEmbeddingProvider, ingestRunbooks } from '../runbooks/search.js';
import { loadRunbookFiles } from '../runbooks/seed.js';

export interface AnomalyInput {
    metric_name: string;
    service_name: string;
    severity: 'CRITICAL' | 'WARNING' | 'INFO';
    offset_seconds: number;
    raw_payload: Record<string, unknown>;
}

export interface DeploymentInput {
    service_name: string;
    pr_title: string;
    branch: string;
    author: string;
    commit_sha: string;
    files_changed: string[];
    offset_seconds: number;
}

export interface TestCase {
    id: string;
    scenario: string;
    description: string;
    anomalies: AnomalyInput[];
    deployments: DeploymentInput[];
    ground_truth: GroundTruth;
}

export interface TestCaseResult {
    testCaseId: string;
    scenario: string;
    description: string;
    success: boolean;
    scores: ScoreResult;
    error?: string;
    actualRootCause?: string;
    actualConfidence?: string;
    actualFixSteps?: string[];
}

const EVAL_ORG_SLUG = 'vigil-eval';

async function ensureEvalOrgAndAssets(): Promise<string> {
    const isOffline = process.env.AGENT_EVAL_OFFLINE === 'true';
    const rawGeminiKey = process.env.GEMINI_API_KEY?.trim() || '';
    const encryptedGeminiKey =
        !isOffline && rawGeminiKey ? encryptSecret(rawGeminiKey) : undefined;

    const evalOrg = await prisma.organization.upsert({
        where: { slug: EVAL_ORG_SLUG },
        update: {
            ...(encryptedGeminiKey !== undefined ? { gemini_api_key: encryptedGeminiKey } : {}),
        },
        create: {
            name: 'Vigil Eval Organization',
            slug: EVAL_ORG_SLUG,
            api_key: 'vgl_eval_dedicated_org_key_0000000000000001',
            invite_code: 'vigil_inv_eval_000000000001',
            ...(encryptedGeminiKey !== undefined ? { gemini_api_key: encryptedGeminiKey } : {}),
        },
    });

    const orgId = evalOrg.id;

    // Seed topology edges from user-files/topology/topology.yaml if absent for vigil-eval
    const existingTopologyCount = await prisma.topology.count({
        where: { org_id: orgId },
    });

    if (existingTopologyCount === 0) {
        const topologyPath = path.resolve(process.cwd(), 'user-files', 'topology', 'topology.yaml');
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

    // Seed runbooks from user-files/runbooks/*.md if absent for vigil-eval
    const existingRunbookCount = await prisma.runbook.count({
        where: { org_id: orgId },
    });

    if (existingRunbookCount === 0) {
        const runbooks = loadRunbookFiles();
        if (!isOffline && rawGeminiKey) {
            const embedder = new GeminiEmbeddingProvider(rawGeminiKey);
            await ingestRunbooks(runbooks, { orgId, embedder });
        } else {
            for (const rb of runbooks) {
                await prisma.runbook.upsert({
                    where: {
                        org_id_external_id: {
                            org_id: orgId,
                            external_id: rb.externalId,
                        },
                    },
                    update: {
                        title: rb.title,
                        service_name: rb.serviceName ?? null,
                        file_path: rb.filePath ?? null,
                        content: rb.content,
                    },
                    create: {
                        org_id: orgId,
                        external_id: rb.externalId,
                        title: rb.title,
                        service_name: rb.serviceName ?? null,
                        file_path: rb.filePath ?? null,
                        content: rb.content,
                    },
                });
            }
        }
    }

    return orgId;
}

/**
 * Runs a single test case by inserting mocks, executing the agent, scoring, and cleaning up.
 */
export async function runTestCase(testCase: TestCase): Promise<TestCaseResult> {
    const incidentId = uuidv4();
    const baselineTime = new Date();

    console.log(`\n--------------------------------------------------`);
    console.log(`[EVAL] Starting Test Case: ${testCase.id} (${testCase.scenario})`);
    console.log(`[EVAL] Description: ${testCase.description}`);

    const createdAnomalyIds: string[] = [];
    const createdDeployIds: string[] = [];

    try {
        const evalOrgId = await ensureEvalOrgAndAssets();

        // 1. Ensure all services referenced in test case exist in DB for evalOrgId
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

        // 2. Create the Incident row scoped to evalOrgId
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

        // 3. Create Deployments relative to baselineTime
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

        // 4. Create Anomalies relative to baselineTime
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
            `[EVAL] Provisioned ${createdAnomalyIds.length} anomalies and ${createdDeployIds.length} deployments (org=${EVAL_ORG_SLUG}).`
        );

        // 5. Run the Agent Graph
        await runIncidentAnalysis(incidentId);

        // 6. Query the resulting Incident
        const finishedIncident = await prisma.incident.findUnique({
            where: { id: incidentId },
        });

        if (!finishedIncident) {
            throw new Error(`Incident ${incidentId} was not found in DB after run.`);
        }

        // 7. Score the results
        const scores = scoreIncident(testCase.ground_truth, finishedIncident);

        console.log(`[EVAL] Results for ${testCase.id}:`);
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
            success: scores.rootCauseCorrect && scores.overallScore >= 0.70,
            scores,
            actualRootCause: finishedIncident.root_cause_service ?? undefined,
            actualConfidence: finishedIncident.confidence ?? undefined,
            actualFixSteps: (finishedIncident.fix_steps as string[]) ?? undefined,
        };
    } catch (err: unknown) {
        console.error(`[EVAL] Test Case ${testCase.id} failed with error:`, err);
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
        // 8. DB Cleanup to maintain isolation
        console.log(`[EVAL] Cleaning up database records for this run...`);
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
            console.log(`[EVAL] Cleanup completed.`);
        } catch (cleanupErr) {
            console.error(`[EVAL] DB Cleanup failed:`, cleanupErr);
        }
    }
}
