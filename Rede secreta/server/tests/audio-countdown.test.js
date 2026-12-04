import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  encryptAttachment, encryptMessage, generateDeviceKeyPair, generateIdentityKeyPair, signValue,
} from '../src/e2ee/client.js';
import { ctx, setup, teardown, approvedMember, query } from './helpers.js';
import { cleanupExpiredAttachments } from '../src/modules/chats/attachments-cleanup.js';

let ana, bruno, chatId, anaId, anaKeys, recipients;
before(async () => {
  await setup();
  ana = await approvedMember('cd_ana');
  bruno = await approvedMember('cd_bruno');
  anaId = (await query("SELECT id FROM users WHERE username = 'cd_ana'")).rows[0].id;
  const brunoId = (await query("SELECT id FROM users WHERE username = 'cd_bruno'")).rows[0].id;
  const invitation = (await ana.call('POST', '/api/contacts/invites', {})).body;
  assert.equal((await bruno.call('POST', '/api/contacts/invites/accept', { code: invitation.code })).status, 201);
  chatId = (await ana.call('POST', '/api/chats', { user_id: brunoId })).body.id;
  const register = async (account, userId) => {
    const identity = await generateIdentityKeyPair();
    const device = await generateDeviceKeyPair();
    const deviceSigning = await generateIdentityKeyPair();
    const deviceId = randomUUID();
    const signature = await signValue(identity.privateKey, {
      purpose: 'rede-secreta-device-v1', user_id: userId, device_id: deviceId,
      encryption_public_jwk: device.publicJwk, device_signing_public_jwk: deviceSigning.publicJwk,
    });
    assert.equal((await account.call('POST', '/api/e2ee/devices', {
      device_id: deviceId, signing_public_jwk: identity.publicJwk, device_signing_public_jwk: deviceSigning.publicJwk,
      encryption_public_jwk: device.publicJwk, signature,
    })).status, 201);
    return { deviceId, deviceSigning };
  };
  anaKeys = await register(ana, anaId);
  await register(bruno, brunoId);
  await ana.call('POST', `/api/chats/${chatId}/e2ee/enable`, {});
  assert.equal((await bruno.call('POST', `/api/chats/${chatId}/e2ee/enable`, {})).body.enabled, true);
  const directory = (await ana.call('GET', `/api/chats/${chatId}/e2ee/devices`)).body;
  recipients = directory.devices.map((d) => ({ user_id: d.user_id, device_id: d.device_id, public_key_jwk: d.encryption_public_jwk }));
});
after(teardown);

async function sendAttachment(mode, name, type) {
  const uploadId = randomUUID();
  const bytes = Buffer.from(`conteudo ${name}`);
  const encrypted = await encryptAttachment({ bytes, uploadId });
  const upload = await ana.raw('PUT', `/api/chats/${chatId}/attachments/${uploadId}`, Buffer.from(encrypted.ciphertext),
    'application/octet-stream', mode ? { 'x-attachment-playback': mode } : {});
  assert.equal(upload.status, 201);
  const metadata = { id: upload.body.id, upload_id: uploadId, key: encrypted.key, iv: encrypted.iv, name, type, size: bytes.length };
  const clientId = randomUUID();
  const payload = await encryptMessage({
    chatId, clientId, senderId: anaId, senderDeviceId: anaKeys.deviceId, senderPrivateKey: anaKeys.deviceSigning.privateKey,
    plaintext: { text: '', attachments: [metadata] }, recipients,
  });
  const sent = await ana.call('POST', `/api/chats/${chatId}/messages`, { client_id: clientId, encrypted_payload: payload, attachment_ids: [metadata.id] });
  assert.equal(sent.status, 201, JSON.stringify(sent.body));
  return { id: metadata.id, messageId: sent.body.message.id, sent: sent.body.message };
}
const row = async (id) => (await query('SELECT expires_at, first_played_at, played_by FROM private_attachments WHERE id = $1', [id])).rows[0];

