'use strict';

/** Seasonal (New Year look) decorations: public read, admin-only write, validation. */

const seasonal = require('../modules/theme/seasonal.service');
const { Setting } = require('../modules/admin/setting.model');
const { connectTestDB, disconnectTestDB, clearCollections, createAdmin, createCustomerWithGroup } = require('./testHelpers');
const tokens = require('../shared/security/tokens');

let server; let url;

beforeAll(async () => {
    await connectTestDB();
    server = require('../app').listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    url = `http://127.0.0.1:${server.address().port}`;
});
afterAll(async () => {
    await clearCollections();
    await new Promise((r) => server.close(r));
    await disconnectTestDB();
});
beforeEach(async () => { await clearCollections(); seasonal._resetCache(); });

const call = async (path, method = 'GET', body, token) => {
    const res = await fetch(url + path, {
        method,
        headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, headers: res.headers, body: await res.json().catch(() => null) };
};

const on = (patch = {}) => ({ christmas: { enabled: true, year: 2027, snow: true, lights: true, gifts: true, banner: true, santaHat: true, navYear: true, greetingAr: 'كل عام وأنتم بخير', greetingEn: 'Happy New Year', ...patch } });

test('off by default; public endpoint is cacheable and anonymous', async () => {
    const res = await call('/api/theme/seasonal');
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ christmas: { enabled: false } });
    expect(res.headers.get('cache-control')).toContain('public');
});

test('admin turns it on with a year; everybody sees it; turning off hides the details', async () => {
    const admin = await createAdmin();
    const saved = await seasonal.update(on(), admin._id);
    expect(saved.christmas).toMatchObject({ enabled: true, year: 2027, greetingAr: 'كل عام وأنتم بخير' });
    expect(await Setting.countDocuments({ key: seasonal.KEY })).toBe(1);

    const pub = await call('/api/theme/seasonal');
    expect(pub.body.data.christmas).toMatchObject({ enabled: true, year: 2027, snow: true, santaHat: true, navYear: true });

    await seasonal.update(on({ enabled: false, year: 2028 }), admin._id);
    expect((await call('/api/theme/seasonal')).body.data).toEqual({ christmas: { enabled: false } });
    expect((await seasonal.get({ bypassCache: true })).christmas).toMatchObject({ enabled: false, year: 2028 });
});

test('admin endpoints refuse anonymous callers', async () => {
    expect((await call('/api/admin/theme/seasonal')).status).toBe(401);
    expect((await call('/api/admin/theme/seasonal', 'PUT', on())).status).toBe(401);
    expect(await Setting.countDocuments({ key: seasonal.KEY })).toBe(0);
});

test('bad values are rejected', async () => {
    const admin = await createAdmin();
    await expect(seasonal.update(on({ year: 1999 }), admin._id)).rejects.toMatchObject({ statusCode: 400 });
    await expect(seasonal.update(on({ greetingAr: '<script>x</script>' }), admin._id)).rejects.toMatchObject({ statusCode: 400 });
    await expect(seasonal.update({ christmas: { year: 2027 } }, admin._id)).rejects.toMatchObject({ statusCode: 400 });
    expect(await Setting.countDocuments({ key: seasonal.KEY })).toBe(0);
});

test('default year moves to next year from November', () => {
    expect(seasonal.defaultYear(new Date('2026-12-24T00:00:00Z'))).toBe(2027);
    expect(seasonal.defaultYear(new Date('2027-03-01T00:00:00Z'))).toBe(2027);
});

test('only an admin can read and save it over HTTP; a customer is refused', async () => {
    const admin = await createAdmin();
    const { customer } = await createCustomerWithGroup();
    const adminToken = tokens.sign(admin, 'access', { mfaVerified: true });
    const customerToken = tokens.sign(customer);

    const refused = await call('/api/admin/theme/seasonal', 'PUT', on(), customerToken);
    expect(refused.status).toBe(403);
    expect(await Setting.countDocuments({ key: seasonal.KEY })).toBe(0);

    const saved = await call('/api/admin/theme/seasonal', 'PUT', on({ greetingAr: 'عام سعيد' }), adminToken);
    expect(saved.status).toBe(200);
    expect(saved.headers.get('cache-control')).toContain('no-store');
    expect(saved.body.data.christmas).toMatchObject({ enabled: true, year: 2027, greetingAr: 'عام سعيد' });

    const read = await call('/api/admin/theme/seasonal', 'GET', undefined, adminToken);
    expect(read.status).toBe(200);
    expect(read.body.data.christmas.enabled).toBe(true);

    seasonal._resetCache();
    expect((await call('/api/theme/seasonal')).body.data.christmas).toMatchObject({ enabled: true, greetingAr: 'عام سعيد' });
});
