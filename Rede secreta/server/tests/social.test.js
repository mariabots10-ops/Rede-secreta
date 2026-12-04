import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID as uuid } from 'node:crypto';
import WebSocket from 'ws';
import { ctx, setup, teardown, register, approvedMember, client, query, ORIGIN, PASS } from './helpers.js';

let ana, bruno, carla, pend;
before(async () => {
  await setup();
  ana = await approvedMember('ana');
  bruno = await approvedMember('bruno');
  carla = await approvedMember('carla');
  await register('pendente');
  pend = client();
  await pend.call('POST', '/api/auth/login', { username: 'pendente', password: PASS });
});
after(teardown);

const post = (c, body, extra = {}) => c.call('POST', '/api/community/messages', { client_id: uuid(), body, ...extra });
const dm = (c, chat, body, extra = {}) => c.call('POST', `/api/chats/${chat}/messages`, { client_id: uuid(), body, ...extra });
const uid = async (name) => (await query('SELECT id FROM users WHERE username = $1', [name])).rows[0].id;
async function addContact(inviter, invitee, inviteeId) {
  if ((await inviter.call('GET', '/api/contacts')).body.contacts.some((contact) => contact.id === inviteeId)) return;
  const { body: invitation } = await inviter.call('POST', '/api/contacts/invites', {});
  assert.equal((await invitee.call('POST', '/api/contacts/invites/accept', { code: invitation.code })).status, 201);
}
async function openChat(a, b, bId) {
  await addContact(a, b, bId);
  return a.call('POST', '/api/chats', { user_id: bId });
}
const connect = (c) => new Promise((resolve) => {
  const ws = new WebSocket(ctx.base.replace('http', 'ws') + '/api/ws', { headers: { cookie: c.cookie(), origin: ORIGIN } });
  ws.events = [];
  ws.on('message', (d) => ws.events.push(JSON.parse(d)));
  ws.on('open', () => resolve(ws));
  ws.on('error', () => {});
});
const waitFor = async (fn, ms = 2000) => { const t = Date.now(); while (Date.now() - t < ms) { const v = fn(); if (v) return v; await new Promise((r) => setTimeout(r, 20)); } return null; };
const quiet = (ms = 250) => new Promise((r) => setTimeout(r, ms));

/* ---------- reações ---------- */
test('convite privado público identifica ligação direta utilizável', async () => {
  const invitation = await ana.call('POST', '/api/contacts/invites', {});
  assert.equal(invitation.status, 201);
  const publicValidation = await client().call('GET', `/api/auth/contact-invite/${encodeURIComponent(invitation.body.code)}`);
  assert.equal(publicValidation.status, 200);
  assert.deepEqual([publicValidation.body.valid, publicValidation.body.kind, publicValidation.body.uses_remaining], [true, 'CONTACT', 1]);

  await ana.call('POST', `/api/contacts/invites/${invitation.body.id}/revoke`);
  assert.equal((await client().call('GET', `/api/auth/contact-invite/${encodeURIComponent(invitation.body.code)}`)).status, 404);
});

test('reações: uma por pessoa e tipo, alterar, remover, contar e listar', async () => {
  const m = (await post(ana, 'reajam a isto')).body.message;
  const base = `/api/community/messages/${m.id}/reactions`;
  assert.equal((await ana.call('PUT', `${base}/${encodeURIComponent('👍')}`)).status, 200);
  await ana.call('PUT', `${base}/${encodeURIComponent('👍')}`); // repetida: continua a ser uma
  await ana.call('PUT', `${base}/${encodeURIComponent('🔥')}`);
  const r = await bruno.call('PUT', `${base}/${encodeURIComponent('👍')}`);
  assert.deepEqual(r.body.counts.find((c) => c.emoji === '👍'), { emoji: '👍', count: 1 });
  assert.equal((await ana.call('PUT', `${base}/${encodeURIComponent('🦄')}`)).status, 400); // fora da lista
  // PUT com outro emoji substitui a reação anterior da pessoa.
  await ana.call('PUT', `${base}/${encodeURIComponent('🫡')}`);
  const list = (await bruno.call('GET', '/api/community/messages?limit=100')).body.messages.find((x) => x.id === m.id);
  assert.deepEqual(list.reactions.map((x) => [x.emoji, x.count, x.mine]), [['👍', 1, true], ['🫡', 1, false]]);
  assert.deepEqual(list.reactions.find((x) => x.emoji === '👍').people.map((p) => p.display_name), ['Nome bruno']);
  const who = (await ana.call('GET', base)).body.reactions;
  assert.deepEqual(who['👍'].map((p) => p.display_name), ['Nome bruno']);
  assert.equal((await pend.call('PUT', `${base}/${encodeURIComponent('👍')}`)).status, 403);
  assert.equal((await query('SELECT count(*)::int n FROM reactions WHERE message_id = $1 AND user_id = (SELECT id FROM users WHERE username = $2) AND emoji = $3', [m.id, 'ana', '👍'])).rows[0].n, 0);
});

