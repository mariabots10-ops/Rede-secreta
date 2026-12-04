import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  decryptAttachment,
  decryptEnvelope,
  decryptKeyBackup,
  encryptAttachment,
  encryptKeyBackup,
  encryptMessage,
  generateDeviceKeyPair,
  generateIdentityKeyPair,
  newRecoveryKey,
  signValue,
  verifyValue,
} from '../src/e2ee/client.js';
import { backupSigningPayload, messageContext, messageSigningPayload } from '../src/e2ee/protocol.js';
import { verifySignature } from '../src/e2ee/verification.js';
import { ctx, setup, teardown, approvedMember, query } from './helpers.js';

let ana, bruno, chatId, anaId, brunoId, anaKeys, brunoKeys;
before(async () => {
  await setup();
  ana = await approvedMember('e2ee_ana');
  bruno = await approvedMember('e2ee_bruno');
  anaId = (await query("SELECT id FROM users WHERE username = 'e2ee_ana'")).rows[0].id;
  brunoId = (await query("SELECT id FROM users WHERE username = 'e2ee_bruno'")).rows[0].id;
  const invitation = (await ana.call('POST', '/api/contacts/invites', {})).body;
  assert.equal((await bruno.call('POST', '/api/contacts/invites/accept', { code: invitation.code })).status, 201);
  chatId = (await ana.call('POST', '/api/chats', { user_id: brunoId })).body.id;
});
after(teardown);

async function registerDevice(account, userId) {
  const identity = await generateIdentityKeyPair();
  const device = await generateDeviceKeyPair();
  const deviceSigning = await generateIdentityKeyPair();
  const deviceId = randomUUID();
  const payload = {
    purpose: 'rede-secreta-device-v1',
    user_id: userId,
    device_id: deviceId,
    encryption_public_jwk: device.publicJwk,
    device_signing_public_jwk: deviceSigning.publicJwk,
  };
  const signature = await signValue(identity.privateKey, payload);
  const response = await account.call('POST', '/api/e2ee/devices', {
    device_id: deviceId,
    signing_public_jwk: identity.publicJwk,
    device_signing_public_jwk: deviceSigning.publicJwk,
    encryption_public_jwk: device.publicJwk,
    signature,
  });
  assert.equal(response.status, 201);
  return {
    deviceId,
    identity,
    device,
    deviceSigning,
  };
}

async function enableE2ee() {
  anaKeys = await registerDevice(ana, anaId);
  // sem dispositivo do contacto a conversa ainda não pode ser cifrada
  assert.equal((await ana.call('GET', `/api/chats/${chatId}/e2ee/devices`)).body.enabled, false);
  brunoKeys = await registerDevice(bruno, brunoId);
  // quando ambos têm dispositivo a E2EE ativa-se sozinha, sem aprovação manual
  const autoDirectory = (await ana.call('GET', `/api/chats/${chatId}/e2ee/devices`)).body;
  assert.deepEqual([autoDirectory.enabled, autoDirectory.approved_by_me, autoDirectory.approved_by_peer], [true, true, true]);
  const recoveryKey = newRecoveryKey();
  const keyBundle = {
    version: 1,
    userId: anaId,
    identityPublicJwk: anaKeys.identity.publicJwk,
    identityPrivatePkcs8: anaKeys.identity.privatePkcs8,
    devices: [{ deviceId: anaKeys.deviceId, encryptionPublicJwk: anaKeys.device.publicJwk }],
  };
  const backup = await encryptKeyBackup({ userId: anaId, recoveryKey, keyBundle });
  const signature = await signValue(anaKeys.identity.privateKey, backupSigningPayload(anaId, backup));
  assert.equal((await ana.call('PUT', '/api/e2ee/backup', { backup, signature })).status, 200);
  const remoteBackup = (await ana.call('GET', '/api/e2ee/me')).body.identity;
  assert.ok(!JSON.stringify(remoteBackup).includes(anaKeys.identity.privatePkcs8));
  assert.deepEqual(await decryptKeyBackup({
    userId: anaId,
    recoveryKey,
    backup: remoteBackup.recovery_backup,
    signature: remoteBackup.recovery_backup_signature,
    signingPublicJwk: anaKeys.identity.publicJwk,
  }), keyBundle);
  await assert.rejects(decryptKeyBackup({
    userId: anaId,
    recoveryKey: newRecoveryKey(),
    backup: remoteBackup.recovery_backup,
    signature: remoteBackup.recovery_backup_signature,
    signingPublicJwk: anaKeys.identity.publicJwk,
  }));
  // o endpoint manual continua válido e idempotente
  const manual = await ana.call('POST', `/api/chats/${chatId}/e2ee/enable`, {});
  assert.deepEqual(manual.body, { enabled: true, approved_by_me: true, approved_by_peer: true });
}

