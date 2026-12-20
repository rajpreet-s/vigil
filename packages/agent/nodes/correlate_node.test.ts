import { describe, it, expect } from "vitest";
import {
    buildCausalTimeline,
    buildCausalTimelineWithoutTopology,
    pickRootCause,
    buildDeployCorrelation,
    parseForDurationSeconds,
    correlate_node,
} from "./correlate_node.js";
import { TopologyGraphImpl } from "../../shared/topology/graph.js";
import type { ServiceNode } from "../../shared/topology/types.js";
import type { Anomaly, DeployEvent } from "@prisma/client";
import type { AgentStateSchema } from "../agentStateSchema.js";

// ─── Test helpers ─────────────────────────────────────────────────────────────

/**
 * Builds a TopologyGraphImpl from a compact edge list.
 * edges: [caller, callee] — "caller depends on callee"
 */
function makeGraph(edges: [string, string][]): TopologyGraphImpl {
    const services = new Map<string, ServiceNode>();

    const getOrCreate = (id: string): ServiceNode => {
        if (!services.has(id)) {
            services.set(id, {
                id,
                displayName: id,
                dependsOn: [],
                dependents: [],
                prometheusLabels: {},
            });
        }
        return services.get(id)!;
    };

    for (const [caller, callee] of edges) {
        const callerNode = getOrCreate(caller);
        const calleeNode = getOrCreate(callee);
        callerNode.dependsOn.push({ serviceId: callee });
        calleeNode.dependents.push(caller);
    }

    return new TopologyGraphImpl(services);
}

/** Minimal valid Anomaly stub. */
function anomaly(
    service: string,
    detectedAt: Date,
    overrides: Partial<Anomaly> = {}
): Anomaly {
    return {
        id: `${service}-${detectedAt.getTime()}`,
        metric_name: "error_rate",
        service_name: service,
        severity: "WARNING",
        detected_at: detectedAt,
        raw_payload: {},
        incident_id: "inc-1",
        processed: false,
        ...overrides,
    } as unknown as Anomaly;
}

const T0 = new Date("2024-01-01T10:00:00Z");
const T1 = new Date("2024-01-01T10:01:00Z");
const T2 = new Date("2024-01-01T10:02:00Z");
const T3 = new Date("2024-01-01T10:03:00Z");

// ─── parseForDurationSeconds ──────────────────────────────────────────────────

describe("parseForDurationSeconds", () => {
    it("parses numeric for_seconds and Prometheus duration strings", () => {
        expect(parseForDurationSeconds({ for_seconds: 120 })).toBe(120);
        expect(parseForDurationSeconds({ for: "30s" })).toBe(30);
        expect(parseForDurationSeconds({ for: "5m" })).toBe(300);
        expect(parseForDurationSeconds({ for: "1h30m" })).toBe(5400);
        expect(parseForDurationSeconds({ for: "500ms" })).toBe(0.5);
        expect(parseForDurationSeconds({ labels: { for: "2m30s" } })).toBe(150);
        expect(parseForDurationSeconds({ annotations: { for: "10m" } })).toBe(600);
    });

    it("returns 0 for missing or invalid durations", () => {
        expect(parseForDurationSeconds(null)).toBe(0);
        expect(parseForDurationSeconds({})).toBe(0);
        expect(parseForDurationSeconds({ for: "invalid" })).toBe(0);
        expect(parseForDurationSeconds({ for_seconds: -5 })).toBe(0);
    });
});

// ─── buildCausalTimeline ──────────────────────────────────────────────────────

