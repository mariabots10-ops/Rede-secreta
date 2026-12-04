import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID as uuid } from 'node:crypto';
import WebSocket from 'ws';
import { ctx, setup, teardown, register, approvedMember, client, query, ORIGIN, PASS } from './helpers.js';

let ana, bruno, pend;
before(async () => {
  await setup();
  ana = await approvedMember('ana');
  bruno = await approvedMember('bruno');
  pend = client();
  await register('pendente');
  await pend.call('POST', '/api/auth/login', { username: 'pendente', password: PASS });
});
after(teardown);

const post = (c, body, extra = {}) => c.call('POST', '/api/community/messages', { client_id: uuid(), body, ...extra });
const comment = (c, messageId, body, extra = {}) => c.call('POST', `/api/community/messages/${messageId}/comments`, { client_id: uuid(), body, ...extra });
const wsUrl = () => ctx.base.replace('http', 'ws') + '/api/ws';
function connect(c, origin = ORIGIN) {
  return new Promise((resolve) => {
    const ws = new WebSocket(wsUrl(), { headers: { cookie: c.cookie(), origin } });
    ws.events = [];
    ws.on('message', (d) => ws.events.push(JSON.parse(d)));
    ws.on('open', () => resolve({ ok: true, ws }));
    ws.on('unexpected-response', (_q, res) => resolve({ ok: false, status: res.statusCode }));
    ws.on('error', () => {});
  });
}
const waitFor = async (fn, ms = 2000) => { const t = Date.now(); while (Date.now() - t < ms) { const v = fn(); if (v) return v; await new Promise((r) => setTimeout(r, 20)); } return null; };

test('só membros aprovados acedem à comunidade (HTTP e WebSocket)', async () => {
  assert.equal((await client().call('GET', '/api/community/messages')).status, 401);
  assert.equal((await pend.call('GET', '/api/community/messages')).status, 403);
  assert.equal((await post(pend, 'olá')).status, 403);
  assert.equal((await connect(client())).status, 401);
  assert.equal((await connect(pend)).status, 403);
  assert.equal((await connect(ana, 'http://evil.example')).status, 403);
  const ok = await connect(ana);
  assert.ok(ok.ok); ok.ws.close();
});

test('envio, resposta e leitura sem expor dados privados', async () => {
  const a = await post(ana, 'Bom dia a todos');
  assert.equal(a.status, 201);
  const b = await post(bruno, 'Bom dia!', { reply_to: a.body.message.id });
  assert.equal(b.body.message.reply_to.snippet, 'Bom dia a todos');
  assert.equal((await post(bruno, 'x', { reply_to: uuid() })).status, 400);
  const list = await ana.call('GET', '/api/community/messages');
  const raw = JSON.stringify(list.body);
  assert.ok(!raw.includes('+244') && !raw.includes('password') && !raw.includes('"username"'));
  assert.equal(list.body.messages.at(-1).author.display_name, 'Nome bruno');
});

test('reenvio com o mesmo client_id não duplica (reconexão)', async () => {
  const client_id = uuid();
  const first = await ana.call('POST', '/api/community/messages', { client_id, body: 'só uma vez' });
  const [again, race] = await Promise.all([
    ana.call('POST', '/api/community/messages', { client_id, body: 'só uma vez' }),
    ana.call('POST', '/api/community/messages', { client_id, body: 'só uma vez' })]);
  assert.equal(again.body.duplicate, true);
  assert.equal(race.body.message.id, first.body.message.id);
  assert.equal((await query('SELECT count(*)::int n FROM messages WHERE client_id = $1', [client_id])).rows[0].n, 1);
});

test('validação, limite de envio e mensagem repetida', async () => {
  assert.equal((await post(ana, '   ')).status, 400);
  assert.equal((await post(ana, 'x'.repeat(4001))).status, 400);
  assert.equal((await post(ana, 'nul\u0000byte')).status, 400);
  assert.equal((await ana.call('POST', '/api/community/messages', { body: 'sem client_id' })).status, 400);
  assert.equal((await post(ana, '  com espaços  ')).body.message.body, 'com espaços');
  assert.equal((await post(ana, 'com espaços')).status, 429); // repetida
  // limite por minuto
  for (let i = 0; i < 25; i++) await query("INSERT INTO messages(community_id, author_id, client_id, body) SELECT 1, id, gen_random_uuid(), 'fill' || $1::text FROM users WHERE username = 'bruno'", [i]);
  assert.equal((await post(bruno, 'mais uma')).status, 429);
  assert.equal((await post(ana, 'a ana ainda pode')).status, 201);
  await query("DELETE FROM messages WHERE body LIKE 'fill%'");
});

