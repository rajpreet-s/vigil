import { AgentStateSchema } from '../agentStateSchema.js';
import { logger } from '../../shared/index.js';
import { Anomaly, DeployEvent } from '@prisma/client';
import { TopologyGraph } from '../../shared/topology/types.js';
import type {
    RootCauseCandidateScore,
    RootCauseScoringBreakdown,
} from '../../shared/types.js';

const nodeLogger = logger.child({ context: 'correlate_node' });

const SCORING_WEIGHTS = {
    topological_depth: 40,
    for_duration: 25,
    severity: 20,
    deploy_proximity: 15,
} as const;

const DURATION_UNIT_SECONDS: Record<string, number> = {
    ms: 0.001,
    s: 1,
    m: 60,
    h: 3600,
    d: 86400,
    w: 604800,
    y: 31536000,
};

// ─── Pure helpers (exported for unit tests) ───────────────────────────────────

/**
 * Parses Prometheus `for:` duration strings or numeric `for_seconds` from raw_payload.
 * Supports "30s", "5m", "1h30m", "500ms", numeric seconds, etc. Defaults to 0.
 */
export function parseForDurationSeconds(rawPayload: unknown): number {
    if (!rawPayload || typeof rawPayload !== 'object') {
        return 0;
    }

    const payload = rawPayload as Record<string, unknown>;
    const labels =
        payload.labels && typeof payload.labels === 'object'
            ? (payload.labels as Record<string, unknown>)
            : undefined;
    const annotations =
        payload.annotations && typeof payload.annotations === 'object'
            ? (payload.annotations as Record<string, unknown>)
            : undefined;

    const candidates: unknown[] = [
        payload.for_seconds,
        payload.for,
        labels?.for,
        annotations?.for,
    ];

    for (const rawVal of candidates) {
        const parsed = parseDurationValue(rawVal);
        if (parsed !== null) {
            return parsed;
        }
    }

    return 0;
}

function parseDurationValue(val: unknown): number | null {
    if (typeof val === 'number') {
        return Number.isFinite(val) && val >= 0 ? val : null;
    }
    if (typeof val !== 'string') {
        return null;
    }

    const trimmed = val.trim().toLowerCase();
    if (!trimmed) {
        return null;
    }

    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
        const num = Number(trimmed);
        return Number.isFinite(num) && num >= 0 ? num : null;
    }

    const fullDurationRegex = /^(?:\d+(?:\.\d+)?(?:ms|s|m|h|d|w|y))+$/;
    if (!fullDurationRegex.test(trimmed)) {
        return null;
    }

    const tokenRegex = /(\d+(?:\.\d+)?)(ms|s|m|h|d|w|y)/g;
    let totalSeconds = 0;
    let match: RegExpExecArray | null;
    while ((match = tokenRegex.exec(trimmed)) !== null) {
        const qty = Number(match[1]);
        const unit = match[2];
        const multiplier = DURATION_UNIT_SECONDS[unit];
        if (!Number.isFinite(qty) || multiplier === undefined) {
            return null;
        }
        totalSeconds += qty * multiplier;
    }

    return Math.max(0, totalSeconds);
}

/**
 * Topology-aware timeline.
 *
 * Filters rawAnomalies to only those whose service shares at least one
 * topology edge with another anomalous service, then sorts by detected_at asc.
 * Isolated anomalies (no anomalous neighbour in the graph) are dropped —
 * they fired by coincidence with no dependency path to the incident.
 */
export function buildCausalTimeline(rawAnomalies: Anomaly[], topology: TopologyGraph): Anomaly[] {
    const anomalousServices = new Set<string>(rawAnomalies.map((a) => a.service_name));

    const connected = rawAnomalies.filter((anomaly) => {
        const hasAnomalousUpstream = topology
            .getUpstream(anomaly.service_name)
            .some((s) => anomalousServices.has(s));

        const hasAnomalousDownstream = topology
            .getDownstream(anomaly.service_name)
            .some((s) => anomalousServices.has(s));

        if (hasAnomalousUpstream || hasAnomalousDownstream) {
            return true;
        }

        for (const otherService of anomalousServices) {
            if (otherService === anomaly.service_name) continue;

            if (
                topology.isUpstreamOf(otherService, anomaly.service_name) ||
                topology.isUpstreamOf(anomaly.service_name, otherService) ||
                (topology.areConnected && topology.areConnected(anomaly.service_name, otherService, 3))
            ) {
                return true;
            }
        }

        return false;
    });

    return connected.sort((a, b) => a.detected_at.getTime() - b.detected_at.getTime());
}

