import { afterEach, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import {
    decryptSecret,
    encryptSecret,
    getEncryptionKey,
    isEncryptedSecret,
    maskSecret,
} from '../crypto.js';

const ORIGINAL_ENV_KEY = process.env.VIGIL_ENCRYPTION_KEY;
const TEST_HEX_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const TEST_B64_KEY = Buffer.from(TEST_HEX_KEY, 'hex').toString('base64');

afterEach(() => {
    if (ORIGINAL_ENV_KEY === undefined) {
        delete process.env.VIGIL_ENCRYPTION_KEY;
    } else {
        process.env.VIGIL_ENCRYPTION_KEY = ORIGINAL_ENV_KEY;
    }
});

describe('packages/shared/crypto', () => {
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
        expect(() => encryptSecret('my-secret')).toThrow(/VIGIL_ENCRYPTION_KEY/);

        process.env.VIGIL_ENCRYPTION_KEY = 'development_secret';
        expect(() => getEncryptionKey()).toThrow(/VIGIL_ENCRYPTION_KEY/);

        process.env.VIGIL_ENCRYPTION_KEY = '0123456789abcdef';
        expect(() => getEncryptionKey()).toThrow(/VIGIL_ENCRYPTION_KEY/);

        expect(() => getEncryptionKey(Buffer.alloc(16))).toThrow(/VIGIL_ENCRYPTION_KEY/);
    });

    it('encrypts and decrypts secrets using enc:v1 AES-256-GCM with unique IVs', () => {
        process.env.VIGIL_ENCRYPTION_KEY = TEST_HEX_KEY;
        const plaintext = 'AIzaSyD-secret-gemini-key-🔐';

        const c1 = encryptSecret(plaintext);
        const c2 = encryptSecret(plaintext);

        expect(c1).toMatch(/^enc:v1:[^:]+:[^:]+:[^:]*$/);
        expect(c1).not.toBe(c2);
        expect(isEncryptedSecret(c1)).toBe(true);
        expect(decryptSecret(c1)).toBe(plaintext);
        expect(decryptSecret(c2)).toBe(plaintext);
    });

    it('supports empty plaintext round-trip', () => {
        process.env.VIGIL_ENCRYPTION_KEY = TEST_B64_KEY;
        const encrypted = encryptSecret('');
        expect(isEncryptedSecret(encrypted)).toBe(true);
        expect(decryptSecret(encrypted)).toBe('');
    });

    it('fails closed on tampered ciphertext, tag, IV, wrong key, or plaintext input', () => {
        process.env.VIGIL_ENCRYPTION_KEY = TEST_HEX_KEY;
        const encrypted = encryptSecret('top-secret-token');
        const parts = encrypted.split(':');
        expect(parts).toHaveLength(5);

        // Tamper ciphertext
        const cipherBuf = Buffer.from(parts[4]!, 'base64');
        cipherBuf[0] = (cipherBuf[0]! ^ 0xff) & 0xff;
        const tamperedCipher = `${parts[0]}:${parts[1]}:${parts[2]}:${parts[3]}:${cipherBuf.toString('base64')}`;
        expect(() => decryptSecret(tamperedCipher)).toThrow();

        // Tamper auth tag
        const tagBuf = Buffer.from(parts[3]!, 'base64');
        tagBuf[0] = (tagBuf[0]! ^ 0xff) & 0xff;
        const tamperedTag = `${parts[0]}:${parts[1]}:${parts[2]}:${tagBuf.toString('base64')}:${parts[4]}`;
        expect(() => decryptSecret(tamperedTag)).toThrow();

        // Wrong key
        const wrongKey = randomBytes(32);
        expect(() => decryptSecret(encrypted, wrongKey)).toThrow();

        // Plaintext / malformed format
        expect(() => decryptSecret('plaintext-not-encrypted')).toThrow();
        expect(() => decryptSecret('enc:v2:abc:def:ghi')).toThrow();
        expect(() => decryptSecret('enc:v1:short:short:data')).toThrow();
    });

    it('identifies encrypted secrets and masks secrets safely', () => {
        process.env.VIGIL_ENCRYPTION_KEY = TEST_HEX_KEY;
        const encrypted = encryptSecret('xoxb-1234567890-abcdef');

        expect(isEncryptedSecret(encrypted)).toBe(true);
        expect(isEncryptedSecret('xoxb-1234567890-abcdef')).toBe(false);
        expect(isEncryptedSecret(null)).toBe(false);
        expect(isEncryptedSecret(undefined)).toBe(false);

        expect(maskSecret(null)).toBeNull();
        expect(maskSecret(undefined)).toBeNull();
        expect(maskSecret('')).toBeNull();
        expect(maskSecret('xoxb-1234567890')).toBe('xoxb••••••••');
        expect(maskSecret('abc', 4)).toBe('••••••••');
        expect(maskSecret(encrypted)).toBe('••••••••');
    });
});
