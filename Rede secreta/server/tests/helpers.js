import assert from 'node:assert/strict';
import otplib from 'otplib';

process.env.NODE_ENV = 'test';
process.env.APP_ORIGIN = 'http://localhost:3000';
process.env.MFA_ENC_KEY = 'ab'.repeat(32);
process.env.PROFILE_DATA_ENC_KEY = 'cd'.repeat(32);
process.env.PROFILE_LOOKUP_HMAC_KEY = 'ef'.repeat(32);
process.env.AUTH_RATE_MAX = '1000';
const testDatabaseUrl = new URL(process.env.DATABASE_URL ?? 'postgres://invalid/');
const testDatabaseName = decodeURIComponent(testDatabaseUrl.pathname.slice(1));
if (!testDatabaseName.includes('test') || !['localhost', '127.0.0.1', '[::1]'].includes(testDatabaseUrl.hostname)) {
  throw new Error('Os testes destrutivos só podem usar uma base local cujo nome contenha "test"');
}

export const PASS = 'Senha-Segura-123';
export const ORIGIN = process.env.APP_ORIGIN;
export const { authenticator } = otplib;
const db = await import('../src/db.js');
const { migrate } = await import('../src/migrate.js');
const { seedAdmin } = await import('../src/seed.js');
const { default: app } = await import('../src/app.js');
const { attachWs } = await import('../src/ws/hub.js');
export const { pool, query } = db;

export const ctx = { base: '', server: null, admin: null };

export function client() {
  let sid = '', csrf = '';
  const raw = async (method, path, body, contentType = 'application/octet-stream', extraHeaders = {}) => {
    const h = { 'content-type': contentType, origin: ORIGIN, ...extraHeaders };
    if (sid) h.cookie = `sid=${sid}`;
    if (csrf) h['x-csrf-token'] = csrf;
    const res = await fetch(ctx.base + path, { method, headers: h, body });
    const bytes = Buffer.from(await res.arrayBuffer());
    const json = res.headers.get('content-type')?.includes('application/json')
      ? JSON.parse(bytes.toString('utf8'))
      : null;
    if (json?.csrf) csrf = json.csrf;
    return { status: res.status, body: json, bytes, headers: res.headers };
  };
  const call = async (method, path, body) => {
    const h = { 'content-type': 'application/json', origin: ORIGIN };
    if (sid) h.cookie = `sid=${sid}`;
    if (csrf) h['x-csrf-token'] = csrf;
    const res = await fetch(ctx.base + path, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
    const c = res.headers.getSetCookie().find((x) => x.startsWith('sid='));
    if (c) sid = c.split(';')[0].slice(4);
    const json = await res.json().catch(() => ({}));
    if (json.csrf) csrf = json.csrf;
    return { status: res.status, body: json };
  };
  return { call, raw, cookie: () => `sid=${sid}` };
}

export async function setup() {
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await migrate();
  await seedAdmin('admin_test', PASS);
  ctx.server = app.listen(0);
  attachWs(ctx.server);
  ctx.base = `http://localhost:${ctx.server.address().port}`;
  const a = client();
  await a.call('POST', '/api/auth/login', { username: 'admin_test', password: PASS });
  const secret = (await a.call('POST', '/api/auth/mfa/setup')).body.secret;
  await a.call('POST', '/api/auth/mfa/enable', { code: authenticator.generate(secret) });
  ctx.admin = a;
}
export async function teardown() { ctx.server.close(); await pool.end(); }

export async function register(username) {
  const inv = await ctx.admin.call('POST', '/api/admin/invites', { kind: 'CODE' });
  const r = await client().call('POST', '/api/auth/register', { invite_code: inv.body.code, username, password: PASS, display_name: `Nome ${username}`,
    full_name: 'Nome Teste', phone: '+244923000002', branch: 'Ramo', military_region: 'Região', grade_category: 'Cat', rank: 'Posto', eligibility_confirmed: true });
  assert.equal(r.status, 201);
  return (await query('SELECT a.id FROM applications a JOIN users u ON u.id = a.user_id WHERE u.username = $1', [username])).rows[0].id;
}
export async function approvedMember(username) {
  const id = await register(username);
  await ctx.admin.call('POST', `/api/admin/applications/${id}/review`, { action: 'START_REVIEW' });
  await ctx.admin.call('POST', `/api/admin/applications/${id}/review`, { action: 'APPROVE', reason: 'Elegibilidade confirmada' });
  const c = client();
  assert.equal((await c.call('POST', '/api/auth/login', { username, password: PASS })).status, 200);
  return { ...c, id };
}
