import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID as uuid } from 'node:crypto';
import { ctx, setup, teardown, approvedMember, query, ORIGIN } from './helpers.js';

let ana;
let bruno;
let chatId;
let anaId;
let brunoId;

before(async () => {
  await setup();
  ana = await approvedMember('plain_ana');
  bruno = await approvedMember('plain_bruno');
  anaId = (await query("SELECT id FROM users WHERE username = 'plain_ana'")).rows[0].id;
  brunoId = (await query("SELECT id FROM users WHERE username = 'plain_bruno'")).rows[0].id;
  const invitation = await ana.call('POST', '/api/contacts/invites', {});
  assert.equal((await bruno.call('POST', '/api/contacts/invites/accept', { code: invitation.body.code })).status, 201);
  chatId = (await ana.call('POST', '/api/chats', { user_id: brunoId })).body.id;
});

after(teardown);

async function uploadPlain(bytes, name = 'imagem.png', extraHeaders = {}) {
  const uploadId = uuid();
  const response = await ana.raw(
    'PUT',
    `/api/chats/${chatId}/attachments/${uploadId}`,
    bytes,
    'application/octet-stream',
    { 'x-attachment-encrypted': 'false', 'x-attachment-playback': 'replayable', ...extraHeaders },
  );
  return { uploadId, response };
}

test('anexo em claro: upload, mensagem, listagem e download sem cifragem', async () => {
  const bytes = Buffer.from('conteudo-em-claro');
  const upload = await uploadPlain(bytes);
  assert.equal(upload.response.status, 201, JSON.stringify(upload.response.body));

  const attachment = {
    id: upload.response.body.id,
    name: 'imagem.png',
    type: 'image/png',
    size: bytes.length,
    encrypted: false,
  };
  const sent = await ana.call('POST', `/api/chats/${chatId}/messages`, {
    client_id: uuid(),
    attachment_ids: [attachment.id],
    attachment_metadata: [attachment],
  });
  assert.equal(sent.status, 201, JSON.stringify(sent.body));
  assert.equal(sent.body.message.encrypted, false);
  assert.deepEqual(sent.body.message.attachment_metadata, [attachment]);

  const listed = await bruno.call('GET', `/api/chats/${chatId}/messages`);
  const message = listed.body.messages.find((item) => item.id === sent.body.message.id);
  assert.ok(message);
  assert.deepEqual(message.attachment_metadata, [attachment]);

  const download = await bruno.raw('GET', `/api/chats/${chatId}/attachments/${attachment.id}`);
  assert.equal(download.status, 200);
  assert.deepEqual(download.bytes, bytes);

  const row = await query('SELECT encrypted, ciphertext_size FROM private_attachments WHERE id = $1', [attachment.id]);
  assert.equal(row.rows[0].encrypted, false);
  assert.equal(row.rows[0].ciphertext_size, bytes.length);
});

test('anexo em claro: validações, duplicado, CSRF e autorização', async () => {
  const mismatch = await uploadPlain(Buffer.from('abc'));
  assert.equal(mismatch.response.status, 201);
  const mismatchAttachment = { id: mismatch.response.body.id, name: 'abc.txt', type: 'text/plain', size: 4, encrypted: false };
  assert.equal((await ana.call('POST', `/api/chats/${chatId}/messages`, {
    client_id: uuid(), attachment_ids: [mismatchAttachment.id], attachment_metadata: [mismatchAttachment],
  })).status, 400);

  const duplicateId = uuid();
  const first = await ana.raw('PUT', `/api/chats/${chatId}/attachments/${duplicateId}`, Buffer.from('primeiro'), 'application/octet-stream', { 'x-attachment-encrypted': 'false' });
  assert.equal(first.status, 201);
  const second = await ana.raw('PUT', `/api/chats/${chatId}/attachments/${duplicateId}`, Buffer.from('diferente'), 'application/octet-stream', { 'x-attachment-encrypted': 'false' });
  assert.equal(second.status, 409);

  const empty = await ana.call('POST', `/api/chats/${chatId}/messages`, { client_id: uuid() });
  assert.equal(empty.status, 400);

  const outsider = await approvedMember('plain_outsider');
  const outsiderUploadId = uuid();
  const outsiderResponse = await outsider.raw('PUT', `/api/chats/${chatId}/attachments/${outsiderUploadId}`, Buffer.from('x'));
  assert.equal(outsiderResponse.status, 404);

  const csrfUploadId = uuid();
  const cookie = ana.cookie();
  const csrfResponse = await fetch(`${ctx.base}/api/chats/${chatId}/attachments/${csrfUploadId}`, {
    method: 'PUT',
    headers: { cookie, origin: ORIGIN, 'content-type': 'application/octet-stream', 'x-attachment-encrypted': 'false' },
    body: Buffer.from('sem-csrf'),
  });
  assert.equal(csrfResponse.status, 403);
});