test('paginação por cursor, sem carregar todo o histórico', async () => {
  for (let i = 0; i < 12; i++) await query("INSERT INTO messages(community_id, author_id, client_id, body) SELECT 1, id, gen_random_uuid(), 'hist ' || $1::text FROM users WHERE username = 'ana'", [i]);
  const p1 = await ana.call('GET', '/api/community/messages?limit=5');
  assert.equal(p1.body.messages.length, 5);
  assert.equal(p1.body.has_more, true);
  const p2 = await ana.call('GET', `/api/community/messages?limit=5&before=${p1.body.next_before}`);
  assert.ok(p2.body.messages.at(-1).seq < p1.body.messages[0].seq);
  const seqs = [...p2.body.messages, ...p1.body.messages].map((m) => m.seq);
  assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b));
  assert.equal((await ana.call('GET', '/api/community/messages?limit=1000')).status, 400);
  // reconexão: o que ficou por receber
  const last = p1.body.messages.at(-1).seq;
  await post(bruno, 'depois do corte');
  const missed = await ana.call('GET', `/api/community/messages?after=${last}`);
  assert.equal(missed.body.messages.at(-1).body, 'depois do corte');
});

test('edição: só o autor e só dentro da janela; eliminação por autor ou moderação', async () => {
  const m = (await post(ana, 'texto original')).body.message;
  assert.equal((await bruno.call('PATCH', `/api/community/messages/${m.id}`, { body: 'x' })).status, 403);
  const ed = await ana.call('PATCH', `/api/community/messages/${m.id}`, { body: 'texto editado' });
  assert.equal(ed.status, 200);
  assert.ok(ed.body.message.edited_at);
  await query("UPDATE messages SET created_at = now() - interval '20 minutes' WHERE id = $1", [m.id]);
  assert.equal((await ana.call('PATCH', `/api/community/messages/${m.id}`, { body: 'tarde demais' })).status, 403);

  const del = (await post(ana, 'para apagar')).body.message;
  assert.equal((await bruno.call('DELETE', `/api/community/messages/${del.id}`)).status, 403);
  assert.equal((await ana.call('DELETE', `/api/community/messages/${del.id}`)).status, 200);
  const mod = (await post(bruno, 'conteúdo a moderar')).body.message;
  assert.equal((await ctx.admin.call('DELETE', `/api/community/messages/${mod.id}`)).status, 200);
  const list = (await ana.call('GET', '/api/community/messages?limit=100')).body.messages;
  const tomb = list.find((x) => x.id === mod.id);
  assert.deepEqual([tomb.deleted, tomb.body], [true, null]);
  const { rows } = await query("SELECT 1 FROM audit_logs WHERE action = 'MESSAGE_DELETED_MODERATION' AND target_id = $1", [mod.id]);
  assert.equal(rows.length, 1);
});