test('E2EE ativa-se automaticamente com dispositivos de ambos, cifra anexos e preserva o uso único fora do áudio', async () => {
  await enableE2ee();
  const directory = (await ana.call('GET', `/api/chats/${chatId}/e2ee/devices`)).body;
  assert.equal(directory.enabled, true);
  const recipients = directory.devices.map((device) => ({
    user_id: device.user_id,
    device_id: device.device_id,
    public_key_jwk: device.encryption_public_jwk,
  }));
  const clientId = randomUUID();
  const plaintext = 'segredo que o servidor nunca deve conseguir ler';
  const encryptedPayload = await encryptMessage({
    chatId,
    clientId,
    senderId: anaId,
    senderDeviceId: anaKeys.deviceId,
    senderPrivateKey: anaKeys.deviceSigning.privateKey,
    plaintext: { text: plaintext, attachments: [] },
    recipients,
  });

  const tampered = structuredClone(encryptedPayload);
  tampered.envelopes[brunoKeys.deviceId].signature = 'A'.repeat(86);
  assert.equal((await ana.call('POST', `/api/chats/${chatId}/messages`, {
    client_id: randomUUID(), encrypted_payload: tampered,
  })).status, 400);
  assert.equal((await ana.call('POST', `/api/chats/${chatId}/messages`, {
    client_id: randomUUID(), body: plaintext,
  })).status, 409);

  const uploadId = randomUUID();
  const originalBytes = Buffer.from('imagem de teste confidencial');
  const encryptedFile = await encryptAttachment({ bytes: originalBytes, uploadId });
  const upload = await ana.raw(
    'PUT',
    `/api/chats/${chatId}/attachments/${uploadId}`,
    Buffer.from(encryptedFile.ciphertext),
  );
  assert.equal(upload.status, 201);
  const attachment = {
    id: upload.body.id,
    upload_id: uploadId,
    key: encryptedFile.key,
    iv: encryptedFile.iv,
    name: 'confidencial.txt',
    type: 'text/plain',
    size: originalBytes.length,
  };
  const messagePayload = await encryptMessage({
    chatId,
    clientId,
    senderId: anaId,
    senderDeviceId: anaKeys.deviceId,
    senderPrivateKey: anaKeys.deviceSigning.privateKey,
    plaintext: { text: plaintext, attachments: [attachment] },
    recipients,
  });
  for (const [deviceId, envelope] of Object.entries(messagePayload.envelopes)) {
    const recipient = recipients.find((item) => item.device_id === deviceId);
    const context = messageContext({
      chatId,
      clientId,
      senderId: anaId,
      senderDeviceId: anaKeys.deviceId,
      recipientUserId: recipient.user_id,
      recipientDeviceId: deviceId,
    });
    const signed = messageSigningPayload(context, envelope.enc, envelope.ct);
    assert.equal(await verifyValue(anaKeys.deviceSigning.publicJwk, signed, envelope.signature), true);
    assert.equal(verifySignature(anaKeys.deviceSigning.publicJwk, signed, envelope.signature), true);
  }
  const persistedDeviceKey = (await query('SELECT signing_public_jwk FROM e2ee_devices WHERE device_id = $1', [anaKeys.deviceId])).rows[0].signing_public_jwk;
  for (const [deviceId, envelope] of Object.entries(messagePayload.envelopes)) {
    const recipient = recipients.find((item) => item.device_id === deviceId);
    const signed = messageSigningPayload(messageContext({
      chatId, clientId, senderId: anaId, recipientUserId: recipient.user_id, recipientDeviceId: deviceId,
      senderDeviceId: anaKeys.deviceId,
    }), envelope.enc, envelope.ct);
    assert.equal(verifySignature(persistedDeviceKey, signed, envelope.signature), true);
  }
  const sent = await ana.call('POST', `/api/chats/${chatId}/messages`, {
    client_id: clientId,
    encrypted_payload: messagePayload,
    attachment_ids: [attachment.id],
  });
  assert.equal(sent.status, 201, JSON.stringify(sent.body));
  assert.equal(sent.body.message.body, null);
  assert.equal(sent.body.message.encrypted, true);

  const stored = await query('SELECT body, encrypted_payload::text AS payload FROM private_messages WHERE id = $1', [sent.body.message.id]);
  assert.equal(stored.rows[0].body, null);
  assert.ok(!stored.rows[0].payload.includes(plaintext));
  const storedAttachment = await query('SELECT ciphertext FROM private_attachments WHERE id = $1', [attachment.id]);
  assert.notDeepEqual(Buffer.from(storedAttachment.rows[0].ciphertext), originalBytes);
  assert.equal((await ana.raw('GET', `/api/chats/${chatId}/attachments/${attachment.id}`)).status, 404);
  assert.equal((await ctx.admin.raw('GET', `/api/chats/${chatId}/attachments/${attachment.id}`)).status, 404);
  const download = await bruno.raw('GET', `/api/chats/${chatId}/attachments/${attachment.id}`);
  assert.equal(download.status, 200);
  assert.equal(download.headers.get('cache-control'), 'no-store, private');
  const decryptedFile = await decryptAttachment({
    ciphertext: download.bytes,
    uploadId,
    key: encryptedFile.key,
    iv: encryptedFile.iv,
  });
  assert.deepEqual(Buffer.from(decryptedFile), originalBytes);
  assert.equal((await bruno.raw('GET', `/api/chats/${chatId}/attachments/${attachment.id}`)).status, 404);

  const audioUploadId = randomUUID();
  const audioBytes = Buffer.from('audio cifrado de teste');
  const encryptedAudio = await encryptAttachment({ bytes: audioBytes, uploadId: audioUploadId });
  const audioUpload = await ana.raw(
    'PUT',
    `/api/chats/${chatId}/attachments/${audioUploadId}`,
    Buffer.from(encryptedAudio.ciphertext),
    'application/octet-stream',
    { 'x-attachment-playback': 'replayable' },
  );
  assert.equal(audioUpload.status, 201);
  const audioMetadata = {
    id: audioUpload.body.id, upload_id: audioUploadId, key: encryptedAudio.key, iv: encryptedAudio.iv,
    name: 'mensagem-de-audio.webm', type: 'audio/webm', size: audioBytes.length,
  };
  const audioClientId = randomUUID();
  const encryptedAudioMessage = await encryptMessage({
    chatId, clientId: audioClientId, senderId: anaId, senderDeviceId: anaKeys.deviceId,
    senderPrivateKey: anaKeys.deviceSigning.privateKey,
    plaintext: { text: '', attachments: [audioMetadata] }, recipients,
  });
  const audioSent = await ana.call('POST', `/api/chats/${chatId}/messages`, {
    client_id: audioClientId, encrypted_payload: encryptedAudioMessage, attachment_ids: [audioMetadata.id],
  });
  assert.equal(audioSent.status, 201, JSON.stringify(audioSent.body));
  assert.equal((await query('SELECT playback_enabled FROM private_attachments WHERE id = $1', [audioMetadata.id])).rows[0].playback_enabled, true);
  for (const account of [ana, bruno, bruno]) {
    const audioDownload = await account.raw('GET', `/api/chats/${chatId}/attachments/${audioMetadata.id}`);
    assert.equal(audioDownload.status, 200);
    assert.deepEqual(Buffer.from(await decryptAttachment({
      ciphertext: audioDownload.bytes, uploadId: audioUploadId, key: encryptedAudio.key, iv: encryptedAudio.iv,
    })), audioBytes);
  }

  const received = (await bruno.call('GET', `/api/chats/${chatId}/messages`)).body.messages.find((item) => item.id === sent.body.message.id);
  const decrypted = await decryptEnvelope({
    chatId,
    clientId,
    senderId: anaId,
    senderDeviceId: anaKeys.deviceId,
    recipientUserId: brunoId,
    recipientDeviceId: brunoKeys.deviceId,
    senderPublicJwk: directory.devices.find((item) => item.device_id === anaKeys.deviceId).signing_public_jwk,
    recipientPrivateKey: brunoKeys.device.privateKey,
    envelope: received.encrypted_payload.envelopes[brunoKeys.deviceId],
  });
  assert.equal(decrypted.text, plaintext);
  assert.equal((await ana.call('PATCH', `/api/chats/${chatId}/messages/${sent.body.message.id}`, { body: 'alterar' })).status, 409);

  const expiringUploadId = randomUUID();
  const expiringFile = await encryptAttachment({ bytes: originalBytes, uploadId: expiringUploadId });
  const expiringUpload = await ana.raw(
    'PUT',
    `/api/chats/${chatId}/attachments/${expiringUploadId}`,
    Buffer.from(expiringFile.ciphertext),
  );
  assert.equal(expiringUpload.status, 201);
  const expiringMetadata = {
    id: expiringUpload.body.id,
    upload_id: expiringUploadId,
    key: expiringFile.key,
    iv: expiringFile.iv,
    name: 'expira.txt',
    type: 'text/plain',
    size: originalBytes.length,
  };
  const expiringClientId = randomUUID();
  const expiringPayload = await encryptMessage({
    chatId,
    clientId: expiringClientId,
    senderId: anaId,
    senderDeviceId: anaKeys.deviceId,
    senderPrivateKey: anaKeys.deviceSigning.privateKey,
    plaintext: { text: '', attachments: [expiringMetadata] },
    recipients,
  });
  const expiringMessage = await ana.call('POST', `/api/chats/${chatId}/messages`, {
    client_id: expiringClientId,
    encrypted_payload: expiringPayload,
    attachment_ids: [expiringMetadata.id],
  });
  assert.equal(expiringMessage.status, 201);
  await query("UPDATE private_attachments SET expires_at = now() - interval '1 second' WHERE id = $1", [expiringMetadata.id]);
  assert.equal((await bruno.raw('GET', `/api/chats/${chatId}/attachments/${expiringMetadata.id}`)).status, 404);
  const { cleanupExpiredAttachments } = await import('../src/modules/chats/attachments-cleanup.js');
  assert.equal(await cleanupExpiredAttachments(), 1);
  assert.equal((await query('SELECT id FROM private_attachments WHERE id = $1', [expiringMetadata.id])).rowCount, 0);

  assert.equal((await ana.call('DELETE', `/api/e2ee/devices/${brunoKeys.deviceId}`)).status, 404);
  assert.equal((await bruno.call('DELETE', `/api/e2ee/devices/${brunoKeys.deviceId}`)).status, 200);
  const revokedDirectory = (await bruno.call('GET', `/api/chats/${chatId}/e2ee/devices`)).body;
  assert.ok(revokedDirectory.devices.find((device) => device.device_id === brunoKeys.deviceId).revoked_at);
  const revokedClientId = randomUUID();
  const forgedByRevokedDevice = await encryptMessage({
    chatId,
    clientId: revokedClientId,
    senderId: brunoId,
    senderDeviceId: brunoKeys.deviceId,
    senderPrivateKey: brunoKeys.deviceSigning.privateKey,
    plaintext: { text: 'dispositivo revogado', attachments: [] },
    recipients: revokedDirectory.devices.filter((device) => !device.revoked_at).map((device) => ({
      user_id: device.user_id,
      device_id: device.device_id,
      public_key_jwk: device.encryption_public_jwk,
    })),
  });
  assert.equal((await bruno.call('POST', `/api/chats/${chatId}/messages`, {
    client_id: revokedClientId,
    encrypted_payload: forgedByRevokedDevice,
  })).status, 403);

});