test('áudio: contagem de 24h parada até o destinatário reproduzir; depois expira e é eliminado', async () => {
  const audio = await sendAttachment('replayable', 'mensagem-de-audio.webm', 'audio/webm');

  // parado: sem expires_at, nem a limpeza nem o tempo o apagam, nem o download começa a contagem
  assert.equal((await row(audio.id)).expires_at, null);
  assert.deepEqual(audio.sent.attachment_states.map((s) => [s.id, s.first_played_at, s.expires_at]), [[audio.id, null, null]]);
  await query("UPDATE private_attachments SET created_at = now() - interval '5 days' WHERE id = $1", [audio.id]);
  await cleanupExpiredAttachments();
  assert.equal((await ana.raw('GET', `/api/chats/${chatId}/attachments/${audio.id}`)).status, 200);
  assert.equal((await bruno.raw('GET', `/api/chats/${chatId}/attachments/${audio.id}`)).status, 200);
  assert.equal((await row(audio.id)).expires_at, null, 'descarregar não pode iniciar a contagem');

  // só o destinatário autenticado da conversa inicia a contagem
  assert.equal((await ana.call('POST', `/api/chats/${chatId}/attachments/${audio.id}/played`, {})).status, 404);
  assert.equal((await ctx.admin.call('POST', `/api/chats/${chatId}/attachments/${audio.id}/played`, {})).status, 404);
  assert.equal((await row(audio.id)).expires_at, null);

  const before = Date.now();
  const played = await bruno.call('POST', `/api/chats/${chatId}/attachments/${audio.id}/played`, {});
  assert.equal(played.status, 200);
  assert.equal(played.body.started, true);
  const remaining = new Date(played.body.expires_at).getTime() - before;
  assert.ok(remaining > 24 * 3600_000 - 60_000 && remaining < 24 * 3600_000 + 60_000, `expira em ~24h (${remaining} ms)`);
  assert.ok((await row(audio.id)).played_by);

  // segundo play não reinicia a contagem
  const again = await bruno.call('POST', `/api/chats/${chatId}/attachments/${audio.id}/played`, {});
  assert.equal(again.body.started, false);
  assert.equal(new Date(again.body.expires_at).getTime(), new Date(played.body.expires_at).getTime());

  // o remetente vê o estado ao listar as mensagens
  const listed = (await ana.call('GET', `/api/chats/${chatId}/messages`)).body.messages.find((m) => m.id === audio.messageId);
  assert.ok(listed.attachment_states[0].first_played_at);

  // passadas as 24h: indisponível para ambos e eliminado
  await query("UPDATE private_attachments SET expires_at = now() - interval '1 second' WHERE id = $1", [audio.id]);
  assert.equal((await bruno.raw('GET', `/api/chats/${chatId}/attachments/${audio.id}`)).status, 404);
  assert.equal((await ana.raw('GET', `/api/chats/${chatId}/attachments/${audio.id}`)).status, 404);
  assert.equal((await bruno.call('POST', `/api/chats/${chatId}/attachments/${audio.id}/played`, {})).status, 404);
  const afterExpiry = (await ana.call('GET', `/api/chats/${chatId}/messages`)).body.messages.find((m) => m.id === audio.messageId);
  assert.deepEqual(afterExpiry.attachment_states, []);
  await cleanupExpiredAttachments();
  assert.equal((await query('SELECT 1 FROM private_attachments WHERE id = $1', [audio.id])).rowCount, 0);
});

test('anexos normais mantêm uso único/24h desde o envio; uploads inválidos e órfãos', async () => {
  const doc = await sendAttachment('once', 'nota.txt', 'text/plain');
  const docRow = await row(doc.id);
  assert.ok(docRow.expires_at, 'anexo normal mantém expiração desde o upload');
  assert.equal((await bruno.call('POST', `/api/chats/${chatId}/attachments/${doc.id}/played`, {})).status, 404);

  const uploadId = randomUUID();
  const enc = await encryptAttachment({ bytes: Buffer.from('x'), uploadId });
  const bad = await ana.raw('PUT', `/api/chats/${chatId}/attachments/${uploadId}`, Buffer.from(enc.ciphertext),
    'application/octet-stream', { 'x-attachment-playback': 'forever' });
  assert.equal(bad.status, 400);

  const orphanId = randomUUID();
  const orphanEnc = await encryptAttachment({ bytes: Buffer.from('orfao'), uploadId: orphanId });
  const orphan = await ana.raw('PUT', `/api/chats/${chatId}/attachments/${orphanId}`, Buffer.from(orphanEnc.ciphertext),
    'application/octet-stream', { 'x-attachment-playback': 'replayable' });
  assert.equal(orphan.status, 201);
  assert.ok((await row(orphan.body.id)).expires_at, 'áudio ainda sem mensagem expira 24h após o upload');
});
