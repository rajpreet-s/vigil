import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const ENVELOPE_PREFIX = 'enc:v1:';
const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;
const KEY_BYTES = 32;

const HEX_KEY_REGEX = /^[0-9a-fA-F]{64}$/;
const BASE64_KEY_REGEX = /^[A-Za-z0-9+/]{43}=$/;

export function getEncryptionKey(keyOverride?: Buffer): Buffer {
    if (keyOverride !== undefined) {
        if (!Buffer.isBuffer(keyOverride) || keyOverride.length !== KEY_BYTES) {
            throw new Error('VIGIL_ENCRYPTION_KEY must be a 32-byte key (64 hex chars or base64)');
        }
        return keyOverride;
    }

    const raw = process.env.VIGIL_ENCRYPTION_KEY?.trim();
    if (!raw) {
        throw new Error('VIGIL_ENCRYPTION_KEY must be a 32-byte key (64 hex chars or base64)');
    }

    let key: Buffer | null = null;
    if (HEX_KEY_REGEX.test(raw)) {
        key = Buffer.from(raw, 'hex');
    } else if (BASE64_KEY_REGEX.test(raw)) {
        key = Buffer.from(raw, 'base64');
    }

    if (!key || key.length !== KEY_BYTES) {
        throw new Error('VIGIL_ENCRYPTION_KEY must be a 32-byte key (64 hex chars or base64)');
    }

    return key;
}

export function encryptSecret(plaintext: string, keyOverride?: Buffer): string {
    if (typeof plaintext !== 'string') {
        throw new Error('Secret plaintext must be a string');
    }

    const key = getEncryptionKey(keyOverride);
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv('aes-256-gcm', key, iv);

    const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const authTag = cipher.getAuthTag();

    return `${ENVELOPE_PREFIX}${iv.toString('base64')}:${authTag.toString('base64')}:${encrypted.toString('base64')}`;
}

export function decryptSecret(payload: string, keyOverride?: Buffer): string {
    if (typeof payload !== 'string' || !payload.startsWith(ENVELOPE_PREFIX)) {
        throw new Error('Invalid encrypted secret format');
    }

    const parts = payload.split(':');
    if (parts.length !== 5) {
        throw new Error('Invalid encrypted secret envelope');
    }

    const prefix = parts[0];
    const version = parts[1];
    const ivB64 = parts[2];
    const tagB64 = parts[3];
    const cipherB64 = parts[4];

    if (prefix !== 'enc' || version !== 'v1' || !ivB64 || !tagB64 || cipherB64 === undefined) {
        throw new Error('Invalid encrypted secret envelope');
    }

    const key = getEncryptionKey(keyOverride);
    const iv = Buffer.from(ivB64, 'base64');
    const authTag = Buffer.from(tagB64, 'base64');
    const ciphertext = Buffer.from(cipherB64, 'base64');

    if (iv.length !== IV_BYTES || authTag.length !== AUTH_TAG_BYTES) {
        throw new Error('Invalid encrypted secret parameters');
    }

    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(authTag);

    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return decrypted.toString('utf8');
}

export function isEncryptedSecret(val: string | null | undefined): boolean {
    if (typeof val !== 'string' || !val.startsWith(ENVELOPE_PREFIX)) {
        return false;
    }
    const parts = val.split(':');
    if (parts.length !== 5) {
        return false;
    }
    const ivB64 = parts[2];
    const tagB64 = parts[3];
    const cipherB64 = parts[4];
    if (!ivB64 || !tagB64 || cipherB64 === undefined) {
        return false;
    }
    return (
        Buffer.from(ivB64, 'base64').length === IV_BYTES &&
        Buffer.from(tagB64, 'base64').length === AUTH_TAG_BYTES
    );
}

export function maskSecret(
    val: string | null | undefined,
    visiblePrefixLen = 4
): string | null {
    if (val === null || val === undefined || val === '') {
        return null;
    }
    if (isEncryptedSecret(val)) {
        return '••••••••';
    }
    if (visiblePrefixLen <= 0 || val.length <= visiblePrefixLen) {
        return '••••••••';
    }
    return `${val.slice(0, visiblePrefixLen)}••••••••`;
}
