import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import otplib from 'otplib';

process.env.NODE_ENV = 'test';
process.env.APP_ORIGIN = 'http://localhost:3000';
process.env.MFA_ENC_KEY = 'ab'.repeat(32);
process.env.PROFILE_DATA_ENC_KEY = 'cd'.repeat(32);
process.env.PROFILE_LOOKUP_HMAC_KEY = 'ef'.repeat(32);
process.env.AUTH_RATE_MAX = '1000';
const { authenticator } = otplib;
if (!/test/.test(process.env.DATABASE_URL ?? '')) throw new Error('DATABASE_URL tem de apontar para uma base de testes (nome com "test")');

const { pool, query } = await import('../src/db.js');
const { migrate } = await import('../src/migrate.js');
const { seedAdmin } = await import('../src/seed.js');
const { default: app } = await import('../src/app.js');
const { randomToken, sha256 } = await import('../src/utils/crypto.js');
const { profileLookupHash } = await import('../src/utils/profile-data.js');

let server, base;
const PASS = 'Senha-Segura-123';
const ficha = (o = {}) => ({ display_name: 'Membro Teste', full_name: 'Nome Completo Teste', phone: '+244 923 000 001',
  branch: 'Ramo X', military_region: 'Região Y', grade_category: 'Cat Z', rank: 'Posto W', eligibility_confirmed: true, password: PASS, ...o });