test('reações chegam em tempo real e não se reage a mensagens apagadas', async () => {
  const ws = await connect(carla);
  const m = (await post(ana, 'mensagem para reação em direto')).body.message;
  await bruno.call('PUT', `/api/community/messages/${m.id}/reactions/${encodeURIComponent('💯')}`);
  const ev = await waitFor(() => ws.events.find((e) => e.type === 'reaction.update' && e.data.message_id === m.id));
  assert.deepEqual([ev.data.emoji, ev.data.action, ev.data.counts[0].count], ['💯', 'add', 1]);
  await ana.call('DELETE', `/api/community/messages/${m.id}`);
  assert.equal((await bruno.call('PUT', `/api/community/messages/${m.id}/reactions/${encodeURIComponent('👏')}`)).status, 404);
  ws.close();
});

/* ---------- diretório ---------- */
test('diretório: pesquisa, paginação e só dados públicos', async () => {
  const all = await ana.call('GET', '/api/members?limit=2');
  assert.equal(all.body.members.length, 2);
  assert.equal(all.body.has_more, true);
  const next = await ana.call('GET', `/api/members?limit=50&after=${all.body.next_after}`);
  const names = [...all.body.members, ...next.body.members].map((m) => m.display_name);
  assert.deepEqual(names, [...names].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase())));
  const raw = JSON.stringify(all.body) + JSON.stringify(next.body);
  assert.ok(!raw.includes('+244') && !raw.includes('"username"') && !raw.includes('Ramo'));
  assert.ok(!names.includes('Nome ana'), 'não lista o próprio');
  assert.ok(!names.includes('Nome pendente'), 'candidatos não aprovados não aparecem');
  const hit = await ana.call('GET', '/api/members?q=bru');
  assert.deepEqual(hit.body.members.map((m) => m.display_name), ['Nome bruno']);
  assert.equal((await ana.call('GET', '/api/members?q=' + encodeURIComponent('%'))).body.members.length, 0);
  assert.equal((await pend.call('GET', '/api/members')).status, 403);
});

test('perfil: o ramo só aparece se o membro autorizar', async () => {
  const id = await uid('bruno');
  assert.equal((await ana.call('GET', `/api/members/${id}`)).body.member.branch, null);
  assert.equal((await bruno.call('PATCH', '/api/profile', { show_branch: true, bio: 'Olá a todos' })).status, 200);
  const m = (await ana.call('GET', `/api/members/${id}`)).body.member;
  assert.deepEqual([m.branch, m.bio], ['Ramo', 'Olá a todos']);
  assert.equal((await bruno.call('PATCH', '/api/profile', { show_branch: false })).body.profile.show_branch, false);
  assert.equal((await ana.call('GET', `/api/members/${id}`)).body.member.branch, null);
  assert.equal((await ana.call('GET', `/api/members/${await uid('pendente')}`)).status, 404);
});

