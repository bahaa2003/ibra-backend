'use strict';

const crypto = require('crypto');

const PREFIX = 'enc:v2';

const keyring = () => {
    const id = process.env.PROVIDER_CREDENTIAL_KEY_ID;
    let keys;
    try { keys = JSON.parse(process.env.PROVIDER_CREDENTIAL_KEYS || '{}'); } catch { throw new Error('Invalid supplier keyring.'); }
    if (!id || !/^[a-zA-Z0-9_-]+$/.test(id) || !keys[id]) throw new Error('Independent supplier keyring required.');
    for (const value of Object.values(keys)) {
        if (!/^[a-fA-F0-9]{64}$/.test(value) || new Set(value).size < 12 || value === process.env.JWT_SECRET) throw new Error('Invalid independent credential key.');
    }
    return { id, keys };
};
const binding = (destination) => new URL(destination).origin;

const isEncrypted = (value) => (
    typeof value === 'string'
    && value.startsWith('enc:')
);

const encryptCredential = (value, destination) => {
    if (value === undefined || value === null || value === '') return value;
    const plain = String(value);
    if (isEncrypted(plain)) throw new Error('Encrypted credential input is prohibited; submit replacement credentials.');
    const { id, keys } = keyring();
    const origin = binding(destination);

    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', Buffer.from(keys[id], 'hex'), iv);
    cipher.setAAD(Buffer.from(origin));
    const encrypted = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();

    return [
        PREFIX,
        id,
        Buffer.from(origin).toString('base64url'),
        iv.toString('base64url'),
        tag.toString('base64url'),
        encrypted.toString('base64url'),
    ].join(':');
};

const decryptCredential = (value, destination) => {
    if (value === undefined || value === null || value === '') return value;
    const raw = String(value);
    if (!raw.startsWith(`${PREFIX}:`)) throw new Error('Legacy supplier credentials require controlled replacement.');

    const parts = raw.split(':');
    if (parts.length !== 7) throw new Error('Invalid supplier credential envelope.');
    const [, , id, encodedOrigin, ivB64, tagB64, encryptedB64] = parts;
    const { keys } = keyring();
    const origin = binding(destination);
    if (!keys[id] || Buffer.from(encodedOrigin, 'base64url').toString() !== origin) throw new Error('Supplier credential destination binding failed.');
    const decipher = crypto.createDecipheriv(
        'aes-256-gcm',
        Buffer.from(keys[id], 'hex'),
        Buffer.from(ivB64, 'base64url')
    );
    decipher.setAAD(Buffer.from(origin));
    decipher.setAuthTag(Buffer.from(tagB64, 'base64url'));
    return Buffer.concat([
        decipher.update(Buffer.from(encryptedB64, 'base64url')),
        decipher.final(),
    ]).toString('utf8');
};

const redactSecret = (value) => {
    if (!value) return null;
    return '[REDACTED]';
};

module.exports = {
    keyring,
    encryptCredential,
    decryptCredential,
    isEncrypted,
    redactSecret,
};