test('comentários, respostas, paginação e permissões de edição/exclusão', async () => {
  const message = (await post(bruno, `publicação ${uuid()}`)).body.message;
  const clientId = uuid();
  const first = await ana.call('POST', `/api/community/messages/${message.id}/comments`, {
    client_id: clientId, body: 'comentário original',
  });
  assert.equal(first.status, 201);
  assert.equal(first.body.comment.author.display_name, 'Nome ana');
  const duplicate = await ana.call('POST', `/api/community/messages/${message.id}/comments`, {
    client_id: clientId, body: 'comentário original',
  });
  assert.equal(duplicate.body.duplicate, true);

  const independent = await bruno.call('POST', `/api/community/messages/${message.id}/comments`, {
    client_id: uuid(), body: 'comentário independente',
  });
  assert.equal(independent.status, 201);
  assert.equal(independent.body.comment.reply_to, null);
  assert.equal((await comment(ana, message.id, '   ')).status, 400);
  assert.equal((await comment(ana, message.id, 'x'.repeat(4001))).status, 400);
  assert.equal((await comment(ana, message.id, 'pai inexistente', { parent_id: uuid() })).status, 400);

  const reply = await comment(bruno, message.id, 'resposta ao comentário', { parent_id: first.body.comment.id });
  assert.equal(reply.status, 201);
  assert.equal(reply.body.comment.reply_to.author, 'Nome ana');
  assert.equal(reply.body.comment.reply_to.id, first.body.comment.id);
  const otherMessage = (await post(bruno, `outra publicação ${uuid()}`)).body.message;
  assert.equal((await comment(bruno, otherMessage.id, 'resposta cruzada', { parent_id: first.body.comment.id })).status, 400);

  const reload = await ana.call('GET', `/api/community/messages/${message.id}/comments?limit=100`);
  assert.equal(reload.status, 200);
  const loadedMain = reload.body.comments.find((item) => item.id === first.body.comment.id);
  const loadedReply = reload.body.comments.find((item) => item.id === reply.body.comment.id);
  assert.equal(loadedMain.reply_to, null);
  assert.equal(loadedReply.reply_to.id, first.body.comment.id);

  assert.equal((await bruno.call('PATCH', `/api/community/messages/${message.id}/comments/${first.body.comment.id}`, { body: 'não autorizado' })).status, 403);
  const edited = await ana.call('PATCH', `/api/community/messages/${message.id}/comments/${first.body.comment.id}`, { body: 'comentário editado' });
  assert.equal(edited.status, 200);
  assert.ok(edited.body.comment.edited_at);
  assert.equal((await bruno.call('DELETE', `/api/community/messages/${message.id}/comments/${first.body.comment.id}`)).status, 403);
  assert.equal((await ana.call('DELETE', `/api/community/messages/${message.id}/comments/${first.body.comment.id}`)).status, 200);

  const page = await ana.call('GET', `/api/community/messages/${message.id}/comments?limit=1`);
  assert.equal(page.body.comments.length, 1);
  assert.equal(page.body.has_more, true);
  const older = await ana.call('GET', `/api/community/messages/${message.id}/comments?limit=1&before=${page.body.next_before}`);
  assert.equal(older.body.comments.length, 1);
  const allAfterDelete = await ana.call('GET', `/api/community/messages/${message.id}/comments?limit=100`);
  const deleted = allAfterDelete.body.comments.find((item) => item.id === first.body.comment.id);
  assert.ok(deleted);
  assert.deepEqual([deleted.deleted, deleted.body], [true, null]);
  const { rows } = await query("SELECT 1 FROM audit_logs WHERE action = 'COMMENT_DELETED' AND target_id = $1", [first.body.comment.id]);
  assert.equal(rows.length, 1);
});

test('reações comunitárias trocam emoji, notificam uma vez e respeitam preferências', async () => {
  const message = (await post(bruno, `publicação para reação ${uuid()}`)).body.message;
  const { rows: [anaUser] } = await query("SELECT id FROM users WHERE username = 'ana'");
  const base = `/api/community/messages/${message.id}/reactions`;
  await bruno.call('PATCH', '/api/notifications/preferences', { muted_kinds: ['reaction'] });
  assert.equal((await ana.call('PUT', `${base}/👍`)).status, 200);
  let notifications = (await bruno.call('GET', '/api/notifications')).body.notifications;
  assert.equal(notifications.filter((item) => item.meta.target_id === message.id).length, 0);

  await bruno.call('PATCH', '/api/notifications/preferences', { muted_kinds: [] });
  await ana.call('PUT', `${base}/😂`);
  const { rows: reactions } = await query('SELECT emoji FROM reactions WHERE message_id = $1 AND user_id = $2', [message.id, anaUser.id]);
  assert.deepEqual(reactions.map((item) => item.emoji), ['😂']);
  await Promise.all([ana.call('PUT', `${base}/🔥`), ana.call('PUT', `${base}/👏`)]);
  const { rows: finalReactions } = await query('SELECT emoji FROM reactions WHERE message_id = $1 AND user_id = $2', [message.id, anaUser.id]);
  assert.equal(finalReactions.length, 1);

  notifications = (await bruno.call('GET', '/api/notifications')).body.notifications;
  assert.equal(notifications.filter((item) => item.meta.target_id === message.id && item.kind === 'reaction').length, 1);
});