test('perfil público protege PII, aplica preferências e reserva presença a contactos', async () => {
  const owner = await approvedMember('profile_owner');
  const viewer = await approvedMember('profile_viewer');
  const ownerId = await uid('profile_owner');
  const phone = '+244923444555';
  const email = 'bruno-profile@example.test';
  assert.equal((await viewer.call('GET', `/api/contacts/${ownerId}/profile`)).status, 404);

  const savedPhone = await owner.call('PATCH', '/api/profile', { phone_e164: phone, show_phone: true });
  assert.equal(savedPhone.status, 200);
  assert.deepEqual([savedPhone.body.profile.phone_e164, savedPhone.body.profile.show_phone], [phone, true]);
  assert.equal((await owner.call('PATCH', '/api/profile', { show_email: true })).status, 409);
  assert.equal((await owner.call('PUT', '/api/profile/email', { email })).status, 200);
  await query('UPDATE user_profiles SET email_verified_at = now() WHERE user_id = $1', [ownerId]);
  await owner.call('PATCH', '/api/profile', { show_email: true });

  const own = (await owner.call('GET', '/api/profile')).body.profile;
  assert.deepEqual([own.phone_e164, own.email, own.show_phone, own.show_email], [phone, email, true, true]);
  const directory = (await viewer.call('GET', '/api/members?limit=100')).body.members;
  const summary = directory.find((member) => member.id === ownerId);
  assert.ok(summary);
  assert.equal(Object.hasOwn(summary, 'phone_e164'), false);
  assert.equal(Object.hasOwn(summary, 'email'), false);
  const detail = (await viewer.call('GET', `/api/members/${ownerId}`)).body.member;
  assert.deepEqual([detail.username, detail.phone_e164, detail.email, detail.is_contact], ['profile_owner', phone, email, false]);
  assert.equal(Object.hasOwn(detail, 'phone_e164_enc'), false);
  assert.equal(Object.hasOwn(detail, 'email_enc'), false);

  await addContact(viewer, owner, ownerId);
  const contactProfile = (await viewer.call('GET', `/api/contacts/${ownerId}/profile`)).body.profile;
  assert.deepEqual([contactProfile.is_contact, contactProfile.phone_e164, contactProfile.email], [true, phone, email]);
  assert.equal(Object.hasOwn(contactProfile, 'phone_e164_enc'), false);
  assert.equal((await viewer.call('GET', '/api/contacts')).body.contacts[0].phone_e164, undefined);
  assert.equal((await viewer.call('POST', '/api/chats', { user_id: ownerId })).status, 201);

  await owner.call('PATCH', '/api/profile', { show_phone: false, show_email: false });
  const hidden = (await viewer.call('GET', `/api/contacts/${ownerId}/profile`)).body.profile;
  assert.deepEqual([hidden.phone_e164, hidden.email], [null, null]);
});

/* ---------- conversas privadas ---------- */
test('contactos: convite cria apenas ligação direta e isola contactos externos da comunidade', async () => {
  const codeA = (await ana.call('POST', '/api/contacts/invites', {})).body.code;
  const createdB = await client().call('POST', '/api/auth/contact/register', {
    invite_code: codeA, username: 'contacto_b', password: PASS, display_name: 'Contacto B', avatar_emoji: '🦅',
  });
  assert.equal(createdB.status, 201);
  const b = client();
  assert.equal((await b.call('POST', '/api/auth/login', { username: 'contacto_b', password: PASS })).status, 200);
  const bId = await uid('contacto_b');
  assert.equal((await ana.call('GET', '/api/contacts')).body.contacts[0].id, bId);

  const codeB = (await b.call('POST', '/api/contacts/invites', {})).body.code;
  const createdC = await client().call('POST', '/api/auth/contact/register', {
    invite_code: codeB, username: 'contacto_c', password: PASS, display_name: 'Contacto C',
  });
  assert.equal(createdC.status, 201);
  const c = client();
  assert.equal((await c.call('POST', '/api/auth/login', { username: 'contacto_c', password: PASS })).status, 200);
  const cId = await uid('contacto_c');

  assert.deepEqual((await ana.call('GET', '/api/contacts')).body.contacts.map((contact) => contact.id), [bId]);
  assert.deepEqual((await b.call('GET', '/api/contacts')).body.contacts.map((contact) => contact.id).sort(), [await uid('ana'), cId].sort());
  assert.deepEqual((await c.call('GET', '/api/contacts')).body.contacts.map((contact) => contact.id), [bId]);
  for (const endpoint of ['/api/community/messages', '/api/members', '/api/groups']) {
    assert.equal((await b.call('GET', endpoint)).status, 403);
    assert.equal((await c.call('GET', endpoint)).status, 403);
  }
  const wsContact = await connect(c);
  const communityMessage = (await post(ana, 'visível apenas na comunidade oficial')).body.message;
  await quiet();
  assert.equal(wsContact.events.some((event) => event.type === 'message.new' && event.data.id === communityMessage.id), false);
  wsContact.close();
  assert.equal((await ana.call('POST', '/api/chats', { user_id: cId })).status, 403);
  assert.equal((await b.call('POST', '/api/chats', { user_id: cId })).status, 201);
  assert.equal((await query("SELECT count(*)::int n FROM applications a JOIN users u ON u.id = a.user_id WHERE u.username IN ('contacto_b','contacto_c')")).rows[0].n, 0);
});

