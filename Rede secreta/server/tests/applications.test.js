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
if (!/test/.test(process.env.DATABASE_URL ?? '')) throw new Error('DATABASE_URL tem de apontar para uma base de testes');

const { pool, query } = await import('../src/db.js');
const { migrate } = await import('../src/migrate.js');
const { seedAdmin } = await import('../src/seed.js');
const { default: app } = await import('../src/app.js');
const { decryptProfileData, profileLookupHash } = await import('../src/utils/profile-data.js');

let server, base, admin, secret;
const PASS = 'Senha-Segura-123';

function client() {
  let sid = '', csrf = '';
  const call = async (method, path, body) => {
    const h = { 'content-type': 'application/json', origin: 'http://localhost:3000' };
    if (sid) h.cookie = `sid=${sid}`;
    if (csrf) h['x-csrf-token'] = csrf;
    const res = await fetch(base + path, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
    const c = res.headers.getSetCookie().find((x) => x.startsWith('sid='));
    if (c) sid = c.split(';')[0].slice(4);
    const json = await res.json().catch(() => ({}));
    if (json.csrf) csrf = json.csrf;
    return { status: res.status, body: json };
  };
  return { call };
}
const login = async (u) => { const c = client(); assert.equal((await c.call('POST', '/api/auth/login', { username: u, password: PASS })).status, 200); return c; };

// cria um candidato via convite e devolve o id da candidatura
async function applicant(username, email) {
  const inv = await admin.call('POST', '/api/admin/invites', { kind: 'CODE' });
  const r = await client().call('POST', '/api/auth/register', { invite_code: inv.body.code, username, password: PASS, display_name: 'Candidato',
    email, full_name: 'Nome Teste', phone: '+244923000002', branch: 'Ramo', military_region: 'Região', grade_category: 'Cat', rank: 'Posto', eligibility_confirmed: true });
  assert.equal(r.status, 201);
  const { rows } = await query('SELECT a.id FROM applications a JOIN users u ON u.id = a.user_id WHERE u.username = $1', [username]);
  return rows[0].id;
}
const review = (id, action, reason) => admin.call('POST', `/api/admin/applications/${id}/review`, { action, reason });

before(async () => {
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await migrate();
  await seedAdmin('admin_test', PASS);
  server = app.listen(0);
  base = `http://localhost:${server.address().port}`;
  admin = client();
  await admin.call('POST', '/api/auth/login', { username: 'admin_test', password: PASS });
  secret = (await admin.call('POST', '/api/auth/mfa/setup')).body.secret;
  await admin.call('POST', '/api/auth/mfa/enable', { code: authenticator.generate(secret) });
});
after(async () => { server.close(); await pool.end(); });

test('só quem tem permissão vê candidaturas; a lista traz a ficha', async () => {
  const id = await applicant('cand1');
  const m = await login('cand1');
  assert.equal((await m.call('GET', '/api/admin/applications')).status, 403);
  assert.equal((await client().call('GET', '/api/admin/applications')).status, 401);
  const list = await admin.call('GET', '/api/admin/applications?status=PENDING');
  assert.equal(list.status, 200);
  const row = list.body.applications.find((a) => a.id === id);
  assert.equal(row.full_name, 'Nome Teste');
  const det = await admin.call('GET', `/api/admin/applications/${id}`);
  assert.equal(det.body.application.phone_e164, '+244923000002');
});

test('telefone e email são cifrados e o backfill remove valores legados em claro', async () => {
  const applicationId = await applicant('cand_pii', 'cand_pii@example.test');
  const { rows: [account] } = await query('SELECT user_id FROM applications WHERE id = $1', [applicationId]);
  const email = 'cand_pii@example.test';
  const phone = '+244923000002';
  const { rows: [newProfile] } = await query(
    'SELECT phone_e164, phone_e164_enc, phone_lookup_hash, email, email_enc, email_lookup_hash FROM user_profiles WHERE user_id = $1',
    [account.user_id],
  );
  assert.deepEqual([newProfile.phone_e164, newProfile.email], [null, null]);
  assert.deepEqual([decryptProfileData(newProfile.phone_e164_enc), decryptProfileData(newProfile.email_enc)], [phone, email]);
  assert.deepEqual([newProfile.phone_lookup_hash, newProfile.email_lookup_hash], [profileLookupHash('phone', phone), profileLookupHash('email', email)]);
  await query(
    `UPDATE user_profiles SET phone_e164 = $2, phone_e164_enc = NULL, phone_lookup_hash = NULL,
            email = $3, email_enc = NULL, email_lookup_hash = NULL WHERE user_id = $1`,
    [account.user_id, phone, email],
  );
  await query(
    'UPDATE applications SET phone_e164 = $2, phone_e164_enc = NULL, phone_lookup_hash = NULL WHERE id = $1',
    [applicationId, phone],
  );
  const phoneInvite = await admin.call('POST', '/api/admin/invites', { kind: 'PHONE', phone: '+244923111222' });
  const { rows: [invite] } = await query('SELECT id FROM invitations WHERE id = $1', [phoneInvite.body.id]);
  await query('UPDATE invitations SET phone_e164 = $2, phone_e164_enc = NULL, phone_lookup_hash = NULL WHERE id = $1', [invite.id, '+244923111222']);
  await query(
    `INSERT INTO email_verification_tokens(user_id, email, token_hash, expires_at)
     VALUES($1, $2, $3, now() + interval '30 minutes')`,
    [account.user_id, email, 'legacy-email-token-hash'],
  );
  await query("DELETE FROM schema_migrations WHERE name = 'backfill_013_private_profile_data'");
  await migrate();

  const { rows: [profile] } = await query('SELECT phone_e164, phone_e164_enc, phone_lookup_hash, email, email_enc, email_lookup_hash FROM user_profiles WHERE user_id = $1', [account.user_id]);
  assert.deepEqual([profile.phone_e164, profile.email], [null, null]);
  assert.deepEqual([decryptProfileData(profile.phone_e164_enc), decryptProfileData(profile.email_enc)], [phone, email]);
  assert.deepEqual([profile.phone_lookup_hash, profile.email_lookup_hash], [profileLookupHash('phone', phone), profileLookupHash('email', email)]);
  const { rows: [storedApplication] } = await query('SELECT phone_e164, phone_e164_enc FROM applications WHERE id = $1', [applicationId]);
  assert.deepEqual([storedApplication.phone_e164, decryptProfileData(storedApplication.phone_e164_enc)], [null, phone]);
  const { rows: [storedInvite] } = await query('SELECT phone_e164, phone_e164_enc FROM invitations WHERE id = $1', [invite.id]);
  assert.deepEqual([storedInvite.phone_e164, decryptProfileData(storedInvite.phone_e164_enc)], [null, '+244923111222']);
  const { rows: [verification] } = await query('SELECT email, email_lookup_hash FROM email_verification_tokens WHERE token_hash = $1', ['legacy-email-token-hash']);
  assert.deepEqual([verification.email, verification.email_lookup_hash], [null, profileLookupHash('email', email)]);
});

test('fluxo completo: não aprova sem revisão nem sem motivo; aprovado ganha acesso', async () => {
  const id = await applicant('cand2');
  assert.equal((await review(id, 'APPROVE', 'Elegibilidade confirmada')).status, 409);
  assert.equal((await review(id, 'START_REVIEW')).status, 200);
  assert.equal((await review(id, 'APPROVE')).status, 400);
  const m = await login('cand2');
  assert.equal((await m.call('GET', '/api/private/ping')).status, 403);
  const ok = await review(id, 'APPROVE', 'Elegibilidade confirmada por procedimento autorizado');
  assert.deepEqual([ok.status, ok.body.status], [200, 'APPROVED']);
  assert.equal((await m.call('GET', '/api/private/ping')).status, 200);
  const det = await admin.call('GET', `/api/admin/applications/${id}`);
  assert.deepEqual(det.body.history.map((h) => h.action), ['START_REVIEW', 'APPROVE']);
  assert.equal(det.body.history[1].by, 'admin_test');
});

test('rejeição mantém o candidato sem acesso e é final', async () => {
  const id = await applicant('cand3');
  assert.equal((await review(id, 'REJECT', 'Não foi possível confirmar a elegibilidade')).status, 200);
  const m = await login('cand3');
  assert.equal((await m.call('GET', '/api/private/ping')).status, 403);
  assert.equal((await m.call('GET', '/api/auth/me')).body.user.application_status, 'REJECTED');
  assert.equal((await review(id, 'START_REVIEW')).status, 409);
  assert.equal((await review(id, 'APPROVE', 'tentativa')).status, 409);
});

test('esclarecimento: pedido, resposta do candidato e regresso à fila', async () => {
  const id = await applicant('cand4');
  const m = await login('cand4');
  assert.equal((await m.call('POST', '/api/applications/me/respond', { message: 'não pedido' })).status, 409);
  await review(id, 'START_REVIEW');
  assert.equal((await review(id, 'REQUEST_CLARIFICATION')).status, 400);
  assert.equal((await review(id, 'REQUEST_CLARIFICATION', 'Indique a região militar correta')).status, 200);
  const me = await m.call('GET', '/api/auth/me');
  assert.equal(me.body.user.application_status, 'NEEDS_CLARIFICATION');
  assert.equal(me.body.user.decision_reason, 'Indique a região militar correta');
  assert.equal((await m.call('POST', '/api/applications/me/respond', { message: 'Região corrigida na ficha' })).status, 200);
  const det = await admin.call('GET', `/api/admin/applications/${id}`);
  assert.equal(det.body.application.status, 'PENDING');
  assert.deepEqual(det.body.history.map((h) => h.action), ['START_REVIEW', 'REQUEST_CLARIFICATION', 'CLARIFICATION_RESPONSE']);
});

test('suspensão corta o acesso de imediato; reativação devolve-o', async () => {
  const id = await applicant('cand5');
  await review(id, 'START_REVIEW');
  await review(id, 'APPROVE', 'Elegibilidade confirmada');
  const m = await login('cand5');
  assert.equal((await m.call('GET', '/api/private/ping')).status, 200);
  assert.equal((await review(id, 'SUSPEND', 'Conduta contrária às regras')).status, 200);
  assert.equal((await m.call('GET', '/api/private/ping')).status, 401);
  assert.equal((await client().call('POST', '/api/auth/login', { username: 'cand5', password: PASS })).status, 403);
  assert.equal((await review(id, 'REINSTATE', 'Revisão concluída')).status, 200);
  assert.equal((await (await login('cand5')).call('GET', '/api/private/ping')).status, 200);
});

test('decisões simultâneas: só uma prevalece', async () => {
  const id = await applicant('cand6');
  await review(id, 'START_REVIEW');
  const [a, b] = await Promise.all([review(id, 'APPROVE', 'Aprovar'), review(id, 'REJECT', 'Rejeitar')]);
  assert.deepEqual([a.status, b.status].sort(), [200, 409]);
});

test('não se pode rever a própria candidatura', async () => {
  const { rows: [u] } = await query("SELECT id FROM users WHERE username = 'admin_test'");
  const { rows: [a] } = await query(
    `INSERT INTO applications(user_id, status, full_name, phone_e164, branch, military_region, grade_category, rank, eligibility_confirmed)
     VALUES($1,'UNDER_REVIEW','Admin','+244923000003','x','x','x','x',true) RETURNING id`, [u.id]);
  assert.equal((await review(a.id, 'APPROVE', 'Auto-aprovação')).status, 403);
});

test('bloqueio e banimento revogam sessão e só a ação correspondente reativa a conta', async () => {
  const applicationId = await applicant('cand7');
  await review(applicationId, 'START_REVIEW');
  await review(applicationId, 'APPROVE', 'Elegibilidade confirmada');
  const member = await login('cand7');
  const { rows: [user] } = await query("SELECT id FROM users WHERE username = 'cand7'");

  const profile = await member.call('PATCH', '/api/profile', { avatar_emoji: '🌊' });
  assert.equal(profile.body.profile.avatar_emoji, '🌊');
  for (const avatarEmoji of ['👍🏽', '🇦🇴', '👨🏽‍🚀', '👨‍👩‍👧‍👦', '1️⃣']) {
    const updatedProfile = await member.call('PATCH', '/api/profile', { avatar_emoji: avatarEmoji });
    assert.equal(updatedProfile.status, 200);
    assert.equal(updatedProfile.body.profile.avatar_emoji, avatarEmoji);
  }
  assert.equal((await member.call('PATCH', '/api/profile', { avatar_emoji: '<script>' })).status, 400);
  const blocked = await admin.call('POST', `/api/admin/users/${user.id}/restriction`, { action: 'BLOCK', reason: 'Verificação temporária' });
  assert.equal(blocked.status, 200);
  assert.equal((await member.call('GET', '/api/auth/me')).status, 401);
  assert.equal((await admin.call('POST', `/api/admin/users/${user.id}/restriction`, { action: 'UNBLOCK' })).status, 200);

  const renewed = await login('cand7');
  assert.equal((await admin.call('POST', `/api/admin/users/${user.id}/restriction`, { action: 'BAN', reason: 'Violação grave das regras' })).status, 200);
  assert.equal((await renewed.call('GET', '/api/auth/me')).status, 401);
  assert.equal((await admin.call('POST', `/api/admin/users/${user.id}/restriction`, { action: 'UNBAN' })).status, 200);
  assert.equal((await (await login('cand7')).call('GET', '/api/private/ping')).status, 200);
});

test('pedido de exclusão requer decisão administrativa e anonimiza os dados da conta', async () => {
  await applicant('cand8');
  const member = await login('cand8');
  const { rows: [user] } = await query("SELECT id FROM users WHERE username = 'cand8'");
  const requested = await member.call('POST', '/api/account/deletion-request', { reason: 'Já não pretendo utilizar esta comunidade' });
  assert.equal(requested.status, 201);
  const result = await admin.call('POST', `/api/admin/users/deletion-requests/${requested.body.request.id}/decision`, {
    action: 'APPROVE', reason: 'Pedido confirmado pelo administrador',
  });
  assert.equal(result.status, 200);
  assert.equal((await member.call('GET', '/api/auth/me')).status, 401);
  const { rows: [account] } = await query(
    `SELECT u.deleted_at, p.display_name, p.phone_e164, a.full_name
       FROM users u JOIN user_profiles p ON p.user_id = u.id JOIN applications a ON a.user_id = u.id
      WHERE u.id = $1`,
    [user.id]);
  assert.ok(account.deleted_at);
  assert.equal(account.display_name, 'Conta removida');
  assert.equal(account.phone_e164, null);
  assert.equal(account.full_name, 'Conta removida');
});

test('decisões ficam na auditoria com o autor', async () => {
  const { rows } = await query("SELECT action, meta, actor_id IS NOT NULL AS has_actor FROM audit_logs WHERE action LIKE 'APPLICATION_%' ORDER BY id");
  assert.ok(rows.some((r) => r.action === 'APPLICATION_APPROVE' && r.meta.to === 'APPROVED' && r.has_actor));
  assert.ok(rows.some((r) => r.action === 'APPLICATION_REJECT'));
  assert.ok(rows.some((r) => r.action === 'APPLICATION_SUSPEND'));
});
