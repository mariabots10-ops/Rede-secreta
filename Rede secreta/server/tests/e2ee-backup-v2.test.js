import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { encryptKeyBackup, generateDeviceKeyPair, generateIdentityKeyPair, newRecoveryKey, signValue } from '../src/e2ee/client.js';
import { backupSigningPayload, legacyBackupRemovalPayload } from '../src/e2ee/protocol.js';
import { setup, teardown, approvedMember, query } from './helpers.js';

let ana, anaId, identity;
before(async () => {
  await setup();
  ana = await approvedMember('bkp_ana');
  anaId = (await query("SELECT id FROM users WHERE username = 'bkp_ana'")).rows[0].id;
  identity = await generateIdentityKeyPair();
  const device = await generateDeviceKeyPair();
  const deviceSigning = await generateIdentityKeyPair();
  const deviceId = randomUUID();
  const signature = await signValue(identity.privateKey, {
    purpose: 'rede-secreta-device-v1', user_id: anaId, device_id: deviceId,
    encryption_public_jwk: device.publicJwk, device_signing_public_jwk: deviceSigning.publicJwk,
  });
  assert.equal((await ana.call('POST', '/api/e2ee/devices', {
    device_id: deviceId, signing_public_jwk: identity.publicJwk,
    device_signing_public_jwk: deviceSigning.publicJwk, encryption_public_jwk: device.publicJwk, signature,
  })).status, 201);
});
after(teardown);

const makeBackup = async (key) => {
  const backup = await encryptKeyBackup({ userId: anaId, recoveryKey: key, keyBundle: { version: 1, userId: anaId, devices: [] } });
  return { backup, signature: await signValue(identity.privateKey, backupSigningPayload(anaId, backup)) };
};

test('cópia v2 (chave aleatória) coexiste com a antiga; a antiga só sai com pedido assinado e depois a v2 fica fixa', async () => {
  // cópia antiga (derivada da senha)
  assert.equal((await ana.call('PUT', '/api/e2ee/backup', await makeBackup(newRecoveryKey()))).status, 200);
  // remover a antiga sem v2: recusado
  const earlySig = await signValue(identity.privateKey, legacyBackupRemovalPayload(anaId));
  assert.equal((await ana.call('POST', '/api/e2ee/backup-legacy/remove', { signature: earlySig })).status, 409);
  // v2 com assinatura inválida: recusada
  const bad = await makeBackup(newRecoveryKey());
  assert.equal((await ana.call('PUT', '/api/e2ee/backup-v2', { ...bad, signature: 'A'.repeat(86) })).status, 400);
  // v2 válida; pode ser reemitida enquanto a antiga existir (o utilizador ainda não confirmou)
  assert.equal((await ana.call('PUT', '/api/e2ee/backup-v2', await makeBackup(newRecoveryKey()))).status, 200);
  const second = await makeBackup(newRecoveryKey());
  assert.equal((await ana.call('PUT', '/api/e2ee/backup-v2', second)).status, 200);
  let me = (await ana.call('GET', '/api/e2ee/me')).body.identity;
  assert.ok(me.recovery_backup && me.recovery_backup_v2);
  assert.deepEqual(me.recovery_backup_v2, second.backup);
  // pedido de remoção assinado por outra identidade: recusado e nada se apaga
  const other = await generateIdentityKeyPair();
  const forged = await signValue(other.privateKey, legacyBackupRemovalPayload(anaId));
  assert.equal((await ana.call('POST', '/api/e2ee/backup-legacy/remove', { signature: forged })).status, 400);
  me = (await ana.call('GET', '/api/e2ee/me')).body.identity;
  assert.ok(me.recovery_backup);
  // remoção legítima
  const sig = await signValue(identity.privateKey, legacyBackupRemovalPayload(anaId));
  assert.equal((await ana.call('POST', '/api/e2ee/backup-legacy/remove', { signature: sig })).status, 200);
  me = (await ana.call('GET', '/api/e2ee/me')).body.identity;
  assert.equal(me.recovery_backup, null);
  assert.deepEqual(me.recovery_backup_v2, second.backup);
  // depois de confirmada, a v2 não é substituída em silêncio
  assert.equal((await ana.call('PUT', '/api/e2ee/backup-v2', await makeBackup(newRecoveryKey()))).status, 409);
});