test('convites de contacto: aceitar conta existente, impedir autoaceitação e revogação', async () => {
  const rejected = (await ana.call('POST', '/api/contacts/invites', {})).body.code;
  assert.equal((await bruno.call('POST', '/api/contacts/invites/reject', { code: rejected })).status, 200);
  assert.equal((await bruno.call('POST', '/api/contacts/invites/accept', { code: rejected })).status, 400);
  const { body: invitation } = await ana.call('POST', '/api/contacts/invites', {});
  assert.equal((await ana.call('POST', '/api/contacts/invites/accept', { code: invitation.code })).status, 400);
  assert.equal((await bruno.call('POST', '/api/contacts/invites/accept', { code: invitation.code })).status, 201);
  assert.equal((await bruno.call('POST', '/api/contacts/invites/accept', { code: invitation.code })).status, 400);
  const brunoId = await uid('bruno');
  assert.ok((await ana.call('GET', '/api/contacts')).body.contacts.some((contact) => contact.id === brunoId));
  const chat = (await ana.call('POST', '/api/chats', { user_id: brunoId })).body.id;
  assert.equal((await ana.call('DELETE', `/api/contacts/${brunoId}`)).status, 200);
  assert.ok(!(await ana.call('GET', '/api/contacts')).body.contacts.some((contact) => contact.id === brunoId));
  assert.equal((await ana.call('GET', `/api/chats/${chat}/messages`)).status, 404);
  assert.ok(!(await ana.call('GET', '/api/chats')).body.chats.some((entry) => entry.id === chat));
});

test('abrir conversa: exige contacto direto; idempotente e recusa a si próprio e a não aprovados', async () => {
  const brunoId = await uid('bruno');
  assert.equal((await ana.call('POST', '/api/chats', { user_id: brunoId })).status, 403);
  const a = await openChat(ana, bruno, brunoId);
  const b = await bruno.call('POST', '/api/chats', { user_id: await uid('ana') });
  assert.equal(a.body.id, b.body.id);
  assert.equal((await ana.call('POST', '/api/chats', { user_id: await uid('ana') })).status, 400);
  assert.equal((await ana.call('POST', '/api/chats', { user_id: await uid('pendente') })).status, 403);
  assert.equal((await query(
    `SELECT count(*)::int n FROM private_chats chat
      JOIN private_chat_members a ON a.chat_id = chat.id AND a.user_id = $1
      JOIN private_chat_members b ON b.chat_id = chat.id AND b.user_id = $2`,
    [await uid('ana'), brunoId],
  )).rows[0].n, 1);
});

