import 'dotenv/config';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { logger } from '../../shared/index.js';
import { decryptSecret, isEncryptedSecret } from '../../shared/crypto.js';
import {
    GeminiEmbeddingProvider,
    ingestRunbooks,
    queryRunbooks,
    type RunbookInput,
} from './search.js';

const seedLogger = logger.child({ context: 'runbooks:seed' });

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const DEFAULT_RUNBOOKS_DIR = path.resolve(__dirname, '../../../user-files/runbooks');

export function deriveRunbookMetadata(fileName: string, content: string): RunbookInput {
    const nameWithoutExt = path.basename(fileName, '.md');
    const externalId = `runbook-${nameWithoutExt.replace(/_/g, '-')}`;

    const titleMatch = content.match(/^#\s+(.+)$/m);
    let title = nameWithoutExt;
    if (titleMatch && titleMatch[1]) {
        title = titleMatch[1].replace(/^(?:SRE\s+)?Runbook:\s*/i, '').trim();
    }

    let serviceName: string | null = null;
    const lineMatch = content.match(/^.*\*\*Topology Component:\*\*.*$/mi);
    if (lineMatch && lineMatch[0]) {
        const line = lineMatch[0];
        const knownServices = ['postgresql', 'redis', 'api_service', 'nginx'];
        const matchedServices = knownServices.filter((svc) => {
            const regex = new RegExp(`\`${svc}\``, 'i');
            return regex.test(line);
        });
        if (matchedServices.length === 1 && matchedServices[0]) {
            serviceName = matchedServices[0];
        }
    }

    return {
        externalId,
        title,
        serviceName,
        filePath: `user-files/runbooks/${fileName}`,
        content,
    };
}

export function loadRunbookFiles(runbooksDir = DEFAULT_RUNBOOKS_DIR): RunbookInput[] {
    const files = fs
        .readdirSync(runbooksDir)
        .filter((f) => f.endsWith('.md'))
        .sort();

    return files.map((file) => {
        const fullPath = path.join(runbooksDir, file);
        const content = fs.readFileSync(fullPath, 'utf-8');
        return deriveRunbookMetadata(file, content);
    });
}

function getCliArg(flag: string): string | undefined {
    const idx = process.argv.indexOf(flag);
    if (idx !== -1 && idx + 1 < process.argv.length) {
        return process.argv[idx + 1];
    }
    const prefix = `${flag}=`;
    const inline = process.argv.find((a) => a.startsWith(prefix));
    return inline ? inline.slice(prefix.length) : undefined;
}

export async function seedRunbooks(): Promise<void> {
    const { prisma, pool } = await import('../prisma.js');
    try {
        const requestedSlug = getCliArg('--org') || process.env.TARGET_ORG_SLUG || 'vigil-demo';
        let org = await prisma.organization.findUnique({
            where: { slug: requestedSlug },
            select: { id: true, slug: true, name: true, gemini_api_key: true },
        });

        if (!org && !getCliArg('--org') && !process.env.TARGET_ORG_SLUG) {
            org = await prisma.organization.findFirst({
                orderBy: { created_at: 'asc' },
                select: { id: true, slug: true, name: true, gemini_api_key: true },
            });
        }

        if (!org) {
            throw new Error(`Target organization '${requestedSlug}' not found in PostgreSQL`);
        }

        let geminiApiKey = getCliArg('--gemini-key') || process.env.GEMINI_API_KEY?.trim() || '';
        if (!geminiApiKey && org.gemini_api_key) {
            if (isEncryptedSecret(org.gemini_api_key)) {
                geminiApiKey = decryptSecret(org.gemini_api_key);
            } else {
                throw new Error(
                    `Organization '${org.slug}' has an unencrypted gemini_api_key; re-encrypt or pass GEMINI_API_KEY / --gemini-key`
                );
            }
        }

        if (!geminiApiKey) {
            throw new Error(
                `Missing Gemini API key for org '${org.slug}'. Configure it on the organization or pass GEMINI_API_KEY / --gemini-key.`
            );
        }

        const embedder = new GeminiEmbeddingProvider(geminiApiKey);
        const runbooks = loadRunbookFiles();
        seedLogger.info(
            { orgId: org.id, orgSlug: org.slug, count: runbooks.length },
            'Loaded runbook files from disk'
        );

        await ingestRunbooks(runbooks, { orgId: org.id, embedder });
        runbooks.forEach((r) =>
            seedLogger.info(`   - [${r.serviceName ?? 'all'}] ${r.externalId}: ${r.title}`)
        );

        const verification = await queryRunbooks(
            'database is running out of connections, API is returning 500 errors',
            {
                orgId: org.id,
                serviceName: 'postgresql',
                topK: 3,
                mode: 'hybrid',
                embedder,
            }
        );

        const top = verification[0];
        seedLogger.info(
            {
                topTitle: top?.title ?? 'none',
                rrfScore: top?.rrfScore ?? 0,
                vectorSimilarity: top?.vectorSimilarity ?? 0,
                ftsScore: top?.ftsScore ?? 0,
            },
            'Verification hybrid query completed'
        );
    } finally {
        await prisma.$disconnect();
        await pool.end();
    }
}

const isMain =
    typeof process.argv[1] === 'string' &&
    import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMain) {
    seedRunbooks().catch((err) => {
        seedLogger.error(err instanceof Error ? err : new Error(String(err)), 'Runbooks seed failed');
        process.exit(1);
    });
}