// cliente HTTP com cookie e CSRF
function client() {
  let sid = '', csrf = '';
  const call = async (method, path, body, { origin = 'http://localhost:3000', withCsrf = true } = {}) => {
    const h = { 'content-type': 'application/json', origin };
    if (sid) h.cookie = `sid=${sid}`;
    if (csrf && withCsrf) h['x-csrf-token'] = csrf;
    const res = await fetch(base + path, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
    const c = res.headers.getSetCookie().find((x) => x.startsWith('sid='));
    if (c) sid = c.split(';')[0].slice(4);
    const json = await res.json().catch(() => ({}));
    if (json.csrf) csrf = json.csrf;
    return { status: res.status, body: json, res };
  };
  return { call, setSid: (s) => (sid = s) };
}

let admin, totpSecret;
async function adminLogin() {
  const a = client();
  const r = await a.call('POST', '/api/auth/login', { username: 'admin_test', password: PASS, totp: authenticator.generate(totpSecret) });
  assert.equal(r.status, 200);
  return a;
}
async function newInvite(a, extra = {}) {
  const r = await a.call('POST', '/api/admin/invites', { kind: 'CODE', ...extra });
  assert.equal(r.status, 201);
  return r.body;
}

before(async () => {
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await migrate();
  await seedAdmin('admin_test', PASS);
  server = app.listen(0);
  base = `http://localhost:${server.address().port}`;
});
after(async () => { server.close(); await pool.end(); });

test('administrador sem MFA não gere convites; com MFA gere', async () => {
  admin = client();
  assert.equal((await admin.call('POST', '/api/auth/login', { username: 'admin_test', password: PASS })).status, 200);
  const denied = await admin.call('POST', '/api/admin/invites', { kind: 'CODE' });
  assert.equal(denied.status, 403);
  assert.equal(denied.body.code, 'MFA_REQUIRED');
  const setup = await admin.call('POST', '/api/auth/mfa/setup');
  totpSecret = setup.body.secret;
  assert.equal((await admin.call('POST', '/api/auth/mfa/enable', { code: authenticator.generate(totpSecret) })).status, 200);
  assert.equal((await admin.call('POST', '/api/admin/invites', { kind: 'CODE' })).status, 201);
  const noTotp = await client().call('POST', '/api/auth/login', { username: 'admin_test', password: PASS });
  assert.equal(noTotp.status, 401);
  assert.equal(noTotp.body.mfa_required, true);
});

test('convite só é guardado como hash', async () => {
  const a = await adminLogin();
  const inv = await newInvite(a);
  const { rows } = await query('SELECT token_hash FROM invitations WHERE id = $1', [inv.id]);
  assert.notEqual(rows[0].token_hash, inv.code);
  assert.equal(rows[0].token_hash.length, 64);
});

test('registo por convite válido cria candidatura PENDING; reutilização falha', async () => {
  const a = await adminLogin();
  const { code } = await newInvite(a);
  const ok = await client().call('POST', '/api/auth/register', ficha({ invite_code: code, username: 'membro1' }));
  assert.equal(ok.status, 201);
  const { rows } = await query("SELECT a.status FROM applications a JOIN users u ON u.id = a.user_id WHERE u.username = 'membro1'");
  assert.equal(rows[0].status, 'PENDING');
  const again = await client().call('POST', '/api/auth/register', ficha({ invite_code: code, username: 'membro2' }));
  assert.equal(again.status, 400);
});

test('convite público valida código, limite de usos e associação', async () => {
  const a = await adminLogin();
  const inv = await a.call('POST', '/api/admin/invites', { kind: 'CODE', ttl_hours: 48, max_uses: 2 });
  assert.equal(inv.status, 201);
  assert.equal(inv.body.max_uses, 2);
  assert.equal(inv.body.uses_count, 0);

  const valid = await client().call('GET', `/api/auth/invite/${encodeURIComponent(inv.body.code)}`);
  assert.equal(valid.status, 200);
  assert.deepEqual([valid.body.valid, valid.body.kind, valid.body.uses_remaining], [true, 'CODE', 2]);

  const first = await client().call('POST', '/api/auth/register', ficha({ invite_code: inv.body.code, username: 'multi1' }));
  const second = await client().call('POST', '/api/auth/register', ficha({ invite_code: inv.body.code, username: 'multi2' }));
  assert.equal(first.status, 201);
  assert.equal(second.status, 201);
  const exhausted = await client().call('POST', '/api/auth/register', ficha({ invite_code: inv.body.code, username: 'multi3' }));
  assert.equal(exhausted.status, 400);

  const { rows: [stored] } = await query('SELECT status, uses_count, max_uses FROM invitations WHERE id = $1', [inv.body.id]);
  assert.deepEqual([stored.status, stored.uses_count, stored.max_uses], ['USED', 2, 2]);
  const applications = await query(
    `SELECT count(*)::int AS count FROM applications a JOIN invitations i ON i.id = a.invitation_id
      WHERE i.id = $1`, [inv.body.id],
  );
  assert.equal(applications.rows[0].count, 2);
});

test('convites público e privado são rejeitados após expiração ou revogação', async () => {
  const a = await adminLogin();
  const inv = await a.call('POST', '/api/admin/invites', { kind: 'CODE', ttl_hours: 48, max_uses: 1 });
  await query("UPDATE invitations SET expires_at = now() - interval '1 minute' WHERE id = $1", [inv.body.id]);
  assert.equal((await client().call('GET', `/api/auth/invite/${encodeURIComponent(inv.body.code)}`)).status, 404);

  const privateInvitation = await a.call('POST', '/api/admin/invites', { kind: 'CODE' });
  assert.equal(privateInvitation.status, 201);
  await a.call('POST', `/api/admin/invites/${privateInvitation.body.id}/revoke`);
  assert.equal((await client().call('GET', `/api/auth/invite/${encodeURIComponent(privateInvitation.body.code)}`)).status, 404);
});

test('email verificado permite redefinir senha com token único e encerra sessões', async () => {
  const { code } = await newInvite(await adminLogin());
  const registration = await client().call('POST', '/api/auth/register', ficha({
    invite_code: code, username: 'mailuser', email: 'mailuser@example.test', avatar_emoji: '🦅',
  }));
  assert.equal(registration.status, 201);
  const { rows: [user] } = await query(
    `SELECT u.id, p.avatar_emoji FROM users u JOIN user_profiles p ON p.user_id = u.id WHERE u.username = 'mailuser'`);
  assert.equal(user.avatar_emoji, '🦅');

  const verificationToken = randomToken();
  await query(
    `INSERT INTO email_verification_tokens(user_id, email_lookup_hash, token_hash, expires_at)
     VALUES($1,$2,$3,now() + interval '30 minutes')`,
    [user.id, profileLookupHash('email', 'mailuser@example.test'), sha256(verificationToken)]);
  const member = client();
  assert.equal((await member.call('POST', '/api/auth/login', { username: 'mailuser', password: PASS })).status, 200);
  assert.equal((await member.call('POST', '/api/auth/email/verify', { token: verificationToken }, { withCsrf: false })).status, 200);
  const { rows: [profile] } = await query('SELECT email_verified_at FROM user_profiles WHERE user_id = $1', [user.id]);
  assert.ok(profile.email_verified_at);

  const resetToken = randomToken();
  await query(
    `INSERT INTO password_reset_tokens(user_id, token_hash, expires_at) VALUES($1,$2,now() + interval '30 minutes')`,
    [user.id, sha256(resetToken)]);
  assert.equal((await member.call('POST', '/api/auth/password/reset', { token: resetToken, password: 'Nova-Senha-Segura-456' }, { withCsrf: false })).status, 200);
  assert.equal((await member.call('GET', '/api/auth/me')).status, 401);
  assert.equal((await client().call('POST', '/api/auth/password/reset', { token: resetToken, password: 'Outra-Senha-Segura-789' })).status, 400);
  assert.equal((await client().call('POST', '/api/auth/login', { username: 'mailuser', password: 'Nova-Senha-Segura-456' })).status, 200);
});

test('convite expirado, revogado e inexistente são rejeitados', async () => {
  const a = await adminLogin();
  const exp = await newInvite(a);
  await query("UPDATE invitations SET expires_at = now() - interval '1 minute' WHERE id = $1", [exp.id]);
  assert.equal((await client().call('POST', '/api/auth/register', ficha({ invite_code: exp.code, username: 'exp1' }))).status, 400);
  const rev = await newInvite(a);
  assert.equal((await a.call('POST', `/api/admin/invites/${rev.id}/revoke`)).status, 200);
  assert.equal((await client().call('POST', '/api/auth/register', ficha({ invite_code: rev.code, username: 'rev1' }))).status, 400);
  assert.equal((await client().call('POST', '/api/auth/register', ficha({ invite_code: 'AAAA-BBBB-CCCC-DDDD', username: 'nop1' }))).status, 400);
});

test('nome de utilizador repetido não consome o convite', async () => {
  const a = await adminLogin();
  const { code } = await newInvite(a);
  assert.equal((await client().call('POST', '/api/auth/register', ficha({ invite_code: code, username: 'membro1' }))).status, 409);
  assert.equal((await client().call('POST', '/api/auth/register', ficha({ invite_code: code, username: 'membro3' }))).status, 201);
});

test('convite por telefone exige o número convidado', async () => {
  const a = await adminLogin();
  const inv = await a.call('POST', '/api/admin/invites', { kind: 'PHONE', phone: '+244 923 111 222' });
  assert.equal(inv.status, 201);
  assert.equal(inv.body.delivery_status, 'NOT_CONFIGURED');
  const bad = await client().call('POST', '/api/auth/register', ficha({ invite_code: inv.body.code, username: 'tel1', phone: '+244923999999' }));
  assert.equal(bad.status, 400);
  const good = await client().call('POST', '/api/auth/register', ficha({ invite_code: inv.body.code, username: 'tel1', phone: '+244923111222' }));
  assert.equal(good.status, 201);
});

test('validação: ficha incompleta e elegibilidade não confirmada', async () => {
  const a = await adminLogin();
  const { code } = await newInvite(a);
  const r1 = await client().call('POST', '/api/auth/register', ficha({ invite_code: code, username: 'val1', eligibility_confirmed: false }));
  assert.equal(r1.status, 400);
  const r2 = await client().call('POST', '/api/auth/register', ficha({ invite_code: code, username: 'val1', rank: '' }));
  assert.equal(r2.status, 400);
});

test('candidato pendente não acede às rotas privadas nem às de administração', async () => {
  const m = client();
  assert.equal((await m.call('POST', '/api/auth/login', { username: 'membro1', password: PASS })).status, 200);
  assert.equal((await m.call('GET', '/api/private/ping')).status, 403);
  assert.equal((await m.call('GET', '/api/admin/invites')).status, 403);
  assert.equal((await client().call('GET', '/api/private/ping')).status, 401);
  assert.equal((await client().call('GET', '/api/admin/invites')).status, 401);
  const me = await m.call('GET', '/api/auth/me');
  assert.equal(me.body.user.application_status, 'PENDING');
});

test('conta aprovada e ativa acede; suspensa perde o acesso de imediato', async () => {
  const m = client();
  await m.call('POST', '/api/auth/login', { username: 'membro1', password: PASS });
  await query("UPDATE users SET status = 'ACTIVE' WHERE username = 'membro1'");
  assert.equal((await m.call('GET', '/api/private/ping')).status, 200);
  assert.equal((await m.call('GET', '/api/admin/invites')).status, 403); // MEMBER sem permissão
  await query("UPDATE users SET status = 'SUSPENDED' WHERE username = 'membro1'");
  assert.equal((await m.call('GET', '/api/private/ping')).status, 401);
  assert.equal((await client().call('POST', '/api/auth/login', { username: 'membro1', password: PASS })).status, 403);
});

test('sessão expira por inatividade e por validade absoluta', async () => {
  const m = client();
  await m.call('POST', '/api/auth/login', { username: 'membro3', password: PASS });
  assert.equal((await m.call('GET', '/api/auth/me')).status, 200);
  await query("UPDATE user_sessions SET last_seen_at = now() - interval '2 hours' WHERE user_id = (SELECT id FROM users WHERE username='membro3')");
  assert.equal((await m.call('GET', '/api/auth/me')).status, 401);
  const n = client();
  await n.call('POST', '/api/auth/login', { username: 'membro3', password: PASS });
  await query("UPDATE user_sessions SET expires_at = now() - interval '1 second' WHERE user_id = (SELECT id FROM users WHERE username='membro3')");
  assert.equal((await n.call('GET', '/api/auth/me')).status, 401);
});

test('bloqueio de sessão exige reautenticação e limite tentativas', async () => {
  const m = client();
  assert.equal((await m.call('POST', '/api/auth/login', { username: 'membro3', password: PASS })).status, 200);
  assert.equal((await m.call('POST', '/api/auth/lock', {})).status, 200);
  assert.equal((await m.call('GET', '/api/private/ping')).status, 423);
  assert.equal((await m.call('POST', '/api/auth/reauth/verify', { code: 'senha-incorreta' })).status, 401);
  for (let i = 0; i < 4; i++) {
    await m.call('POST', '/api/auth/reauth/verify', { code: 'senha-incorreta' });
  }
  assert.equal((await m.call('POST', '/api/auth/reauth/verify', { code: 'senha-incorreta' })).status, 429);

  await query("UPDATE user_sessions SET reauth_locked_until = NULL, reauth_failed_count = 0 WHERE user_id = (SELECT id FROM users WHERE username='membro3')");
  assert.equal((await m.call('POST', '/api/auth/reauth/verify', { code: PASS })).status, 200);
  assert.equal((await m.call('GET', '/api/auth/me')).status, 200);

  const another = client();
  await another.call('POST', '/api/auth/login', { username: 'membro3', password: PASS });
  await another.call('POST', '/api/auth/lock', {});
  assert.equal((await another.call('GET', '/api/auth/me')).status, 200);
  assert.equal((await another.call('GET', '/api/auth/me')).body.reauth_required, true);
});

test('sessão tolera retorno antes de um minuto e bloqueia após um minuto em segundo plano', async () => {
  await query("UPDATE users SET status = 'ACTIVE' WHERE username = 'membro3'");
  const member = client();
  assert.equal((await member.call('POST', '/api/auth/login', { username: 'membro3', password: PASS })).status, 200);
  assert.equal((await member.call('POST', '/api/auth/activity/background', {})).status, 200);
  assert.deepEqual((await member.call('POST', '/api/auth/activity/resume', {})).body, { locked: false });
  assert.equal((await member.call('GET', '/api/auth/me')).status, 200);

  await member.call('POST', '/api/auth/activity/background', {});
  await query("UPDATE user_sessions SET backgrounded_at = now() - interval '61 seconds' WHERE user_id = (SELECT id FROM users WHERE username = 'membro3')");
  const resume = await member.call('POST', '/api/auth/activity/resume', {});
  assert.deepEqual(resume.body, { locked: true, mfa_enabled: false });
  assert.equal((await query("SELECT count(*)::int AS count FROM audit_logs WHERE action = 'SESSION_LOCKED_INACTIVE' AND actor_id = (SELECT id FROM users WHERE username = 'membro3')")).rows[0].count, 1);
  assert.equal((await member.call('GET', '/api/private/ping')).status, 423);
  assert.equal((await member.call('POST', '/api/auth/reauth/verify', { code: PASS })).status, 200);
  assert.equal((await member.call('GET', '/api/private/ping')).status, 200);
});

test('CSRF e origem: pedidos sem token ou de outra origem são recusados', async () => {
  const m = client();
  await m.call('POST', '/api/auth/login', { username: 'membro3', password: PASS });
  assert.equal((await m.call('POST', '/api/auth/logout', null, { withCsrf: false })).status, 403);
  assert.equal((await m.call('POST', '/api/auth/logout', null, { origin: 'http://evil.example' })).status, 403);
  assert.equal((await m.call('POST', '/api/auth/logout')).status, 200);
  assert.equal((await m.call('GET', '/api/auth/me')).status, 401);
});

test('CSP não permite scripts inline e tema é carregado de arquivo próprio', async () => {
  const response = await fetch(`${base}/`);
  const policy = response.headers.get('content-security-policy');
  assert.match(policy, /script-src 'self'/);
  assert.doesNotMatch(policy, /script-src[^;]*unsafe-inline/);
  assert.match(await response.text(), /src="\/theme-init\.js"/);
});

test('bloqueio após 5 falhas de login', async () => {
  for (let i = 0; i < 5; i++) assert.equal((await client().call('POST', '/api/auth/login', { username: 'tel1', password: 'errada-errada-1' })).status, 401);
  assert.equal((await client().call('POST', '/api/auth/login', { username: 'tel1', password: PASS })).status, 429);
});

test('auditoria é imutável', async () => {
  await assert.rejects(query("UPDATE audit_logs SET action = 'x'"), /imutável/);
  await assert.rejects(query('DELETE FROM audit_logs'), /imutável/);
  await assert.rejects(query('TRUNCATE audit_logs'), /imutável/);
});