test('privacidade: só os dois participantes leem; administração e terceiros recebem 404', async () => {
  const chat = (await openChat(ana, bruno, await uid('bruno'))).body.id;
  const sent = await dm(ana, chat, 'segredo entre nós');
  assert.equal(sent.status, 201);
  assert.equal((await bruno.call('GET', `/api/chats/${chat}/messages`)).body.messages[0].body, 'segredo entre nós');
  for (const who of [carla, ctx.admin]) {
    assert.equal((await who.call('GET', `/api/chats/${chat}/messages`)).status, 404);
    assert.equal((await dm(who, chat, 'intruso')).status, 404);
    assert.equal((await who.call('DELETE', `/api/chats/${chat}/messages/${sent.body.message.id}`)).status, 404);
    assert.equal((await who.call('PUT', `/api/chats/${chat}/messages/${sent.body.message.id}/reactions/${encodeURIComponent('👍')}`)).status, 404);
  }
  assert.equal((await carla.call('GET', '/api/chats')).body.chats.length, 0);
  assert.equal((await pend.call('GET', `/api/chats/${chat}/messages`)).status, 403);
});

test('estados: enviada → entregue → lida, com recibos em tempo real', async () => {
  const chat = (await openChat(ana, carla, await uid('carla'))).body.id;
  const wsAna = await connect(ana);
  // destinatária offline: fica "enviada"
  const m1 = (await dm(ana, chat, 'está aí?')).body.message;
  assert.equal(m1.status, 'sent');
  // ao abrir a conversa passa a "entregue" e a autora é avisada
  const opened = await carla.call('GET', `/api/chats/${chat}/messages`);
  assert.equal(opened.body.messages[0].status, 'delivered');
  const del = await waitFor(() => wsAna.events.find((e) => e.type === 'private.receipt' && e.data.state === 'delivered'));
  assert.deepEqual(del.data.ids, [m1.id]);
  // leitura
  const read = await carla.call('POST', `/api/chats/${chat}/read`, { up_to_seq: m1.seq });
  assert.equal(read.body.read, 1);
  assert.ok(await waitFor(() => wsAna.events.find((e) => e.type === 'private.receipt' && e.data.state === 'read')));
  assert.equal((await ana.call('GET', `/api/chats/${chat}/messages`)).body.messages[0].status, 'read');
  assert.equal((await carla.call('POST', `/api/chats/${chat}/read`, { up_to_seq: m1.seq })).body.read, 0);
  // destinatária ligada: entregue de imediato, e só os participantes recebem o evento
  const wsCarla = await connect(carla), wsBruno = await connect(bruno);
  const m2 = (await dm(ana, chat, 'agora sim')).body.message;
  assert.equal(m2.status, 'delivered');
  assert.ok(await waitFor(() => wsCarla.events.find((e) => e.type === 'private.new' && e.data.id === m2.id)));
  await quiet();
  assert.equal(wsBruno.events.filter((e) => e.type.startsWith('private.')).length, 0);
  [wsAna, wsCarla, wsBruno].forEach((w) => w.close());
});

test('lista de conversas: último texto, não lidas e silenciar', async () => {
  const chat = (await openChat(ana, carla, await uid('carla'))).body.id;
  await dm(ana, chat, 'terceira mensagem');
  const row = (await carla.call('GET', '/api/chats')).body.chats.find((c) => c.id === chat);
  assert.deepEqual([row.peer.display_name, row.last_message.snippet, row.last_message.mine, row.unread], ['Nome ana', 'terceira mensagem', false, 2]); // inclui "agora sim", ainda por ler
  assert.equal((await carla.call('PUT', `/api/chats/${chat}/mute`, { muted: true })).body.muted, true);
  assert.equal((await carla.call('GET', '/api/chats')).body.chats.find((c) => c.id === chat).muted, true);
  assert.equal((await ana.call('GET', '/api/chats')).body.chats.find((c) => c.id === chat).muted, false);
});

