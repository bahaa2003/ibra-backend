'use strict';
const crypto = require('crypto');
jest.mock('../services/email.service', () => ({ sendVerificationEmail: jest.fn(), sendTwoFactorOtpEmail: jest.fn() }));
const { sendTwoFactorOtpEmail } = require('../services/email.service');
const { User } = require('../modules/users/user.model');
const { WalletTransaction } = require('../modules/wallet/walletTransaction.model');
const { AuditLog } = require('../modules/audit/audit.model');
const { DepositRequest } = require('../modules/deposits/deposit.model');
const auth = require('../modules/auth/auth.service');
const wallet = require('../modules/admin/admin.wallet.service');
const deposits = require('../modules/deposits/deposit.service');
const { Provider } = require('../modules/providers/provider.model');
const tokens = require('../shared/security/tokens');
const authenticate = require('../shared/middlewares/authenticate');
const { requirePermission, requireAnyPermission } = require('../shared/middlewares/authorize');
const MongoRateStore = require('../shared/security/mongoRateStore');
const inputGuard = require('../shared/security/inputGuard');
const { connectTestDB, disconnectTestDB, clearCollections, createCustomerWithGroup, createAdmin } = require('./testHelpers');
const invoke = (middleware, req) => new Promise(resolve => middleware(req, {}, error => resolve(error || null)));
const request = (user, token = tokens.sign(user)) => ({ headers: { authorization: `Bearer ${token}` } });
beforeAll(connectTestDB); afterAll(disconnectTestDB); beforeEach(clearCollections);

describe('sessions and authorization', () => {
    test('scoped token succeeds and password reset revokes existing token', async () => {
        const { customer } = await createCustomerWithGroup(); const req = request(customer);
        expect(await invoke(authenticate, req)).toBeNull();
        customer.password = 'ReplacementPass@1'; await customer.save();
        expect(await invoke(authenticate, request(customer, req.headers.authorization.slice(7)))).toMatchObject({ code: 'SESSION_REVOKED' });
    });
    test('query role/status change revokes tokens even after account reactivation', async () => {
        const { customer } = await createCustomerWithGroup(); const token = tokens.sign(customer);
        await User.updateOne({ _id: customer._id }, { $set: { status: 'REJECTED' } });
        await User.updateOne({ _id: customer._id }, { $set: { status: 'ACTIVE' } });
        expect(await invoke(authenticate, request(customer, token))).toMatchObject({ code: 'SESSION_REVOKED' });
    });
    test.each(['2fa-pending', 'profile-completion', 'refresh'])('rejects %s purpose on business routes', async purpose => {
        const { customer } = await createCustomerWithGroup();
        expect(await invoke(authenticate, request(customer, tokens.sign(customer, purpose)))).toBeInstanceOf(Error);
    });
    test('expired and forged signatures are rejected', async () => {
        const { customer } = await createCustomerWithGroup();
        expect(await invoke(authenticate, request(customer, tokens.sign(customer, 'access', -1)))).toBeInstanceOf(Error);
        const token = tokens.sign(customer).split('.'); token[2] = crypto.randomBytes(32).toString('base64url');
        expect(await invoke(authenticate, request(customer, token.join('.')))).toBeInstanceOf(Error);
    });
    test.each([requirePermission, requireAnyPermission])('permission strings never elevate customers', guard => {
        expect(() => guard('wallet.adjust')({ user: { role: 'CUSTOMER', permissions: ['wallet.adjust'] } }, {}, () => {})).toThrow();
        expect(() => guard('wallet.adjust')({ user: { role: 'SUPERVISOR', permissions: ['wallet.adjust'] } }, {}, () => {})).not.toThrow();
    });
    test('profile password change requires proof and hashes replacement', async () => {
        const { customer } = await createCustomerWithGroup();
        const service = require('../modules/users/user.service');
        await expect(service.updateMyProfile(customer._id, { password: 'ReplacementPass@1' })).rejects.toMatchObject({ code: 'CURRENT_PASSWORD_REQUIRED' });
        await service.updateMyProfile(customer._id, { password: 'ReplacementPass@1', currentPassword: 'HashedPass@1' });
        expect(await (await User.findById(customer._id).select('+password')).comparePassword('ReplacementPass@1')).toBe(true);
    });
});

