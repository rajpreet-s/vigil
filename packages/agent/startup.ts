import * as path from "path";
import { parseTopology } from "../shared/topology/parser.js";
import { TopologyGraph } from "../shared/topology/index.js";
import "dotenv/config";
import { PrismaClient } from "@prisma/client";
import { Pool } from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import { logger } from "../shared/index.js";

const startupLogger = logger.child({ context: "startup" });

// ─── Agent Startup ───────────────────────────────────────────────────────────

/**
 * Runs once when the agent process starts. Performs two actions:
 *
 * 1. Parses and validates topology YAML → builds in-memory TopologyGraph.
 *    Throws (and crashes the agent) if the YAML is invalid or has cycles.
 *
 * 2. Upserts all parsed edges into the Prisma `topology` table scoped to the
 *    configured system/demo organization (SYSTEM_ORG_SLUG or 'vigil-demo'),
 *    using composite [org_id, name] and [org_id, upstream_service, downstream_service] keys.
 *
 * @returns The validated TopologyGraph.
 */
export async function initTopology(): Promise<TopologyGraph> {
    const topologyPath = path.resolve(process.cwd(), "user-files", "topology", "topology.yaml");

    // ── Step 1: Parse & validate (fail-fast) ─────────────────────────────────
    let graph: TopologyGraph;
    try {
        graph = parseTopology(topologyPath);
    } catch (err) {
        startupLogger.error("Topology validation failed. Agent cannot start.");
        startupLogger.error(err instanceof Error ? err : new Error(String(err)));
        process.exit(1);
    }

    const serviceCount = graph.services.size;

    // ── Step 2: Collect all directed edges ───────────────────────────────────
    const edges: Array<{
        upstream_service: string;
        downstream_service: string;
        description: string;
        display_name: string;
    }> = [];

    for (const node of graph.services.values()) {
        for (const edge of node.dependsOn) {
            const upstreamId = edge.serviceId;
            edges.push({
                upstream_service: upstreamId,
                downstream_service: node.id,
                description:
                    edge.description ??
                    `Dependency: ${node.displayName} expects ${upstreamId} to be healthy.`,
                display_name: node.displayName,
            });
        }
    }

    // ── Step 3: Upsert into Prisma topology table scoped to system/demo org ──
    const systemOrgSlug = process.env.SYSTEM_ORG_SLUG?.trim() || "vigil-demo";
    const pool = new Pool({ connectionString: process.env.DATABASE_URL });
    const adapter = new PrismaPg(pool);
    const prisma = new PrismaClient({ adapter } as any);

    try {
        const systemOrg = await prisma.organization.findUnique({
            where: { slug: systemOrgSlug },
        });

        if (!systemOrg) {
            startupLogger.warn(
                { slug: systemOrgSlug },
                "System organization not found — skipping YAML topology DB sync"
            );
        } else {
            // First upsert all services for the system org
            for (const node of graph.services.values()) {
                await prisma.service.upsert({
                    where: {
                        org_id_name: {
                            org_id: systemOrg.id,
                            name: node.id,
                        },
                    },
                    update: { display_name: node.displayName },
                    create: {
                        name: node.id,
                        display_name: node.displayName,
                        org_id: systemOrg.id,
                    },
                });
            }

            // Then upsert all topology edges for the system org
            for (const edge of edges) {
                await prisma.topology.upsert({
                    where: {
                        org_id_upstream_service_downstream_service: {
                            org_id: systemOrg.id,
                            upstream_service: edge.upstream_service,
                            downstream_service: edge.downstream_service,
                        },
                    },
                    update: {
                        description: edge.description,
                        display_name: edge.display_name,
                    },
                    create: {
                        ...edge,
                        org_id: systemOrg.id,
                    },
                });
            }
        }
    } finally {
        await prisma.$disconnect();
        await pool.end();
    }

    // ── Step 4: Log summary ───────────────────────────────────────────────────
    startupLogger.info(`Topology loaded: ${serviceCount} services, ${edges.length} edges`);

    for (const node of graph.services.values()) {
        const upstream =
            node.dependsOn.length > 0
                ? `depends on [${node.dependsOn.map((d) => d.serviceId).join(", ")}]`
                : "root service (no dependencies)";
        startupLogger.info(`  • ${node.displayName} (${node.id}) — ${upstream}`);
    }

    return graph;
}