test('privadas: sem duplicados, edição e eliminação só do autor, respostas e reações', async () => {
  const chat = (await openChat(ana, bruno, await uid('bruno'))).body.id;
  const client_id = uuid();
  const a = await ana.call('POST', `/api/chats/${chat}/messages`, { client_id, body: 'uma vez' });
  const b = await ana.call('POST', `/api/chats/${chat}/messages`, { client_id, body: 'uma vez' });
  assert.deepEqual([b.body.duplicate, b.body.message.id], [true, a.body.message.id]);
  const m = a.body.message;
  const reply = (await dm(bruno, chat, 'respondo', { reply_to: m.id })).body.message;
  assert.equal(reply.reply_to.snippet, 'uma vez');
  assert.equal((await dm(bruno, chat, 'x', { reply_to: uuid() })).status, 400);
  assert.equal((await bruno.call('PATCH', `/api/chats/${chat}/messages/${m.id}`, { body: 'x' })).status, 403);
  assert.equal((await ana.call('PATCH', `/api/chats/${chat}/messages/${m.id}`, { body: 'uma vez (editada)' })).status, 200);
  const rx = await bruno.call('PUT', `/api/chats/${chat}/messages/${m.id}/reactions/${encodeURIComponent('❤️')}`);
  assert.equal(rx.body.counts[0].count, 1);
  const listed = (await ana.call('GET', `/api/chats/${chat}/messages?limit=100`)).body.messages.find((x) => x.id === m.id);
  assert.deepEqual(listed.reactions, [{ emoji: '❤️', count: 1, mine: false }]);
  assert.equal((await bruno.call('DELETE', `/api/chats/${chat}/messages/${m.id}`)).status, 403);
  assert.equal((await ana.call('DELETE', `/api/chats/${chat}/messages/${m.id}`)).status, 200);
  const tomb = (await bruno.call('GET', `/api/chats/${chat}/messages?limit=100`)).body.messages.find((x) => x.id === m.id);
  assert.deepEqual([tomb.deleted, tomb.body], [true, null]);
});

test('privadas: o autor perde a edição quando o destinatário lê a mensagem', async () => {
  const chat = (await openChat(ana, carla, await uid('carla'))).body.id;
  const sent = (await dm(ana, chat, 'não editável depois da leitura')).body.message;
  assert.equal((await carla.call('POST', `/api/chats/${chat}/read`, { up_to_seq: sent.seq })).status, 200);
  const edit = await ana.call('PATCH', `/api/chats/${chat}/messages/${sent.id}`, { body: 'tentativa de edição' });
  assert.equal(edit.status, 403);
  assert.match(edit.body.error, /lida/);
});

test('privadas: apagar para mim oculta a mensagem e as referências sem apagar para o contacto', async () => {
  const chat = (await openChat(ana, carla, await uid('carla'))).body.id;
  const sent = await dm(ana, chat, 'visível só para o contacto');
  assert.equal((await ana.call('DELETE', `/api/chats/${chat}/messages/${sent.body.message.id}?scope=me`)).status, 200);
  const hidden = (await ana.call('GET', `/api/chats/${chat}/messages`)).body.messages;
  assert.equal(hidden.some((message) => message.id === sent.body.message.id), false);
  const carlaMessages = (await carla.call('GET', `/api/chats/${chat}/messages`)).body.messages;
  assert.equal(carlaMessages.find((message) => message.id === sent.body.message.id).body, 'visível só para o contacto');
  const response = await dm(carla, chat, 'resposta', { reply_to: sent.body.message.id });
  const view = (await ana.call('GET', `/api/chats/${chat}/messages`)).body.messages.find((message) => message.id === response.body.message.id);
  assert.equal(view.reply_to, null);
});