/**
 * Topology-free timeline.
 *
 * Used when no topology graph is available. Includes all raw anomalies sorted by time.
 */
export function buildCausalTimelineWithoutTopology(rawAnomalies: Anomaly[]): Anomaly[] {
    return [...rawAnomalies].sort((a, b) => a.detected_at.getTime() - b.detected_at.getTime());
}

function scoreSeverity(severity: unknown): number {
    switch (String(severity ?? '').toUpperCase()) {
        case 'CRITICAL':
            return 20;
        case 'WARNING':
            return 12;
        case 'INFO':
            return 5;
        default:
            return 12;
    }
}

function round2(n: number): number {
    return Math.round(n * 100) / 100;
}

/**
 * 4-factor topological root-cause scoring:
 *   1. topological_depth_score (0..40)
 *   2. for_duration_score      (0..25)
 *   3. severity_score          (0..20)
 *   4. deploy_proximity_score  (0..15)
 */
export function pickRootCause(
    causalTimeline: Anomaly[],
    rawAnomalies: Anomaly[],
    topology: TopologyGraph | null,
    recentDeployments: DeployEvent[] = [],
    deployWindowMinutes: number = 30
): {
    candidate: Anomaly | null;
    confidence: 'HIGH' | 'MEDIUM' | 'LOW';
    scoringBreakdown: RootCauseScoringBreakdown;
} {
    if (rawAnomalies.length === 0) {
        return {
            candidate: null,
            confidence: 'LOW',
            scoringBreakdown: {
                algorithm: 'topological-weighted-v1',
                selected_service: null,
                confidence: 'LOW',
                weights: { ...SCORING_WEIGHTS },
                candidates: [],
            },
        };
    }

    const useTopologyTimeline = Boolean(topology && causalTimeline.length > 0);
    const candidatePool = useTopologyTimeline ? causalTimeline : rawAnomalies;
    const poolServices = new Set<string>(candidatePool.map((a) => a.service_name));

    const windowMs = Math.max(1, deployWindowMinutes) * 60 * 1000;

    // Precompute for_duration and effective onset across candidatePool
    const precomputed = candidatePool.map((anomaly) => {
        const forSec = parseForDurationSeconds(anomaly.raw_payload);
        const detectedMs = anomaly.detected_at.getTime();
        const effectiveOnsetMs = detectedMs - forSec * 1000;
        return { anomaly, forSec, detectedMs, effectiveOnsetMs };
    });

    const minEffectiveOnsetMs = Math.min(...precomputed.map((p) => p.effectiveOnsetMs));

    const scoredEntries = precomputed.map(({ anomaly, forSec, detectedMs, effectiveOnsetMs }) => {
        let anomalousUpstreamCount = 0;
        let anomalousDownstreamCount = 0;

        if (topology && useTopologyTimeline) {
            for (const otherService of poolServices) {
                if (otherService === anomaly.service_name) continue;
                if (
                    topology.isUpstreamOf(otherService, anomaly.service_name) ||
                    topology.getUpstream(anomaly.service_name).includes(otherService)
                ) {
                    anomalousUpstreamCount++;
                }
                if (
                    topology.isUpstreamOf(anomaly.service_name, otherService) ||
                    topology.getDownstream(anomaly.service_name).includes(otherService)
                ) {
                    anomalousDownstreamCount++;
                }
            }
        }

        // 1. Topological depth score (0..40)
        let topologicalDepthScore = 0;
        if (topology && useTopologyTimeline) {
            if (anomalousUpstreamCount === 0) {
                topologicalDepthScore = 30 + Math.min(10, anomalousDownstreamCount * 5);
            } else {
                topologicalDepthScore = Math.max(0, 20 - anomalousUpstreamCount * 10);
            }
        }

        // 2. For duration & effective onset earliness score (0..25)
        const sustainedComponent = Math.min(15, (forSec / 300) * 15);
        const onsetLagMs = Math.max(0, effectiveOnsetMs - minEffectiveOnsetMs);
        const earlinessComponent = 10 * Math.max(0, 1 - onsetLagMs / (10 * 60 * 1000));
        const forDurationScore = round2(Math.min(25, sustainedComponent + earlinessComponent));

        // 3. Severity score (0..20)
        const severityScore = scoreSeverity(anomaly.severity);

        // 4. Deploy proximity score (0..15)
        let deployProximityScore = 0;
        let smallestLagMs: number | null = null;
        for (const dep of recentDeployments) {
            if (dep.service_name !== anomaly.service_name) continue;
            const lagMs = detectedMs - dep.deployed_at.getTime();
            if (lagMs >= 0 && lagMs <= windowMs) {
                if (smallestLagMs === null || lagMs < smallestLagMs) {
                    smallestLagMs = lagMs;
                }
            }
        }
        if (smallestLagMs !== null) {
            deployProximityScore = round2(15 * (1 - 0.5 * (smallestLagMs / windowMs)));
        }

        const totalScore = round2(
            Math.min(
                100,
                topologicalDepthScore + forDurationScore + severityScore + deployProximityScore
            )
        );

        const scoreEntry: RootCauseCandidateScore = {
            service_name: anomaly.service_name,
            metric_name: anomaly.metric_name,
            anomaly_id: anomaly.id,
            severity: String(anomaly.severity),
            detected_at: anomaly.detected_at.toISOString(),
            effective_onset_at: new Date(effectiveOnsetMs).toISOString(),
            for_duration_seconds: forSec,
            anomalous_upstream_count: anomalousUpstreamCount,
            anomalous_downstream_count: anomalousDownstreamCount,
            topological_depth_score: topologicalDepthScore,
            for_duration_score: forDurationScore,
            severity_score: severityScore,
            deploy_proximity_score: deployProximityScore,
            total_score: totalScore,
        };

        return { anomaly, effectiveOnsetMs, detectedMs, scoreEntry };
    });

    scoredEntries.sort((a, b) => {
        if (b.scoreEntry.total_score !== a.scoreEntry.total_score) {
            return b.scoreEntry.total_score - a.scoreEntry.total_score;
        }
        if (a.effectiveOnsetMs !== b.effectiveOnsetMs) {
            return a.effectiveOnsetMs - b.effectiveOnsetMs;
        }
        if (a.detectedMs !== b.detectedMs) {
            return a.detectedMs - b.detectedMs;
        }
        return a.scoreEntry.anomalous_upstream_count - b.scoreEntry.anomalous_upstream_count;
    });

    const winner = scoredEntries[0]!;

    let confidence: 'HIGH' | 'MEDIUM' | 'LOW';
    if (rawAnomalies.length === 1) {
        confidence = 'MEDIUM';
    } else if (!topology) {
        confidence = 'LOW';
    } else if (causalTimeline.length === 0) {
        confidence = 'MEDIUM';
    } else if (winner.scoreEntry.anomalous_upstream_count === 0) {
        confidence = 'HIGH';
    } else {
        confidence = 'MEDIUM';
    }

    const scoringBreakdown: RootCauseScoringBreakdown = {
        algorithm: 'topological-weighted-v1',
        selected_service: winner.anomaly.service_name,
        confidence,
        weights: { ...SCORING_WEIGHTS },
        candidates: scoredEntries.map((e) => e.scoreEntry),
    };

    return {
        candidate: winner.anomaly,
        confidence,
        scoringBreakdown,
    };
}