describe("buildCausalTimeline", () => {
    it("returns empty array when rawAnomalies is empty", () => {
        const graph = makeGraph([["nginx", "api"], ["api", "postgres"]]);
        expect(buildCausalTimeline([], graph)).toEqual([]);
    });

    it("keeps all anomalies forming a single connected chain, sorted oldest first", () => {
        const graph = makeGraph([["nginx", "api"], ["api", "postgres"]]);

        const raw = [
            anomaly("nginx", T2),
            anomaly("api", T1),
            anomaly("postgres", T0),
        ];

        const result = buildCausalTimeline(raw, graph);
        expect(result.map((a) => a.service_name)).toEqual(["postgres", "api", "nginx"]);
    });

    it("drops an anomaly that has no edge to any other anomalous service", () => {
        const graph = makeGraph([
            ["nginx", "api"],
            ["api", "postgres"],
            ["background_job", "some_queue"],
        ]);

        const raw = [
            anomaly("nginx", T1),
            anomaly("api", T0),
            anomaly("background_job", T0),
        ];

        const result = buildCausalTimeline(raw, graph);
        const services = result.map((a) => a.service_name);

        expect(services).toContain("nginx");
        expect(services).toContain("api");
        expect(services).not.toContain("background_job");
    });

    it("sorts survivors by detected_at ascending", () => {
        const graph = makeGraph([["nginx", "api"], ["api", "postgres"]]);
        const raw = [anomaly("nginx", T3), anomaly("postgres", T0), anomaly("api", T2)];

        const result = buildCausalTimeline(raw, graph);
        const times = result.map((a) => a.detected_at.getTime());
        expect(times).toEqual([...times].sort((a, b) => a - b));
    });

    it("handles diamond dependency without duplicates", () => {
        const graph = makeGraph([
            ["nginx", "api-a"],
            ["nginx", "api-b"],
            ["api-a", "postgres"],
            ["api-b", "postgres"],
        ]);

        const raw = [
            anomaly("nginx", T2),
            anomaly("api-a", T1),
            anomaly("api-b", T1),
            anomaly("postgres", T0),
        ];

        const result = buildCausalTimeline(raw, graph);
        expect(result.map((a) => a.service_name).sort()).toEqual(
            ["api-a", "api-b", "nginx", "postgres"]
        );
    });

    it("returns empty when only one anomaly exists (no neighbours to connect to)", () => {
        const graph = makeGraph([]);
        expect(buildCausalTimeline([anomaly("orphan", T0)], graph)).toEqual([]);
    });

    it("keeps a service with no upstream when its downstream is anomalous", () => {
        const graph = makeGraph([["api", "postgres"]]);
        const raw = [anomaly("postgres", T0), anomaly("api", T1)];

        const result = buildCausalTimeline(raw, graph);
        expect(result.map((a) => a.service_name)).toContain("postgres");
        expect(result.map((a) => a.service_name)).toContain("api");
    });

    it("keeps multi-hop anomalies connected even when intermediate service does not alert", () => {
        const graph = makeGraph([["nginx", "api"], ["api", "postgres"]]);
        const raw = [anomaly("nginx", T2), anomaly("postgres", T0)];

        const result = buildCausalTimeline(raw, graph);
        expect(result.map((a) => a.service_name)).toEqual(["postgres", "nginx"]);
    });
});

// ─── buildCausalTimelineWithoutTopology ──────────────────────────────────────

describe("buildCausalTimelineWithoutTopology", () => {
    it("returns all anomalies sorted by detected_at ascending", () => {
        const raw = [anomaly("nginx", T2), anomaly("postgres", T0), anomaly("api", T1)];
        const result = buildCausalTimelineWithoutTopology(raw);
        expect(result.map((a) => a.service_name)).toEqual(["postgres", "api", "nginx"]);
    });

    it("does not drop any anomalies, even isolated ones", () => {
        const raw = [
            anomaly("nginx", T1),
            anomaly("background_job", T0),
        ];
        const result = buildCausalTimelineWithoutTopology(raw);
        expect(result).toHaveLength(2);
    });

    it("returns empty array when rawAnomalies is empty", () => {
        expect(buildCausalTimelineWithoutTopology([])).toEqual([]);
    });

    it("does not mutate the original array", () => {
        const raw = [anomaly("nginx", T2), anomaly("api", T0)];
        const copy = [...raw];
        buildCausalTimelineWithoutTopology(raw);
        expect(raw.map((a) => a.service_name)).toEqual(copy.map((a) => a.service_name));
    });
});

// ─── pickRootCause ────────────────────────────────────────────────────────────

