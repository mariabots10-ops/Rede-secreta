import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { encryptMessage, generateDeviceKeyPair, generateIdentityKeyPair, signValue } from '../src/e2ee/client.js';
import { ctx, setup, teardown, approvedMember, query } from './helpers.js';

let ana, bruno, chatId, anaId, brunoId, anaKeys, brunoKeys;
before(async () => {
  await setup();
  ana = await approvedMember('leg_ana');
  bruno = await approvedMember('leg_bruno');
  anaId = (await query("SELECT id FROM users WHERE username = 'leg_ana'")).rows[0].id;
  brunoId = (await query("SELECT id FROM users WHERE username = 'leg_bruno'")).rows[0].id;
  const invitation = (await ana.call('POST', '/api/contacts/invites', {})).body;
  assert.equal((await bruno.call('POST', '/api/contacts/invites/accept', { code: invitation.code })).status, 201);
  chatId = (await ana.call('POST', '/api/chats', { user_id: brunoId })).body.id;
});
after(teardown);

async function registerDevice(account, userId, identity = null) {
  const id = identity || await generateIdentityKeyPair();
  const device = await generateDeviceKeyPair();
  const deviceSigning = await generateIdentityKeyPair();
  const deviceId = randomUUID();
  const signature = await signValue(id.privateKey, {
    purpose: 'rede-secreta-device-v1',
    user_id: userId,
    device_id: deviceId,
    encryption_public_jwk: device.publicJwk,
    device_signing_public_jwk: deviceSigning.publicJwk,
  });
  const response = await account.call('POST', '/api/e2ee/devices', {
    device_id: deviceId,
    signing_public_jwk: id.publicJwk,
    device_signing_public_jwk: deviceSigning.publicJwk,
    encryption_public_jwk: device.publicJwk,
    signature,
  });
  assert.equal(response.status, 201);
  return { deviceId, identity: id, device, deviceSigning };
}

async function send(recipientsFrom, text) {
  const directory = (await ana.call('GET', `/api/chats/${chatId}/e2ee/devices`)).body;
  const recipients = directory.devices
    .filter((device) => !device.revoked_at && device.signing_public_jwk && recipientsFrom(device))
    .map((device) => ({ user_id: device.user_id, device_id: device.device_id, public_key_jwk: device.encryption_public_jwk }));
  const clientId = randomUUID();
  const encryptedPayload = await encryptMessage({
    chatId,
    clientId,
    senderId: anaId,
    senderDeviceId: anaKeys.deviceId,
    senderPrivateKey: anaKeys.deviceSigning.privateKey,
    plaintext: { text, attachments: [] },
    recipients,
  });
  return ana.call('POST', `/api/chats/${chatId}/messages`, { client_id: clientId, encrypted_payload: encryptedPayload });
}

test('registo antigo sem chave de assinatura não bloqueia o envio nem é revogado, e pode ser atualizado no mesmo device_id', async () => {
  anaKeys = await registerDevice(ana, anaId);
  brunoKeys = await registerDevice(bruno, brunoId);
  // registo antigo (anterior ao protocolo atual): chave de assinatura nula, nunca revogado
  const legacyDevice = await generateDeviceKeyPair();
  const legacyId = randomUUID();
  await query(
    `INSERT INTO e2ee_devices(device_id, user_id, encryption_public_jwk, signing_public_jwk, signature)
     VALUES($1, $2, $3::jsonb, NULL, $4)`,
    [legacyId, brunoId, JSON.stringify(legacyDevice.publicJwk), 'A'.repeat(86)],
  );

  // antes: 409 "Atualize os dispositivos E2EE" para sempre; agora o envio passa para os dispositivos válidos
  const sent = await send(() => true, 'mensagem com dispositivo antigo pendente');
  assert.equal(sent.status, 201);
  const row = (await query('SELECT revoked_at, signing_public_jwk FROM e2ee_devices WHERE device_id = $1', [legacyId])).rows[0];
  assert.equal(row.revoked_at, null);
  assert.equal(row.signing_public_jwk, null);

  // o dispositivo antigo atualiza-se no mesmo device_id (nova chave de assinatura, assinada pela identidade)
  const newSigning = await generateIdentityKeyPair();
  const signature = await signValue(brunoKeys.identity.privateKey, {
    purpose: 'rede-secreta-device-v1',
    user_id: brunoId,
    device_id: legacyId,
    encryption_public_jwk: legacyDevice.publicJwk,
    device_signing_public_jwk: newSigning.publicJwk,
  });
  const upgraded = await bruno.call('POST', '/api/e2ee/devices', {
    device_id: legacyId,
    signing_public_jwk: brunoKeys.identity.publicJwk,
    device_signing_public_jwk: newSigning.publicJwk,
    encryption_public_jwk: legacyDevice.publicJwk,
    signature,
  });
  assert.ok([200, 201].includes(upgraded.status));
  const after = (await query('SELECT signing_public_jwk, revoked_at FROM e2ee_devices WHERE device_id = $1', [legacyId])).rows[0];
  assert.ok(after.signing_public_jwk);
  assert.equal(after.revoked_at, null);

  // já atualizado, passa a fazer parte dos destinatários obrigatórios: sem o seu envelope o servidor recusa
  const missing = await send((device) => device.device_id !== legacyId, 'sem envelope para o dispositivo atualizado');
  assert.equal(missing.status, 409);
  const complete = await send(() => true, 'com envelope para todos');
  assert.equal(complete.status, 201);
});
