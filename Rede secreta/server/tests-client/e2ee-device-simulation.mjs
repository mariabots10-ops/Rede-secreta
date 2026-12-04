// Simulação do cliente (web/app.js) com criptografia real e um servidor falso em memória.
// Uso: node tests-client/e2ee-device-simulation.mjs
import fs from 'node:fs';
import assert from 'node:assert/strict';
import * as RealE2EE from '../src/e2ee/client.js';
import { backupSigningPayload } from '../src/e2ee/protocol.js';

const src = fs.readFileSync(new URL('../../web/app.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const slice = (from, to) => { const a = src.indexOf(from); const b = src.indexOf(to, a); assert.ok(a >= 0 && b > a, from); return src.slice(a, b); };
const code = [
  slice('function showRecoveryKey(', 'async function saveRecoveryBackup('),
  slice('async function saveRecoveryBackup(', 'async function registerLocalDevice('),
  slice('async function registerLocalDevice(', 'function e2eeError('),
  slice('function e2eeError(', 'async function reauthorizeE2eeDevice('),
].join('\n');

function makeEnv() {
  const dom = {};
  const el = (id) => (dom[id] ||= { value: '', open: false, classList: { _h: new Set(['hidden']), remove(c) { this._h.delete(c); }, add(c) { this._h.add(c); }, toggle(c, on) { on ? this._h.add(c) : this._h.delete(c); } } });
  const server = { identity: null, devices: [], calls: [] };
  let local = null;
  const E2EE = { ...RealE2EE, loadLocalKeyBundle: async () => (local ? structuredClone(local) : null), saveLocalKeyBundle: async (b) => { local = structuredClone(b); } };
  const state = { user: { id: 'user-1' }, e2eePassword: '', e2eeDerivedKey: '', e2eeRecoveryKey: '', e2eeReauthorize: false };
  const errors = [];
  const fetchJson = async (url, opts = {}) => {
    const body = opts.body ? JSON.parse(opts.body) : null;
    server.calls.push(`${opts.method || 'GET'} ${url}`);
    const id = server.identity;
    if (url.endsWith('/e2ee/me')) return { identity: id && structuredClone(id), devices: structuredClone(server.devices) };
    if (url.endsWith('/e2ee/devices') && opts.method === 'POST') {
      const ok = await RealE2EE.verifyValue(body.signing_public_jwk, {
        purpose: 'rede-secreta-device-v1', user_id: 'user-1', device_id: body.device_id,
        encryption_public_jwk: body.encryption_public_jwk, device_signing_public_jwk: body.device_signing_public_jwk,
      }, body.signature);
      assert.ok(ok, 'assinatura do dispositivo inválida');
      server.identity ||= { signing_public_jwk: body.signing_public_jwk, recovery_backup: null, recovery_backup_signature: null, recovery_backup_v2: null, recovery_backup_v2_signature: null };
      const row = server.devices.find((d) => d.device_id === body.device_id);
      if (row) { assert.ok(!row.revoked_at); row.signing_public_jwk = body.device_signing_public_jwk; row.signature = body.signature; }
      else server.devices.push({ device_id: body.device_id, encryption_public_jwk: body.encryption_public_jwk, signing_public_jwk: body.device_signing_public_jwk, signature: body.signature, revoked_at: null });
      return {};
    }
    if (url.endsWith('/e2ee/backup') && opts.method === 'PUT') { id.recovery_backup = body.backup; id.recovery_backup_signature = body.signature; return {}; }
    if (url.endsWith('/e2ee/backup-v2') && opts.method === 'PUT') {
      if (id.recovery_backup_v2 && !id.recovery_backup) throw new Error('409 v2 fixa');
      id.recovery_backup_v2 = body.backup; id.recovery_backup_v2_signature = body.signature; return {};
    }
    if (url.endsWith('/e2ee/backup-legacy/remove') && opts.method === 'POST') {
      assert.ok(id.recovery_backup_v2, 'v2 tem de existir');
      assert.ok(await RealE2EE.verifyValue(id.signing_public_jwk, { purpose: 'rede-secreta-legacy-backup-removal-v1', user_id: 'user-1' }, body.signature));
      id.recovery_backup = null; id.recovery_backup_signature = null; return {};
    }
    throw new Error('rota inesperada ' + url);
  };
  const autoRecoveryKey = async () => {
    if (state.e2eeDerivedKey) return state.e2eeDerivedKey;
    if (!state.e2eePassword) return '';
    return (state.e2eeDerivedKey = await RealE2EE.deriveRecoveryKey(state.e2eePassword, state.user.id));
  };
  const factory = new Function('state', '$', 'fetchJson', 'E2EE', 'API_BASE', 'showE2eeReauthPrompt', 'autoRecoveryKey', 'showError',
    `${code}\nreturn { ensureLocalE2eeDevice, decryptBackupWithCandidates, upgradeRecoveryBackup, confirmRecoveryKeySaved };`);
  const api = factory(state, (sel) => el(sel.slice(1)), fetchJson, E2EE, '/api', () => {}, autoRecoveryKey, (_n, m) => errors.push(m));
  return { ...api, state, server, dom, el, errors, getLocal: () => local, setLocal: (b) => { local = structuredClone(b); } };
}
const setPw = (env, pw = 'senha-forte-123') => { env.state.e2eePassword = pw; env.state.e2eeDerivedKey = ''; };
const noPw = (env) => { env.state.e2eePassword = ''; env.state.e2eeDerivedKey = ''; };

// conta com a cópia de recuperação automática (protegida pela senha), como no fluxo normal
async function legacyAccount(pw = 'senha-forte-123') {
  const env = makeEnv(); setPw(env, pw); await env.ensureLocalE2eeDevice();
  return env;
}

const results = [];
const t = async (name, fn) => { try { await fn(); results.push(['OK  ', name]); } catch (e) { results.push(['FAIL', name + ' -> ' + e.message]); } };

await t('N1 conta nova com senha: cópia criada sozinha, sem mostrar nem pedir chave; identidade privada não fica no dispositivo', async () => {
  const env = await legacyAccount();
  assert.equal(env.server.devices.length, 1);
  assert.ok(env.server.identity.recovery_backup);
  assert.equal(env.server.identity.recovery_backup_v2, null);
  assert.equal(env.dom['chat-recovery-created-key']?.value ?? '', '', 'nenhuma chave mostrada');
  assert.equal(env.state.e2eeRecoveryKey, '');
  assert.equal(env.getLocal().identityPrivatePkcs8, undefined);
});
await t('N2 conta nova com sessão restaurada (sem senha): mensagens funcionam; a cópia fica para o próximo login e a identidade não se perde', async () => {
  const env = makeEnv(); noPw(env);
  await env.ensureLocalE2eeDevice();
  assert.equal(env.server.devices.length, 1);
  assert.equal(env.server.identity.recovery_backup, null, 'ainda sem cópia');
  assert.ok(env.getLocal().identityPrivatePkcs8, 'identidade mantida localmente até existir cópia');
  assert.equal(env.state.e2eeRecoveryKey, '');
  setPw(env); await env.ensureLocalE2eeDevice();
  assert.ok(env.server.identity.recovery_backup, 'cópia criada no login seguinte');
  assert.equal(env.getLocal().identityPrivatePkcs8, undefined);
  assert.equal(env.server.devices.length, 1, 'sem dispositivos duplicados');
});

await t('S2 sessão restaurada SEM senha com dispositivo saudável: não pede nada nem escreve no servidor', async () => {
  const env = await legacyAccount(); noPw(env); env.server.calls.length = 0;
  await env.ensureLocalE2eeDevice();
  assert.deepEqual(env.server.calls, ['GET /api/e2ee/me']);
});
await t('S3 dispositivo revogado (conta antiga): sem ação NÃO reinscreve; com senha reautoriza, mantém chaves antigas e NÃO altera a cópia', async () => {
  const env = await legacyAccount();
  const oldId = env.getLocal().localDeviceId; const before = JSON.stringify(env.server.identity.recovery_backup);
  env.server.devices[0].revoked_at = '2026-11-14T17:49:00Z'; noPw(env);
  await assert.rejects(env.ensureLocalE2eeDevice(), (e) => e.code === 'E2EE_DEVICE_REVOKED');
  assert.equal(env.server.devices.length, 1);
  env.state.e2eeReauthorize = true; setPw(env);
  await env.ensureLocalE2eeDevice();
  assert.equal(env.server.devices.length, 2);
  const local = env.getLocal();
  assert.notEqual(local.localDeviceId, oldId);
  assert.ok(local.devices.find((d) => d.deviceId === oldId && d.encryptionPrivatePkcs8));
  assert.equal(JSON.stringify(env.server.identity.recovery_backup), before);
  assert.equal(local.identityPrivatePkcs8, undefined);
});
await t('S3b revogado + login com senha acabada de digitar: reautoriza sozinho, sem pedir nada e sem alterar a cópia', async () => {
  const env = await legacyAccount(); const before = JSON.stringify(env.server.identity.recovery_backup);
  env.server.devices[0].revoked_at = '2026-11-14T17:49:00Z'; setPw(env);
  await env.ensureLocalE2eeDevice();
  assert.equal(env.server.devices.length, 2);
  assert.equal(JSON.stringify(env.server.identity.recovery_backup), before);
  assert.equal(env.getLocal().identityPrivatePkcs8, undefined);
});
await t('S4 campo manual com valor errado + senha correta: usa a chave derivada (não fica preso)', async () => {
  const env = await legacyAccount(); env.server.devices[0].revoked_at = 'x'; env.state.e2eeReauthorize = true;
  env.el('chat-recovery-key').value = 'chave-errada-colada-pelo-gestor';
  await env.ensureLocalE2eeDevice(); assert.equal(env.server.devices.length, 2);
});
await t('S5 dispositivo antigo sem chave de assinatura: sem senha pede reautenticação; com senha atualiza no MESMO device_id', async () => {
  const env = await legacyAccount();
  const local = env.getLocal(); const id = local.localDeviceId; delete local.devices[0].signingPrivatePkcs8; delete local.devices[0].signingPublicJwk; env.setLocal(local);
  env.server.devices[0].signing_public_jwk = null; noPw(env);
  await assert.rejects(env.ensureLocalE2eeDevice(), (e) => e.code === 'E2EE_NEEDS_REAUTH');
  assert.equal(env.server.devices.length, 1);
  setPw(env); await env.ensureLocalE2eeDevice();
  assert.equal(env.server.devices.length, 1); assert.equal(env.server.devices[0].device_id, id);
  assert.ok(env.server.devices[0].signing_public_jwk); assert.ok(env.getLocal().devices[0].signingPrivatePkcs8);
});
await t('S6 navegador novo (conta antiga) + senha restaura; sem senha pede reautenticação', async () => {
  const env = await legacyAccount(); env.setLocal(null); noPw(env);
  await assert.rejects(env.ensureLocalE2eeDevice(), (e) => e.code === 'E2EE_NEEDS_REAUTH');
  assert.equal(env.getLocal(), null);
  setPw(env); await env.ensureLocalE2eeDevice(); assert.equal(env.server.devices.length, 2);
});
await t('S7 cópia ilegível (senha mudou) com identidade ainda local: mantém a identidade local e NÃO substitui a cópia', async () => {
  const env = await legacyAccount('senha-antiga');
  const restored = await env.decryptBackupWithCandidates({ identity: env.server.identity }, [await RealE2EE.deriveRecoveryKey('senha-antiga', 'user-1')]);
  const local = env.getLocal(); local.identityPrivatePkcs8 = restored.bundle.identityPrivatePkcs8; env.setLocal(local);
  const before = JSON.stringify(env.server.identity.recovery_backup);
  setPw(env, 'senha-NOVA'); await env.ensureLocalE2eeDevice();
  assert.ok(env.getLocal().identityPrivatePkcs8);
  assert.equal(JSON.stringify(env.server.identity.recovery_backup), before);
});

await t('M1 migração: senha errada não escreve nada; senha certa cria v2 e mantém a cópia antiga intacta', async () => {
  const env = await legacyAccount('senha-forte-123');
  const legacyBefore = JSON.stringify(env.server.identity.recovery_backup);
  await assert.rejects(env.upgradeRecoveryBackup('senha-errada'));
  assert.equal(env.server.identity.recovery_backup_v2, null);
  const key = await env.upgradeRecoveryBackup('senha-forte-123');
  assert.ok(env.server.identity.recovery_backup_v2);
  assert.equal(JSON.stringify(env.server.identity.recovery_backup), legacyBefore, 'antiga intacta');
  assert.equal(env.dom['chat-recovery-created-key'].value, key);
  const opened = await env.decryptBackupWithCandidates({ identity: { ...env.server.identity, recovery_backup: null, recovery_backup_signature: null } }, [key]);
  assert.ok(opened, 'a chave nova abre a v2');
});
await t('M2 confirmação: chave colada errada não remove nada; certa remove só a cópia antiga; depois só a chave nova restaura', async () => {
  const env = await legacyAccount('senha-forte-123');
  const key = await env.upgradeRecoveryBackup('senha-forte-123');
  env.el('chat-recovery-confirm').value = 'outra-chave';
  assert.equal(await env.confirmRecoveryKeySaved(), false);
  assert.ok(env.server.identity.recovery_backup, 'antiga mantida');
  env.el('chat-recovery-confirm').value = key;
  assert.equal(await env.confirmRecoveryKeySaved(), true);
  assert.equal(env.server.identity.recovery_backup, null);
  assert.ok(env.server.identity.recovery_backup_v2);
  // navegador novo: a senha já não restaura; a chave nova sim
  env.setLocal(null); setPw(env, 'senha-forte-123');
  await assert.rejects(env.ensureLocalE2eeDevice(), (e) => e.code === 'E2EE_UNRESTORABLE');
  env.el('chat-recovery-key').value = key; await env.ensureLocalE2eeDevice();
  assert.equal(env.server.devices.length, 2);
});

for (const [s, n] of results) console.log(s, n);
process.exit(results.some(([s]) => s === 'FAIL') ? 1 : 0);