test('conversas: marcar não lida cria um indicador privado e a leitura limpa-o', async () => {
  const chat = (await openChat(ana, bruno, await uid('bruno'))).body.id;
  const history = (await bruno.call('GET', `/api/chats/${chat}/messages`)).body.messages;
  const lastSeq = history.at(-1)?.seq;
  if (lastSeq) await bruno.call('POST', `/api/chats/${chat}/read`, { up_to_seq: lastSeq });
  const message = (await dm(ana, chat, 'marcação manual de leitura')).body.message;
  await bruno.call('GET', `/api/chats/${chat}/messages`);
  assert.equal((await bruno.call('POST', `/api/chats/${chat}/read`, { up_to_seq: message.seq })).body.read, 1);
  assert.equal((await bruno.call('GET', '/api/chats')).body.chats.find((row) => row.id === chat).unread, 0);

  const anaUnread = (await ana.call('GET', '/api/chats')).body.chats.find((row) => row.id === chat).unread;
  assert.equal((await bruno.call('POST', `/api/chats/${chat}/mark-unread`, {})).body.marked_unread, true);
  assert.equal((await bruno.call('GET', '/api/chats')).body.chats.find((row) => row.id === chat).unread, 1);
  assert.equal((await ana.call('GET', '/api/chats')).body.chats.find((row) => row.id === chat).unread, anaUnread);
  assert.equal((await carla.call('POST', `/api/chats/${chat}/mark-unread`, {})).status, 404);

  await bruno.call('GET', `/api/chats/${chat}/messages`);
  await bruno.call('POST', `/api/chats/${chat}/read`, { up_to_seq: message.seq });
  assert.equal((await bruno.call('GET', '/api/chats')).body.chats.find((row) => row.id === chat).unread, 0);
});

test('contactos: perfil e presença só são partilhados com contactos diretos', async () => {
  await addContact(ana, bruno, await uid('bruno'));
  await bruno.call('PATCH', '/api/profile', { bio: 'Perfil autorizado', show_branch: true });

  const brunoId = await uid('bruno');
  const contact = (await ana.call('GET', '/api/contacts')).body.contacts.find((row) => row.id === brunoId);
  assert.deepEqual([contact.bio, contact.branch, contact.online], ['Perfil autorizado', 'Ramo', true]);
  assert.equal(Object.hasOwn(contact, 'phone_e164'), false);
  assert.equal(Object.hasOwn(contact, 'email'), false);

  const directory = (await ana.call('GET', '/api/members')).body.members.find((row) => row.id === contact.id);
  assert.equal(Object.hasOwn(directory, 'online'), false);
  assert.equal(Object.hasOwn(directory, 'last_seen_at'), false);
});

test('admin: elimina definitivamente conta privada, conversas e sessões com confirmação', async () => {
  const invitation = (await ana.call('POST', '/api/contacts/invites', {})).body.code;
  const created = await client().call('POST', '/api/auth/contact/register', {
    invite_code: invitation,
    username: 'apagar_contacto',
    password: PASS,
    display_name: 'Contacto a apagar',
  });
  assert.equal(created.status, 201);
  const contact = client();
  assert.equal((await contact.call('POST', '/api/auth/login', { username: 'apagar_contacto', password: PASS })).status, 200);
  const id = await uid('apagar_contacto');
  const chat = (await openChat(ana, contact, id)).body.id;
  await dm(ana, chat, 'histórico a remover');

  assert.equal((await ana.call('POST', `/api/admin/users/${id}/permanent-delete`, {
    confirm_username: 'apagar_contacto',
    reason: 'teste de autorização',
  })).status, 403);
  assert.equal((await ctx.admin.call('POST', `/api/admin/users/${id}/permanent-delete`, {
    confirm_username: 'nome-incorreto',
    reason: 'teste de confirmação',
  })).status, 400);
  assert.equal((await ctx.admin.call('POST', `/api/admin/users/${id}/permanent-delete`, {
    confirm_username: 'apagar_contacto',
    reason: 'pedido de teste',
  })).status, 200);

  assert.equal((await contact.call('GET', '/api/auth/me')).status, 401);
  assert.equal((await query('SELECT count(*)::int AS count FROM users WHERE id = $1', [id])).rows[0].count, 0);
  assert.equal((await query('SELECT count(*)::int AS count FROM private_chats WHERE id = $1', [chat])).rows[0].count, 0);
  assert.equal((await query("SELECT count(*)::int AS count FROM audit_logs WHERE action = 'PRIVATE_CONTACT_PERMANENTLY_DELETED' AND target_id = $1", [id])).rows[0].count, 1);
});