describe('one-use two factor challenges', () => {
    const challenge = async () => {
        const { customer } = await createCustomerWithGroup();
        const data = await auth.generate2FASecret(customer._id);
        const otp = sendTwoFactorOtpEmail.mock.calls.at(-1)[1];
        return { customer, ...data, otp };
    };
    test('concurrent valid OTP verification yields exactly one access token', async () => {
        const { otp, tempToken } = await challenge();
        const attempts = await Promise.allSettled(Array.from({ length: 8 }, () => auth.verify2FA({ otp, tempToken })));
        expect(attempts.filter(x => x.status === 'fulfilled')).toHaveLength(1);
        await expect(auth.verify2FA({ otp, tempToken })).rejects.toBeInstanceOf(Error);
    });
    test('five wrong attempts block the correct OTP', async () => {
        const { otp, tempToken } = await challenge(); const wrong = otp === '000000' ? '111111' : '000000';
        for (let i = 0; i < 5; i++) await expect(auth.verify2FA({ otp: wrong, tempToken })).rejects.toBeInstanceOf(Error);
        await expect(auth.verify2FA({ otp, tempToken })).rejects.toBeInstanceOf(Error);
    });
    test('regenerated challenge differs immediately and invalidates previous challenge', async () => {
        const { customer, otp, tempToken } = await challenge();
        const next = await auth.generate2FASecret(customer._id); expect(next.tempToken).not.toBe(tempToken);
        await expect(auth.verify2FA({ otp, tempToken })).rejects.toBeInstanceOf(Error);
    });
    test('MFA setup consumes challenge atomically', async () => {
        const { customer, otp, tempToken } = await challenge();
        const attempts = await Promise.allSettled([1,2].map(() => auth.enable2FA({ userId: customer._id, otp, tempToken })));
        expect(attempts.filter(x => x.status === 'fulfilled')).toHaveLength(1);
        expect((await User.findById(customer._id)).isTwoFactorEnabled).toBe(true);
    });
});

describe('real database financial integrity', () => {
    let customer, admin;
    beforeEach(async () => { ({ customer } = await createCustomerWithGroup({ walletBalance: 100 })); admin = await createAdmin(); });
    const actor = (key) => ({ actorId: admin._id, actorRole: 'ADMIN', idempotencyKey: key });
    const deposit = () => DepositRequest.create({ userId: customer._id, paymentMethodId: 'bank', requestedAmount: 25,
        currency: 'USD', exchangeRate: 1, amountUsd: 25, receiptImage: '/uploads/deposits/test.png' });
    test('concurrent credits preserve every balance update and ledger', async () => {
        await Promise.all(Array.from({ length: 8 }, (_, i) => wallet.addFunds(customer._id, 5, 'test', actor(`key-${i}`))));
        expect((await User.findById(customer._id)).walletBalance).toBe(140);
        expect(await WalletTransaction.countDocuments({ userId: customer._id })).toBe(8);
        expect(await AuditLog.countDocuments({ entityId: customer._id })).toBe(8);
    });
    test('duplicate idempotency keys apply once and mismatched payload conflicts', async () => {
        const results = await Promise.all([1,2,3].map(() => wallet.addFunds(customer._id, 5, 'test', actor('same-key'))));
        expect(new Set(results.map(x => String(x.transaction._id))).size).toBe(1);
        expect((await User.findById(customer._id)).walletBalance).toBe(105);
        await expect(wallet.addFunds(customer._id, 6, 'test', actor('same-key'))).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    });
    test('concurrent debits cannot overspend', async () => {
        const attempts = await Promise.allSettled(Array.from({ length: 5 }, (_,i) => wallet.deductFunds(customer._id, 30, 'test', actor(`debit-${i}`))));
        expect(attempts.filter(x => x.status === 'fulfilled')).toHaveLength(3);
        expect((await User.findById(customer._id)).walletBalance).toBe(10);
        expect(await WalletTransaction.countDocuments({ userId: customer._id })).toBe(3);
    });
    test('ledger failure rolls back admin adjustment and idempotency record', async () => {
        const spy = jest.spyOn(WalletTransaction, 'create').mockRejectedValueOnce(new Error('injected ledger failure'));
        await expect(wallet.addFunds(customer._id, 25, 'test', actor('rollback'))).rejects.toThrow('injected'); spy.mockRestore();
        expect((await User.findById(customer._id)).walletBalance).toBe(100);
        expect(await WalletTransaction.countDocuments({ userId: customer._id })).toBe(0);
    });
    test('audit failure rolls back financial adjustment', async () => {
        const spy = jest.spyOn(AuditLog, 'create').mockRejectedValueOnce(new Error('injected audit failure'));
        await expect(wallet.addFunds(customer._id, 25, 'test', actor('audit-rollback'))).rejects.toThrow('injected'); spy.mockRestore();
        expect((await User.findById(customer._id)).walletBalance).toBe(100);
    });
    test.each([NaN, Infinity, -1, 0])('rejects invalid amount %s', async amount => {
        await expect(wallet.addFunds(customer._id, amount, 'test', actor('invalid'))).rejects.toBeInstanceOf(Error);
        expect((await User.findById(customer._id)).walletBalance).toBe(100);
    });
    test('concurrent deposit approvals credit once', async () => {
        const d = await deposit(); const attempts = await Promise.allSettled([1,2,3].map(() => deposits.approveDeposit(d._id, admin._id)));
        expect(attempts.filter(x => x.status === 'fulfilled')).toHaveLength(1);
        expect((await User.findById(customer._id)).walletBalance).toBe(125);
        expect(await WalletTransaction.countDocuments({ reference: d._id })).toBe(1);
    });
    test('deposit credit failure rolls back approval', async () => {
        const d = await deposit(); const spy = jest.spyOn(WalletTransaction, 'create').mockRejectedValueOnce(new Error('injected failure'));
        await expect(deposits.approveDeposit(d._id, admin._id)).rejects.toThrow('injected'); spy.mockRestore();
        expect((await DepositRequest.findById(d._id)).status).toBe('PENDING');
        expect((await User.findById(customer._id)).walletBalance).toBe(100);
    });
});