test('reagir a comentário e responder gera notificações internas distintas', async () => {
  const message = (await post(bruno, `publicação com conversa ${uuid()}`)).body.message;
  const first = await comment(ana, message.id, `comentário ${uuid()}`);
  let notifications = (await bruno.call('GET', '/api/notifications')).body.notifications;
  assert.equal(notifications.filter((item) => item.meta.comment_id === first.body.comment.id && item.kind === 'message').length, 1);

  const commentReaction = `/api/community/messages/${message.id}/comments/${first.body.comment.id}/reactions`;
  assert.equal((await bruno.call('PUT', `${commentReaction}/❤️`)).status, 200);
  notifications = (await ana.call('GET', '/api/notifications')).body.notifications;
  assert.equal(notifications.filter((item) => item.meta.comment_id === first.body.comment.id && item.kind === 'reaction').length, 1);

  const reply = await comment(bruno, message.id, `resposta ${uuid()}`, { parent_id: first.body.comment.id });
  notifications = (await ana.call('GET', '/api/notifications')).body.notifications;
  assert.equal(notifications.filter((item) => item.meta.comment_id === reply.body.comment.id && item.kind === 'message').length, 1);
});

test('pesquisa ignora eliminadas e trata % e _ como texto', async () => {
  await post(ana, 'reunião de quinta-feira 100% confirmada');
  const hit = await ana.call('GET', '/api/community/messages?q=' + encodeURIComponent('100%'));
  assert.equal(hit.body.messages.length, 1);
  assert.equal((await ana.call('GET', '/api/community/messages?q=' + encodeURIComponent('conteúdo a moderar'))).body.messages.length, 0);
  assert.equal((await ana.call('GET', '/api/community/messages?q=' + encodeURIComponent('%%'))).body.messages.length, 0);
});

test('links são assinalados mas a mensagem não é bloqueada', async () => {
  const r = await post(ana, 'vejam http://192.168.0.9/x e https://bit.ly/abc e https://exemplo.pt/ok.');
  assert.equal(r.status, 201);
  const byHost = Object.fromEntries(r.body.message.links.map((l) => [l.host, l.flags]));
  assert.deepEqual(byHost['192.168.0.9'], ['ip_host', 'non_https']);
  assert.deepEqual(byHost['bit.ly'], ['shortener']);
  assert.deepEqual(byHost['exemplo.pt'], []);
});

test('tempo real: novas, editadas e eliminadas chegam por WebSocket', async () => {
  const { ws } = await connect(ana);
  const m = (await post(bruno, 'em direto')).body.message;
  const ev = await waitFor(() => ws.events.find((e) => e.type === 'message.new' && e.data.id === m.id));
  assert.equal(ev.data.body, 'em direto');
  await bruno.call('PATCH', `/api/community/messages/${m.id}`, { body: 'em direto (editado)' });
  assert.ok(await waitFor(() => ws.events.find((e) => e.type === 'message.edit' && e.data.body === 'em direto (editado)')));
  await bruno.call('DELETE', `/api/community/messages/${m.id}`);
  assert.ok(await waitFor(() => ws.events.find((e) => e.type === 'message.delete' && e.data.id === m.id)));
  ws.close();
});

test('terminar sessão ou suspender fecha o WebSocket de imediato', async () => {
  const a = await connect(bruno);
  const closed = new Promise((r) => a.ws.on('close', (code) => r(code)));
  await bruno.call('POST', '/api/auth/logout');
  assert.equal(await closed, 4401);

  const again = client();
  await again.call('POST', '/api/auth/login', { username: 'ana', password: PASS });
  const b = await connect(again);
  const closed2 = new Promise((r) => b.ws.on('close', (code) => r(code)));
  await ctx.admin.call('POST', `/api/admin/applications/${ana.id}/review`, { action: 'SUSPEND', reason: 'Teste de suspensão' });
  assert.equal(await closed2, 4401);
  assert.equal((await post(again, 'já suspensa')).status, 401);
});
