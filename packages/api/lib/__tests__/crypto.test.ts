import { afterEach, describe, expect, it } from 'vitest';
import { createCipheriv, randomBytes } from 'node:crypto';
import {
    decryptSecret,
    encryptSecret,
    getEncryptionKey,
    isEncryptedSecret,
    maskSecret,
} from '../crypto.js';

const ORIGINAL_ENV_KEY = process.env.VIGIL_ENCRYPTION_KEY;
const TEST_HEX_KEY = 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210';
const TEST_B64_KEY = Buffer.from(TEST_HEX_KEY, 'hex').toString('base64');

afterEach(() => {
    if (ORIGINAL_ENV_KEY === undefined) {
        delete process.env.VIGIL_ENCRYPTION_KEY;
    } else {
        process.env.VIGIL_ENCRYPTION_KEY = ORIGINAL_ENV_KEY;
    }
});

describe('packages/api/lib/crypto', () => {
    it('accepts 64-char hex and 44-char base64 keys via VIGIL_ENCRYPTION_KEY', () => {
        process.env.VIGIL_ENCRYPTION_KEY = TEST_HEX_KEY;
        const hexKey = getEncryptionKey();
        expect(hexKey.length).toBe(32);

        process.env.VIGIL_ENCRYPTION_KEY = TEST_B64_KEY;
        const b64Key = getEncryptionKey();
        expect(b64Key.equals(hexKey)).toBe(true);
    });

    it('fails closed when VIGIL_ENCRYPTION_KEY is missing or invalid', () => {
        delete process.env.VIGIL_ENCRYPTION_KEY;
        expect(() => getEncryptionKey()).toThrow(/VIGIL_ENCRYPTION_KEY/);
        expect(() => encryptSecret('secret')).toThrow(/VIGIL_ENCRYPTION_KEY/);

        process.env.VIGIL_ENCRYPTION_KEY = 'not-a-valid-key';
        expect(() => getEncryptionKey()).toThrow(/VIGIL_ENCRYPTION_KEY/);
    });

    it('round-trips AES-256-GCM enc:v1 payloads and matches standard wire format', () => {
        process.env.VIGIL_ENCRYPTION_KEY = TEST_HEX_KEY;
        const secret = 'whsec_prod_9f8e7d6c5b4a';
        const encrypted = encryptSecret(secret);

        expect(isEncryptedSecret(encrypted)).toBe(true);
        expect(decryptSecret(encrypted)).toBe(secret);

        // Cross-compatibility vector check using standard Node AES-256-GCM
        const keyBuf = Buffer.from(TEST_HEX_KEY, 'hex');
        const iv = randomBytes(12);
        const cipher = createCipheriv('aes-256-gcm', keyBuf, iv);
        const ciphertext = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
        const tag = cipher.getAuthTag();
        const wire = `enc:v1:${iv.toString('base64')}:${tag.toString('base64')}:${ciphertext.toString('base64')}`;

        expect(decryptSecret(wire)).toBe(secret);
    });

    it('fails closed on tampered payload, wrong key, or unencrypted strings', () => {
        process.env.VIGIL_ENCRYPTION_KEY = TEST_HEX_KEY;
        const encrypted = encryptSecret('slack-bot-token');
        const parts = encrypted.split(':');
        expect(parts).toHaveLength(5);

        const tagBuf = Buffer.from(parts[3] ?? '', 'base64');
        tagBuf[0] = ((tagBuf[0] ?? 0) ^ 0x01) & 0xff;
        const tampered = `${parts[0]}:${parts[1]}:${parts[2]}:${tagBuf.toString('base64')}:${parts[4]}`;
        expect(() => decryptSecret(tampered)).toThrow();

        expect(() => decryptSecret(encrypted, randomBytes(32))).toThrow();
        expect(() => decryptSecret('raw-plaintext')).toThrow();
    });

    it('masks secrets and handles null/empty safely', () => {
        process.env.VIGIL_ENCRYPTION_KEY = TEST_HEX_KEY;
        const encrypted = encryptSecret('ghp_1234567890abcdef');

        expect(maskSecret(null)).toBeNull();
        expect(maskSecret(undefined)).toBeNull();
        expect(maskSecret('')).toBeNull();
        expect(maskSecret('ghp_1234567890abcdef', 4)).toBe('ghp_••••••••');
        expect(maskSecret('abc', 4)).toBe('••••••••');
        expect(maskSecret(encrypted)).toBe('••••••••');
    });
});