describe('credential and input controls', () => {
    test('stored provider secret is encrypted; serialization and lean output redact it', async () => {
        const p = await Provider.create({ name: 'Protected', baseUrl: 'https://provider.example', apiToken: 'fixture-provider-secret' });
        const raw = await Provider.collection.findOne({ _id: p._id });
        expect(raw.apiToken).toMatch(/^enc:v2:/); expect(p.effectiveToken).toBe('fixture-provider-secret');
        expect(JSON.stringify(p)).not.toContain('fixture-provider-secret');
        expect(p.toObject()).not.toHaveProperty('apiToken');
        expect(await Provider.findById(p._id).lean()).not.toHaveProperty('apiToken');
        p.baseUrl = 'https://attacker.example'; await expect(p.save()).rejects.toThrow('replacement');
    });
    test('ciphertext tampering and destination changes cannot decrypt', () => {
        const { encryptCredential, decryptCredential } = require('../modules/providers/providerCredentialCrypto');
        const value = encryptCredential('fixture-secret', 'https://provider.example');
        expect(() => decryptCredential(value, 'https://attacker.example')).toThrow();
        const parts=value.split(':');parts[6]=Buffer.from('tampered').toString('base64url');
        expect(() => decryptCredential(parts.join(':'), 'https://provider.example')).toThrow();
    });
    test.each(['127.0.0.1','10.0.0.1','169.254.169.254','::1','::ffff:127.0.0.1','192.168.0.1','100.64.0.1'])('rejects nonpublic IP %s', ip => {
        expect(require('../shared/security/supplierHttp').publicAddress(ip)).toBe(false);
    });
    test('outbound allowlist rejects arbitrary origin, credentials and HTTP', () => {
        const { trustedDestination } = require('../shared/security/supplierHttp'); const allowed=['https://provider.example'];
        expect(() => trustedDestination('https://provider.example/path',allowed)).not.toThrow();
        for (const url of ['https://attacker.example','http://provider.example','https://user:secret@provider.example','https://127.0.0.1']) expect(() => trustedDestination(url,allowed)).toThrow();
    });
    test.each(['{"$where":"sleep(9999)"}', '{"x":{"__proto__":{"admin":true}}}', '{"constructor":{"prototype":{}}}'])('rejects unsafe object keys', body => {
        let error; inputGuard({ body: JSON.parse(body), query: {} }, {}, e => { error=e; }); expect(error).toMatchObject({ code: 'INVALID_INPUT' });
    });
    test('shared rate counters are atomic across store instances', async () => {
        const a = new MongoRateStore('security-test'), b = new MongoRateStore('security-test');
        a.init({ windowMs: 60000 }); b.init({ windowMs: 60000 });
        const results = await Promise.all(Array.from({length:20},(_,i)=>(i%2?a:b).increment('client')));
        expect(new Set(results.map(x=>x.totalHits)).size).toBe(20); expect(Math.max(...results.map(x=>x.totalHits))).toBe(20);
        await a.resetKey('client'); expect((await b.increment('client')).totalHits).toBe(1);
    });
});