// ─── Deploy correlation ───────────────────────────────────────────────────────

export function buildDeployCorrelation(
    rawAnomalies: Anomaly[],
    recentDeployments: DeployEvent[],
    windowMinutes: number = 30
): string | null {
    const WINDOW_MS = Math.max(1, windowMinutes) * 60 * 1000;

    const hits: string[] = [];

    for (const anomaly of rawAnomalies) {
        const anomalyTime = anomaly.detected_at.getTime();
        const windowStart = anomalyTime - WINDOW_MS;

        const matchingDeploys = recentDeployments.filter(
            (d) =>
                d.service_name === anomaly.service_name &&
                d.deployed_at.getTime() >= windowStart &&
                d.deployed_at.getTime() < anomalyTime
        );

        for (const deploy of matchingDeploys) {
            const lagSeconds = Math.round((anomalyTime - deploy.deployed_at.getTime()) / 1000);
            const lagMin = Math.floor(lagSeconds / 60);
            const lagSec = lagSeconds % 60;
            const lagLabel = lagMin > 0 ? `${lagMin}m ${lagSec}s` : `${lagSec}s`;

            let files: string[];
            try {
                const raw = deploy.files_changed;
                files = Array.isArray(raw) ? (raw as string[]) : JSON.parse(raw as string);
            } catch {
                files = [];
            }

            const filesSummary = files.length > 0 ? files.join(', ') : '(no file list recorded)';

            hits.push(
                `[DEPLOY CORRELATION]\n` +
                    `  Service:       ${deploy.service_name}\n` +
                    `  PR:            ${deploy.pr_title ?? '(no title)'}\n` +
                    `  Branch:        ${deploy.branch}\n` +
                    `  Author:        ${deploy.author}\n` +
                    `  Commit:        ${deploy.commit_sha}\n` +
                    `  Deployed at:   ${deploy.deployed_at.toISOString()}\n` +
                    `  Anomaly at:    ${anomaly.detected_at.toISOString()}\n` +
                    `  Lag:           ${lagLabel} after deploy\n` +
                    `  Files changed: ${filesSummary}`
            );
        }
    }

    if (hits.length === 0) return null;

    return hits.join('\n\n');
}