describe("pickRootCause", () => {
    const graph = makeGraph([["nginx", "api"], ["api", "postgres"]]);

    it("returns null candidate, LOW confidence, and empty breakdown when rawAnomalies is empty", () => {
        const result = pickRootCause([], [], graph);
        expect(result.candidate).toBeNull();
        expect(result.confidence).toBe("LOW");
        expect(result.scoringBreakdown.algorithm).toBe("topological-weighted-v1");
        expect(result.scoringBreakdown.selected_service).toBeNull();
        expect(result.scoringBreakdown.candidates).toEqual([]);
    });

    it("returns the single anomaly as candidate with MEDIUM confidence", () => {
        const single = anomaly("postgres", T0);
        const result = pickRootCause([single], [single], graph);
        expect(result.candidate?.service_name).toBe("postgres");
        expect(result.confidence).toBe("MEDIUM");
        expect(result.scoringBreakdown.selected_service).toBe("postgres");
        expect(result.scoringBreakdown.candidates).toHaveLength(1);
    });

    it("returns earliest anomaly with LOW confidence when no topology", () => {
        const raw = [anomaly("nginx", T2), anomaly("api", T1), anomaly("postgres", T0)];
        const result = pickRootCause(raw, raw, null);
        expect(result.candidate?.service_name).toBe("postgres");
        expect(result.confidence).toBe("LOW");
        expect(result.scoringBreakdown.candidates.every((c) => c.topological_depth_score === 0)).toBe(true);
    });

    it("returns earliest raw anomaly with MEDIUM confidence when timeline is empty but topology exists", () => {
        const raw = [anomaly("svc-a", T1), anomaly("svc-b", T0)];
        const emptyTimeline: Anomaly[] = [];
        const result = pickRootCause(emptyTimeline, raw, graph);
        expect(result.candidate?.service_name).toBe("svc-b");
        expect(result.confidence).toBe("MEDIUM");
    });

    it("returns HIGH confidence when candidate has no anomalous upstream", () => {
        const raw = [
            anomaly("nginx", T2),
            anomaly("api", T1),
            anomaly("postgres", T0),
        ];
        const timeline = buildCausalTimeline(raw, graph);
        const result = pickRootCause(timeline, raw, graph);

        expect(result.candidate?.service_name).toBe("postgres");
        expect(result.confidence).toBe("HIGH");
        expect(result.scoringBreakdown.selected_service).toBe("postgres");
    });

    it("selects upstream-most anomalous node with HIGH confidence even if downstream fired earlier", () => {
        // api fires at T0, but postgres (its upstream) is also anomalous at T1.
        // R4 topological depth scoring picks postgres (0 anomalous upstreams) with HIGH confidence.
        const raw = [
            anomaly("api", T0),
            anomaly("postgres", T1),
            anomaly("nginx", T2),
        ];
        const timeline = buildCausalTimeline(raw, graph);
        const result = pickRootCause(timeline, raw, graph);

        expect(result.candidate?.service_name).toBe("postgres");
        expect(result.confidence).toBe("HIGH");
        expect(result.scoringBreakdown.candidates[0]?.anomalous_upstream_count).toBe(0);
        expect(result.scoringBreakdown.candidates[0]?.topological_depth_score).toBe(40);
    });

    it("ranks upstream DAG anomaly with longer for: duration ahead of earlier downstream symptom and returns exact scoringBreakdown", () => {
        // Downstream nginx fires at T0 with for: 0s, WARNING
        // Upstream postgres fires at T2 (2 min later) with for: 5m (effective onset T0 - 3m), CRITICAL
        // Plus recent deploy on postgres 10m before T2.
        const deployTime = new Date(T2.getTime() - 10 * 60 * 1000);
        const raw = [
            anomaly("nginx", T0, {
                severity: "WARNING" as unknown as Anomaly["severity"],
                raw_payload: { for: "0s" } as unknown as Anomaly["raw_payload"],
            }),
            anomaly("api", T1, {
                severity: "WARNING" as unknown as Anomaly["severity"],
                raw_payload: { for: "30s" } as unknown as Anomaly["raw_payload"],
            }),
            anomaly("postgres", T2, {
                severity: "CRITICAL" as unknown as Anomaly["severity"],
                raw_payload: { for: "5m" } as unknown as Anomaly["raw_payload"],
            }),
        ];
        const deps = [deploy("postgres", deployTime)];
        const timeline = buildCausalTimeline(raw, graph);
        const result = pickRootCause(timeline, raw, graph, deps, 30);

        expect(result.candidate?.service_name).toBe("postgres");
        expect(result.confidence).toBe("HIGH");

        const { scoringBreakdown } = result;
        expect(scoringBreakdown.algorithm).toBe("topological-weighted-v1");
        expect(scoringBreakdown.selected_service).toBe("postgres");
        expect(scoringBreakdown.weights).toEqual({
            topological_depth: 40,
            for_duration: 25,
            severity: 20,
            deploy_proximity: 15,
        });

        const pgScore = scoringBreakdown.candidates.find((c) => c.service_name === "postgres")!;
        const nginxScore = scoringBreakdown.candidates.find((c) => c.service_name === "nginx")!;

        expect(pgScore.for_duration_seconds).toBe(300);
        expect(pgScore.topological_depth_score).toBe(40); // 30 + 2*5
        expect(pgScore.for_duration_score).toBe(25); // 15 (5m sustained) + 10 (earliest effective onset)
        expect(pgScore.severity_score).toBe(20); // CRITICAL
        expect(pgScore.deploy_proximity_score).toBe(12.5); // 15 * (1 - 0.5 * (10/30))
        expect(pgScore.total_score).toBe(97.5);

        expect(nginxScore.topological_depth_score).toBe(0); // 2 anomalous upstreams
        expect(nginxScore.severity_score).toBe(12); // WARNING
        expect(nginxScore.deploy_proximity_score).toBe(0);
        expect(pgScore.total_score).toBeGreaterThan(nginxScore.total_score);

        for (const c of scoringBreakdown.candidates) {
            expect(c.topological_depth_score).toBeGreaterThanOrEqual(0);
            expect(c.topological_depth_score).toBeLessThanOrEqual(40);
            expect(c.for_duration_score).toBeGreaterThanOrEqual(0);
            expect(c.for_duration_score).toBeLessThanOrEqual(25);
            expect(c.severity_score).toBeGreaterThanOrEqual(0);
            expect(c.severity_score).toBeLessThanOrEqual(20);
            expect(c.deploy_proximity_score).toBeGreaterThanOrEqual(0);
            expect(c.deploy_proximity_score).toBeLessThanOrEqual(15);
            expect(c.total_score).toBeGreaterThanOrEqual(0);
            expect(c.total_score).toBeLessThanOrEqual(100);
        }
    });

    it("correlate_node returns scoringBreakdown in state", async () => {
        const raw = [
            anomaly("nginx", T2),
            anomaly("postgres", T0, { severity: "CRITICAL" as unknown as Anomaly["severity"] }),
        ];
        const output = await correlate_node({
            incidentId: "inc-test",
            incidentStartedAt: T0,
            status: "running",
            failureReason: null,
            messages: [],
            rawAnomalies: raw,
            topology: graph,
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
            orgConfig: { orgId: "org-1", deployWindowMinutes: 30 },
        } as unknown as typeof AgentStateSchema.State);

        expect(output.rootCauseCandidate?.service_name).toBe("postgres");
        expect(output.confidence).toBe("HIGH");
        expect(output.scoringBreakdown?.selected_service).toBe("postgres");
        expect(output.scoringBreakdown?.candidates).toHaveLength(2);
    });
});

