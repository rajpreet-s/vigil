import { WebClient } from '@slack/web-api';
import crypto from 'node:crypto';

// ─── Per-Org Slack Web API client ─────────────────────────────────────────────

/**
 * Creates a Slack WebClient bound to a specific organization's decrypted bot token.
 * Fails closed if the token is missing or empty.
 */
export function createSlackClient(botToken: string | null | undefined): WebClient {
    const trimmed = botToken?.trim();
    if (!trimmed) {
        throw new Error('Slack bot token is not configured for this organization.');
    }
    return new WebClient(trimmed);
}

/**
 * Legacy global export kept only for compilation compatibility with standalone CLI scripts.
 * Always fails closed at runtime — callers must use createSlackClient(orgBotToken).
 */
export const slack = new Proxy({} as WebClient, {
    get() {
        throw new Error(
            'Global Slack client is disabled; use createSlackClient(botToken) with per-org credentials.'
        );
    },
});

// ─── verifySlackSignature ─────────────────────────────────────────────────────
//
// Validates that an incoming HTTP request genuinely came from Slack using the
// target organization's decrypted signing secret.
//
// Algorithm (https://api.slack.com/authentication/verifying-requests-from-slack):
//   1. Replay guard: reject if the request timestamp is > 5 minutes old.
//   2. HMAC: compute HMAC-SHA256("v0:<timestamp>:<rawBody>", signingSecret)
//      and compare against X-Slack-Signature using constant-time comparison.
//
// Throws if signingSecret is missing/empty (fail closed).

const SLACK_MAX_AGE_SECONDS = 300; // 5 minutes — Slack's recommended window

export function verifySlackSignature(
    rawBody: string,
    timestampHeader: string,
    signatureHeader: string,
    signingSecret: string | null | undefined
): boolean {
    const trimmedSecret = signingSecret?.trim();
    if (!trimmedSecret) {
        throw new Error(
            'Slack signing secret is not configured for this organization. ' +
                'Cannot verify Slack request signatures.'
        );
    }

    // ── 1. Replay attack guard ────────────────────────────────────────────────
    const requestTs = parseInt(timestampHeader, 10);
    if (isNaN(requestTs)) return false;

    const ageSeconds = Math.abs(Math.floor(Date.now() / 1000) - requestTs);
    if (ageSeconds > SLACK_MAX_AGE_SECONDS) return false;

    // ── 2. HMAC-SHA256 ────────────────────────────────────────────────────────
    const sigBaseStr = `v0:${timestampHeader}:${rawBody}`;
    const hmac = crypto
        .createHmac('sha256', trimmedSecret)
        .update(sigBaseStr)
        .digest('hex');
    const computed = `v0=${hmac}`;

    try {
        const computedBuf = Buffer.from(computed, 'utf8');
        const sigBuf = Buffer.from(signatureHeader, 'utf8');
        if (computedBuf.length !== sigBuf.length) {
            return false;
        }
        return crypto.timingSafeEqual(computedBuf, sigBuf);
    } catch {
        return false;
    }
}