// ─── correlate_node ─────────────────────────────────────────────────────────

export async function correlate_node(
    state: typeof AgentStateSchema.State
): Promise<Partial<typeof AgentStateSchema.State>> {
    const { rawAnomalies, recentDeployments, topology } = state;

    nodeLogger.info(
        { count: rawAnomalies.length, anomaly_ids: rawAnomalies.map((a) => a.id) },
        'correlate_node: starting anomaly correlation'
    );

    let causalTimeline: Anomaly[];

    if (topology) {
        causalTimeline = buildCausalTimeline(rawAnomalies, topology);

        nodeLogger.info(
            {
                raw: rawAnomalies.length,
                connected: causalTimeline.length,
                dropped: rawAnomalies.length - causalTimeline.length,
            },
            'correlate_node: topology-aware causal timeline built'
        );
    } else {
        nodeLogger.warn(
            { count: rawAnomalies.length },
            'correlate_node: no topology — falling back to time-ordered timeline, confidence will be LOW'
        );

        causalTimeline = buildCausalTimelineWithoutTopology(rawAnomalies);
    }

    const windowMinutes = state.orgConfig?.deployWindowMinutes ?? 30;
    const { candidate: rootCauseCandidate, confidence, scoringBreakdown } = pickRootCause(
        causalTimeline,
        rawAnomalies,
        topology ?? null,
        recentDeployments,
        windowMinutes
    );

    const deployCorrelation = buildDeployCorrelation(rawAnomalies, recentDeployments, windowMinutes);

    nodeLogger.info(
        {
            rootCauseCandidate: rootCauseCandidate?.service_name ?? null,
            confidence,
            topScore: scoringBreakdown.candidates[0]?.total_score ?? null,
            deployCorrelation: deployCorrelation !== null ? 'found' : 'none',
            timeline: causalTimeline.map((a) => ({
                service: a.service_name,
                detected_at: a.detected_at,
            })),
        },
        'correlate_node: correlation complete'
    );

    return {
        causalTimeline,
        rootCauseCandidate,
        confidence,
        scoringBreakdown,
        deployCorrelation,
    };
}