test('limite de envio é partilhado entre comunidade e privadas', async () => {
  const chat = (await openChat(carla, bruno, await uid('bruno'))).body.id;
  for (let i = 0; i < 20; i++) await query("INSERT INTO messages(community_id, author_id, client_id, body) SELECT 1, id, gen_random_uuid(), 'fill' || $1::text FROM users WHERE username = 'carla'", [i]);
  assert.equal((await dm(carla, chat, 'tentativa por privada')).status, 429);
  assert.equal((await post(carla, 'tentativa na comunidade')).status, 429);
  await query("DELETE FROM messages WHERE body LIKE 'fill%'");
});

/* ---------- bloqueio e denúncia ---------- */
test('bloqueio impede mensagens e novas conversas; desbloquear repõe', async () => {
  const chat = (await openChat(ana, bruno, await uid('bruno'))).body.id;
  const brunoId = await uid('bruno'), anaId = await uid('ana');
  assert.equal((await bruno.call('PUT', `/api/blocks/${anaId}`)).status, 200);
  assert.equal((await dm(ana, chat, 'ainda aí?')).status, 403);
  assert.equal((await dm(bruno, chat, 'eu bloqueei')).status, 403);
  assert.equal((await bruno.call('GET', '/api/blocks')).body.blocks[0].display_name, 'Nome ana');
  assert.equal((await bruno.call('GET', '/api/chats')).body.chats.find((c) => c.id === chat).blocked_by_me, true);
  assert.equal((await ana.call('GET', '/api/chats')).body.chats.find((c) => c.id === chat).blocked_by_me, false);
  assert.ok(!(await ana.call('GET', '/api/members?limit=100')).body.members.some((m) => m.id === brunoId), 'quem me bloqueou deixa de aparecer');
  assert.equal((await ana.call('POST', '/api/chats', { user_id: brunoId })).status, 403);
  assert.equal((await bruno.call('PUT', `/api/blocks/${brunoId}`)).status, 400);
  await bruno.call('DELETE', `/api/blocks/${anaId}`);
  assert.equal((await dm(ana, chat, 'voltámos')).status, 201);
});

test('denúncias: guardam só a mensagem denunciada e exigem participação', async () => {
  const chat = (await openChat(ana, carla, await uid('carla'))).body.id;
  await dm(ana, chat, 'primeira, não denunciada');
  const bad = (await dm(ana, chat, 'mensagem abusiva')).body.message;
  const anaId = await uid('ana');
  const rep = await carla.call('POST', '/api/reports', { kind: 'private_message', reported_user_id: anaId, message_id: bad.id, reason: 'ABUSE', details: 'ofensivo' });
  assert.equal(rep.status, 201);
  const { rows } = await query('SELECT snapshot, status, message_kind FROM message_reports WHERE id = $1', [rep.body.id]);
  assert.deepEqual(rows[0], { snapshot: 'mensagem abusiva', status: 'OPEN', message_kind: 'private_message' });
  assert.equal((await query("SELECT count(*)::int n FROM message_reports WHERE snapshot LIKE 'primeira%'")).rows[0].n, 0);
  // quem não participa não pode denunciar mensagens alheias
  assert.equal((await bruno.call('POST', '/api/reports', { kind: 'private_message', reported_user_id: anaId, message_id: bad.id, reason: 'ABUSE' })).status, 404);
  // comunidade e utilizador
  const pub = (await post(ana, 'spam spam')).body.message;
  assert.equal((await bruno.call('POST', '/api/reports', { kind: 'community_message', reported_user_id: anaId, message_id: pub.id, reason: 'SPAM' })).status, 201);
  assert.equal((await bruno.call('POST', '/api/reports', { kind: 'user', reported_user_id: anaId, reason: 'HARASSMENT' })).status, 201);
  assert.equal((await bruno.call('POST', '/api/reports', { kind: 'user', reported_user_id: await uid('bruno'), reason: 'OTHER' })).status, 400);
  assert.equal((await bruno.call('POST', '/api/reports', { kind: 'community_message', reported_user_id: anaId, reason: 'SPAM' })).status, 400);
  assert.equal((await pend.call('POST', '/api/reports', { kind: 'user', reported_user_id: anaId, reason: 'OTHER' })).status, 403);
});