// ─── buildDeployCorrelation ───────────────────────────────────────────────────

/** Minimal DeployEvent stub. */
function deploy(
    service: string,
    deployedAt: Date,
    overrides: Partial<DeployEvent> = {}
): DeployEvent {
    return {
        id: `deploy-${service}-${deployedAt.getTime()}`,
        service_name: service,
        pr_title: "fix: patch critical bug",
        branch: "main",
        author: "dev",
        commit_sha: "abc123",
        files_changed: JSON.stringify(["src/index.ts"]),
        deployed_at: deployedAt,
        ...overrides,
    } as unknown as DeployEvent;
}

describe("buildDeployCorrelation", () => {
    it("returns null when recentDeployments is empty", () => {
        expect(buildDeployCorrelation([anomaly("api", T2)], [])).toBeNull();
    });

    it("returns null when deploy is 31 minutes before anomaly (outside window)", () => {
        const deployTime = new Date(T2.getTime() - 31 * 60 * 1000);
        expect(buildDeployCorrelation(
            [anomaly("api", T2)],
            [deploy("api", deployTime)]
        )).toBeNull();
    });

    it("returns null when deploy happened after the anomaly", () => {
        const deployTime = new Date(T2.getTime() + 5 * 60 * 1000);
        expect(buildDeployCorrelation(
            [anomaly("api", T2)],
            [deploy("api", deployTime)]
        )).toBeNull();
    });

    it("returns null when deploy service does not match anomaly service", () => {
        expect(buildDeployCorrelation(
            [anomaly("nginx", T2)],
            [deploy("api", T1)]
        )).toBeNull();
    });

    it("returns a non-null string when deploy is inside the 30-minute window", () => {
        const deployTime = new Date(T2.getTime() - 5 * 60 * 1000);
        const result = buildDeployCorrelation(
            [anomaly("api", T2)],
            [deploy("api", deployTime)]
        );
        expect(result).not.toBeNull();
    });

    it("includes service, PR title, author, commit SHA, and lag in the output", () => {
        const deployTime = new Date(T2.getTime() - 8 * 60 * 1000);
        const result = buildDeployCorrelation(
            [anomaly("api", T2)],
            [deploy("api", deployTime, {
                pr_title: "feat: new endpoint",
                author: "Rajpreet Singh",
                commit_sha: "deadbeef",
            })]
        )!;

        expect(result).toContain("api");
        expect(result).toContain("feat: new endpoint");
        expect(result).toContain("Rajpreet Singh");
        expect(result).toContain("deadbeef");
        expect(result).toContain("8m 0s after deploy");
    });

    it("formats a sub-minute lag as seconds only", () => {
        const deployTime = new Date(T2.getTime() - 45 * 1000);
        const result = buildDeployCorrelation(
            [anomaly("api", T2)],
            [deploy("api", deployTime)]
        )!;
        expect(result).toContain("45s after deploy");
    });

    it("handles files_changed already parsed as a real array (not a JSON string)", () => {
        const deployTime = new Date(T2.getTime() - 5 * 60 * 1000);
        const result = buildDeployCorrelation(
            [anomaly("api", T2)],
            [deploy("api", deployTime, {
                files_changed: ["src/server.ts", "src/db.ts"] as unknown as string,
            })]
        )!;
        expect(result).toContain("src/server.ts");
        expect(result).toContain("src/db.ts");
    });

    it("produces one correlation block per matching deploy across multiple services", () => {
        const raw = [anomaly("api", T1), anomaly("nginx", T2)];
        const deps = [
            deploy("api", new Date(T1.getTime() - 10 * 60 * 1000), { pr_title: "fix: api patch" }),
            deploy("nginx", new Date(T2.getTime() - 20 * 60 * 1000), { pr_title: "fix: nginx config" }),
        ];

        const result = buildDeployCorrelation(raw, deps)!;
        expect(result).toContain("fix: api patch");
        expect(result).toContain("fix: nginx config");
        expect(result.split("[DEPLOY CORRELATION]").length - 1).toBe(2);
    });

    it("accepts a deploy at exactly the 30-minute boundary", () => {
        const deployTime = new Date(T2.getTime() - 30 * 60 * 1000);
        const result = buildDeployCorrelation(
            [anomaly("api", T2)],
            [deploy("api", deployTime)]
        );
        expect(result).not.toBeNull();
    });

    it("respects custom lookback window (e.g. 15 minutes)", () => {
        const deploy20MinAgo = new Date(T2.getTime() - 20 * 60 * 1000);
        expect(buildDeployCorrelation([anomaly("api", T2)], [deploy("api", deploy20MinAgo)], 30)).not.toBeNull();
        expect(buildDeployCorrelation([anomaly("api", T2)], [deploy("api", deploy20MinAgo)], 15)).toBeNull();
    });

    it("respects extended custom lookback window (e.g. 60 minutes)", () => {
        const deploy45MinAgo = new Date(T2.getTime() - 45 * 60 * 1000);
        expect(buildDeployCorrelation([anomaly("api", T2)], [deploy("api", deploy45MinAgo)], 30)).toBeNull();
        expect(buildDeployCorrelation([anomaly("api", T2)], [deploy("api", deploy45MinAgo)], 60)).not.toBeNull();
    });
});
