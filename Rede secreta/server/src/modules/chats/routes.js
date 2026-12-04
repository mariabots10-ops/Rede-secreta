import express, { Router } from 'express';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { query, tx } from '../../db.js';
import { messageContext, messageSigningPayload } from '../../e2ee/protocol.js';
import { verifySignature } from '../../e2ee/verification.js';
import { HttpError } from '../../utils/errors.js';
import { requireApproved } from '../../middleware/auth.js';
import { extractLinks } from '../../utils/links.js';
import { sendToUser } from '../../ws/hub.js';
import { enableReadyChats } from '../../e2ee/auto-enable.js';
import { Body, checkSendLimits, EDIT_WINDOW_MIN } from '../../utils/messaging.js';
import { queuePushToUser } from '../../utils/pushy.js';
import { reactionRoutes, loadReactions } from '../reactions/routes.js';

const r = Router();
r.use(requireApproved);
const uuid = z.string().uuid();
const signature = z.string().regex(/^[A-Za-z0-9_-]{86}$/);
const encryptedEnvelope = z.object({
  recipient_user_id: uuid,
  version: z.literal(1),
  enc: z.string().regex(/^[A-Za-z0-9_-]{1,200}$/),
  ct: z.string().regex(/^[A-Za-z0-9_-]{1,22000}$/),
  signature,
}).strict();
const encryptedPayload = z.object({
  version: z.literal(1),
  sender_device_id: uuid,
  envelopes: z.record(uuid, encryptedEnvelope),
}).strict().refine((value) => {
  const count = Object.keys(value.envelopes).length;
  return count > 0 && count <= 20;
}, 'Número inválido de envelopes E2EE');

const plainAttachmentMetadata = z.object({
  id: uuid,
  name: z.string().trim().min(1).max(180),
  type: z.string().trim().min(1).max(255),
  size: z.number().int().positive().max(10 * 1024 * 1024),
  encrypted: z.literal(false),
}).strict();

// Só os dois participantes acedem à conversa; qualquer outro (incluindo administração) recebe 404.
async function membership(chatId, userId) {
  const { rows: [m] } = await query(
    `SELECT peer.user_id AS peer_id FROM private_chat_members me
       JOIN private_chat_members peer ON peer.chat_id = me.chat_id AND peer.user_id <> me.user_id
      WHERE me.chat_id = $1 AND me.user_id = $2`, [chatId, userId]);
  if (!m) throw new HttpError(404, 'Conversa não encontrada');
  const { rowCount } = await query(
    `SELECT 1 FROM contact_relationships relation
      WHERE relation.status = 'ACCEPTED'
        AND relation.user_low = LEAST($1::uuid, $2::uuid)
        AND relation.user_high = GREATEST($1::uuid, $2::uuid)`,
    [userId, m.peer_id],
  );
  if (!rowCount) throw new HttpError(404, 'Conversa não encontrada');
  return m;
}
const blockedEither = async (a, b) => (await query(
  'SELECT 1 FROM user_blocks WHERE (blocker_id = $1 AND blocked_id = $2) OR (blocker_id = $2 AND blocked_id = $1)', [a, b])).rowCount > 0;
const peerActive = async (id) => (await query("SELECT 1 FROM users WHERE id = $1 AND status = 'ACTIVE' AND deleted_at IS NULL", [id])).rowCount > 0;

const SELECT = `SELECT m.id, m.seq, m.chat_id, m.author_id, m.client_id, p.display_name, p.avatar_emoji,
    CASE WHEN m.deleted_at IS NULL THEN m.body END AS body,
    CASE WHEN m.deleted_at IS NULL THEN m.encrypted_payload END AS encrypted_payload,
    m.attachment_ids,
    m.attachment_metadata,
    COALESCE((SELECT jsonb_agg(jsonb_build_object('id', a.id, 'replayable', a.playback_enabled,
              'first_played_at', a.first_played_at, 'expires_at', a.expires_at))
                FROM private_attachments a
               WHERE a.message_id = m.id AND (a.expires_at IS NULL OR a.expires_at > now())), '[]'::jsonb) AS attachment_states,
    m.created_at, m.edited_at, m.delivered_at, m.read_at, (m.deleted_at IS NOT NULL) AS deleted,
    rm.id AS r_id, rp.display_name AS r_author,
    CASE WHEN rm.encrypted_payload IS NOT NULL THEN 'Mensagem protegida'
         WHEN rm.deleted_at IS NULL THEN left(rm.body, 80) END AS r_snippet
  FROM private_messages m JOIN user_profiles p ON p.user_id = m.author_id
  LEFT JOIN private_messages rm ON rm.id = m.reply_to LEFT JOIN user_profiles rp ON rp.user_id = rm.author_id`;
const serialize = (x) => ({
  id: x.id, seq: Number(x.seq), chat_id: x.chat_id, author: { id: x.author_id, display_name: x.display_name, avatar_emoji: x.avatar_emoji },
  client_id: x.client_id, body: x.body, deleted: x.deleted, created_at: x.created_at, edited_at: x.edited_at,
  encrypted: Boolean(x.encrypted_payload), encrypted_payload: x.encrypted_payload, attachment_ids: x.attachment_ids ?? [],
  attachment_metadata: x.attachment_metadata ?? [], attachment_states: x.attachment_states ?? [],
  status: x.read_at ? 'read' : x.delivered_at ? 'delivered' : 'sent',
  links: x.body ? extractLinks(x.body) : [],
  reply_to: x.r_id ? { id: x.r_id, author: x.r_author, snippet: x.r_snippet } : null,
});
const getOne = async (id, userId) => {
  const { rows: [message] } = await query(
    `${SELECT} WHERE m.id = $1
      AND NOT EXISTS (SELECT 1 FROM private_message_hidden hidden WHERE hidden.message_id = m.id AND hidden.user_id = $2)`,
    [id, userId],
  );
  if (message?.r_id) {
    const { rowCount } = await query(
      'SELECT 1 FROM private_message_hidden WHERE message_id = $1 AND user_id = $2',
      [message.r_id, userId],
    );
    if (rowCount) {
      message.r_id = null;
      message.r_author = null;
      message.r_snippet = null;
    }
  }
  return message ? serialize(message) : null;
};
const both = (me, peer, type, data) => { sendToUser(me, type, data); return sendToUser(peer, type, data); };

r.post('/', async (req, res) => {
  const { user_id: peer } = z.object({ user_id: uuid }).parse(req.body ?? {});
  if (peer === req.user.id) throw new HttpError(400, 'Não pode abrir uma conversa consigo próprio');
  if (!(await peerActive(peer)) || (await blockedEither(req.user.id, peer))) throw new HttpError(403, 'Não é possível iniciar esta conversa');
  const relation = await query(
    `SELECT 1 FROM contact_relationships
      WHERE status = 'ACCEPTED'
        AND user_low = LEAST($1::uuid, $2::uuid)
        AND user_high = GREATEST($1::uuid, $2::uuid)`,
    [req.user.id, peer],
  );
  if (!relation.rowCount) throw new HttpError(403, 'Só pode conversar com contactos diretos aceites');
  const key = [req.user.id, peer].sort().join(':');
  const id = await tx(async (c) => {
    let { rows: [chat] } = await c.query('INSERT INTO private_chats(pair_key) VALUES($1) ON CONFLICT (pair_key) DO NOTHING RETURNING id', [key]);
    chat ??= (await c.query('SELECT id FROM private_chats WHERE pair_key = $1', [key])).rows[0];
    await c.query('INSERT INTO private_chat_members(chat_id, user_id) VALUES($1,$2),($1,$3) ON CONFLICT DO NOTHING', [chat.id, req.user.id, peer]);
    return chat.id;
  });
  res.status(201).json({ id });
});

r.get('/', async (req, res) => {
  const { rows } = await query(
    `SELECT c.id, peer.user_id AS peer_id, pp.display_name AS peer_name, pp.avatar_emoji AS peer_avatar_emoji,
            EXISTS(SELECT 1 FROM user_sessions s WHERE s.user_id = peer.user_id AND s.revoked_at IS NULL AND s.expires_at > now()
              AND s.last_seen_at > now() - make_interval(mins => 5)) AS peer_online,
            (SELECT max(s.last_seen_at) FROM user_sessions s WHERE s.user_id = peer.user_id AND s.revoked_at IS NULL AND s.expires_at > now()) AS peer_last_seen_at,
            me.muted,
            lm.id AS lm_id, lm.author_id AS lm_author,
            CASE WHEN lm.encrypted_payload IS NOT NULL THEN 'Mensagem protegida'
                 WHEN lm.deleted_at IS NULL THEN left(lm.body, 80) END AS lm_snippet,
            lm.created_at AS lm_at, (lm.deleted_at IS NOT NULL) AS lm_deleted,
            (c.e2ee_enabled_at IS NOT NULL) AS e2ee_enabled,
            (me.e2ee_approved_at IS NOT NULL) AS e2ee_approved_by_me,
            (peer.e2ee_approved_at IS NOT NULL) AS e2ee_approved_by_peer,
            CASE WHEN me.marked_unread_at IS NOT NULL THEN GREATEST(
              (SELECT count(*)::int FROM private_messages u WHERE u.chat_id = c.id AND u.author_id <> $1 AND u.read_at IS NULL AND u.deleted_at IS NULL
                AND NOT EXISTS (SELECT 1 FROM private_message_hidden h WHERE h.message_id = u.id AND h.user_id = $1)), 1)
              ELSE (SELECT count(*)::int FROM private_messages u WHERE u.chat_id = c.id AND u.author_id <> $1 AND u.read_at IS NULL AND u.deleted_at IS NULL
                AND NOT EXISTS (SELECT 1 FROM private_message_hidden h WHERE h.message_id = u.id AND h.user_id = $1)) END AS unread,
            EXISTS(SELECT 1 FROM user_blocks b WHERE b.blocker_id = $1 AND b.blocked_id = peer.user_id) AS blocked_by_me
       FROM private_chat_members me JOIN private_chats c ON c.id = me.chat_id
       JOIN private_chat_members peer ON peer.chat_id = c.id AND peer.user_id <> $1
       JOIN user_profiles pp ON pp.user_id = peer.user_id
       LEFT JOIN LATERAL (
         SELECT * FROM private_messages message
          WHERE message.chat_id = c.id
            AND NOT EXISTS (SELECT 1 FROM private_message_hidden h WHERE h.message_id = message.id AND h.user_id = $1)
          ORDER BY message.seq DESC LIMIT 1
       ) lm ON true
      WHERE me.user_id = $1
        AND EXISTS (
          SELECT 1 FROM contact_relationships relation
           WHERE relation.status = 'ACCEPTED'
             AND relation.user_low = LEAST($1::uuid, peer.user_id)
             AND relation.user_high = GREATEST($1::uuid, peer.user_id)
        )
      ORDER BY lm.created_at DESC NULLS LAST, c.created_at DESC LIMIT 100`, [req.user.id]);
  res.json({ chats: rows.map((x) => ({
    id: x.id, e2ee_enabled: x.e2ee_enabled,
    e2ee_approved_by_me: x.e2ee_approved_by_me, e2ee_approved_by_peer: x.e2ee_approved_by_peer, peer: {
      id: x.peer_id,
      display_name: x.peer_name,
      avatar_emoji: x.peer_avatar_emoji,
      online: x.peer_online,
      last_seen_at: x.peer_last_seen_at,
    }, muted: x.muted, unread: x.unread, blocked_by_me: x.blocked_by_me,
    last_message: x.lm_id ? { id: x.lm_id, mine: x.lm_author === req.user.id, snippet: x.lm_snippet, deleted: x.lm_deleted, created_at: x.lm_at } : null })) });
});

r.get('/:chatId/e2ee/devices', async (req, res) => {
  const chatId = uuid.parse(req.params.chatId);
  const { peer_id } = await membership(chatId, req.user.id);
  const participantIds = [req.user.id, peer_id];
  await enableReadyChats({ chatId });
  const { rows: identities } = await query(
    'SELECT user_id, signing_public_jwk FROM e2ee_identities WHERE user_id = ANY($1::uuid[])',
    [participantIds],
  );
  const { rows: devices } = await query(
    `SELECT device_id, user_id, encryption_public_jwk, signing_public_jwk, signature, revoked_at
       FROM e2ee_devices
      WHERE user_id = ANY($1::uuid[])
      ORDER BY user_id, created_at, device_id`,
    [participantIds],
  );
  const { rows: [chat] } = await query(
    `SELECT c.e2ee_enabled_at IS NOT NULL AS enabled,
            me.e2ee_approved_at IS NOT NULL AS approved_by_me,
            peer.e2ee_approved_at IS NOT NULL AS approved_by_peer
       FROM private_chats c
       JOIN private_chat_members me ON me.chat_id = c.id AND me.user_id = $2
       JOIN private_chat_members peer ON peer.chat_id = c.id AND peer.user_id = $3
      WHERE c.id = $1`,
    [chatId, req.user.id, peer_id],
  );
  res.set('Cache-Control', 'no-store');
  res.json({ enabled: chat.enabled, approved_by_me: chat.approved_by_me, approved_by_peer: chat.approved_by_peer, identities, devices });
});

r.post('/:chatId/e2ee/enable', async (req, res) => {
  const chatId = uuid.parse(req.params.chatId);
  const { peer_id } = await membership(chatId, req.user.id);
  const participants = [req.user.id, peer_id];
  const { rows } = await query(
    `SELECT user_id, bool_and(signing_public_jwk IS NOT NULL) AS signing_ready FROM e2ee_devices
      WHERE user_id = ANY($1::uuid[]) AND revoked_at IS NULL GROUP BY user_id`,
    [participants],
  );
  if (new Set(rows.map((row) => row.user_id)).size !== 2) {
    throw new HttpError(409, 'Ambos os contactos precisam configurar pelo menos um dispositivo E2EE');
  }
  if (rows.some((row) => !row.signing_ready)) {
    throw new HttpError(409, 'Atualize o registo dos dispositivos E2EE antes de ativar a conversa');
  }
  await query(
    'UPDATE private_chat_members SET e2ee_approved_at = COALESCE(e2ee_approved_at, now()) WHERE chat_id = $1 AND user_id = $2',
    [chatId, req.user.id],
  );
  const { rows: approvals } = await query(
    'SELECT count(*)::int AS count FROM private_chat_members WHERE chat_id = $1 AND e2ee_approved_at IS NOT NULL',
    [chatId],
  );
  const enabled = approvals[0].count === 2;
  if (enabled) {
    await query('UPDATE private_chats SET e2ee_enabled_at = COALESCE(e2ee_enabled_at, now()) WHERE id = $1', [chatId]);
    both(req.user.id, peer_id, 'private.e2ee.enabled', { chat_id: chatId });
  } else {
    sendToUser(peer_id, 'private.e2ee.request', { chat_id: chatId });
  }
  res.json({ enabled, approved_by_me: true, approved_by_peer: enabled });
});

r.put('/:chatId/mute', async (req, res) => {
  const chatId = uuid.parse(req.params.chatId);
  const { muted } = z.object({ muted: z.boolean() }).parse(req.body ?? {});
  await membership(chatId, req.user.id);
  await query('UPDATE private_chat_members SET muted = $3 WHERE chat_id = $1 AND user_id = $2', [chatId, req.user.id, muted]);
  res.json({ muted });
});

r.post('/:chatId/mark-unread', async (req, res) => {
  const chatId = uuid.parse(req.params.chatId);
  await membership(chatId, req.user.id);
  await query(
    'UPDATE private_chat_members SET marked_unread_at = now() WHERE chat_id = $1 AND user_id = $2',
    [chatId, req.user.id],
  );
  sendToUser(req.user.id, 'private.unread', { chat_id: chatId, marked_unread: true });
  res.json({ marked_unread: true });
});

r.put('/:chatId/attachments/:uploadId', express.raw({
  type: 'application/octet-stream',
  limit: 10 * 1024 * 1024 + 16,
}), async (req, res) => {
  const chatId = uuid.parse(req.params.chatId);
  const uploadId = uuid.parse(req.params.uploadId);
  const { peer_id } = await membership(chatId, req.user.id);
  if (!(await peerActive(peer_id)) || (await blockedEither(req.user.id, peer_id))) {
    throw new HttpError(403, 'Não foi possível enviar o anexo');
  }
  const encryptedHeader = req.get('x-attachment-encrypted');
  const encrypted = encryptedHeader == null || encryptedHeader === 'true';
  if (encryptedHeader != null && !['true', 'false'].includes(encryptedHeader)) {
    throw new HttpError(400, 'Indicador de cifra do anexo inválido');
  }
  if (!Buffer.isBuffer(req.body)) {
    throw new HttpError(400, 'O conteúdo do anexo é inválido');
  }
  if (encrypted && (req.body.length < 17 || req.body.length > 10 * 1024 * 1024 + 16)) {
    throw new HttpError(400, 'O anexo cifrado deve ter entre 17 bytes e 10 MiB + 16 bytes');
  }
  if (!encrypted && (req.body.length < 1 || req.body.length > 10 * 1024 * 1024)) {
    throw new HttpError(400, 'O anexo em claro deve ter entre 1 byte e 10 MiB');
  }
  const id = randomUUID();
  const playbackMode = req.get('x-attachment-playback') ?? 'once';
  if (!['once', 'replayable'].includes(playbackMode)) throw new HttpError(400, 'Modo de reprodução do anexo inválido');
  const playbackEnabled = playbackMode === 'replayable';
  const inserted = await query(
    `INSERT INTO private_attachments(id, chat_id, author_id, upload_id, ciphertext, ciphertext_size, playback_enabled, encrypted)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8)
     ON CONFLICT (chat_id, author_id, upload_id) DO NOTHING RETURNING id`,
    [id, chatId, req.user.id, uploadId, req.body, req.body.length, playbackEnabled, encrypted],
  );
  if (inserted.rowCount) return res.status(201).json({ id, size: req.body.length, expires_in_seconds: 86400 });
  const { rows: [existing] } = await query(
    `SELECT id, ciphertext, encrypted, expires_at > now() AS active,
            GREATEST(0, floor(extract(epoch FROM (expires_at - now()))))::int AS expires_in_seconds
       FROM private_attachments
      WHERE chat_id = $1 AND author_id = $2 AND upload_id = $3`,
    [chatId, req.user.id, uploadId],
  );
  if (!existing || !existing.active || existing.encrypted !== encrypted || !Buffer.from(existing.ciphertext).equals(req.body)) {
    throw new HttpError(409, 'O identificador do upload já foi usado com conteúdo ou modo diferente ou expirado');
  }
  res.json({ id: existing.id, size: req.body.length, expires_in_seconds: existing.expires_in_seconds });
});

r.get('/:chatId/attachments/:attachmentId', async (req, res) => {
  const chatId = uuid.parse(req.params.chatId);
  const attachmentId = uuid.parse(req.params.attachmentId);
  const { peer_id } = await membership(chatId, req.user.id);
  const { rows: [attachment] } = await query(
    `WITH consumed AS (
       DELETE FROM private_attachments
        WHERE id = $1 AND chat_id = $2 AND author_id = $3 AND playback_enabled = false
          AND message_id IS NOT NULL AND (expires_at IS NULL OR expires_at > now())
          AND NOT EXISTS (
            SELECT 1 FROM private_message_hidden hidden
             WHERE hidden.message_id = private_attachments.message_id AND hidden.user_id = $4
          )
        RETURNING ciphertext
     )
     SELECT ciphertext FROM consumed
     UNION ALL
     SELECT attachment.ciphertext FROM private_attachments attachment
      WHERE attachment.id = $1 AND attachment.chat_id = $2 AND attachment.playback_enabled = true
        AND attachment.author_id IN ($3, $4) AND attachment.message_id IS NOT NULL AND (attachment.expires_at IS NULL OR attachment.expires_at > now())
        AND NOT EXISTS (
          SELECT 1 FROM private_message_hidden hidden
           WHERE hidden.message_id = attachment.message_id AND hidden.user_id = $4
        )
     LIMIT 1`,
    [attachmentId, chatId, peer_id, req.user.id],
  );
  if (!attachment) throw new HttpError(404, 'Anexo não encontrado, já descarregado ou expirado');
  res.set({
    'Cache-Control': 'no-store, private',
    'Content-Type': 'application/octet-stream',
    'Content-Disposition': `attachment; filename="${attachmentId}.bin"`,
    'X-Content-Type-Options': 'nosniff',
  });
  res.send(attachment.ciphertext);
});

// O destinatário começou a reproduzir um áudio: é aqui que arranca a contagem de 24h (só uma vez).
r.post('/:chatId/attachments/:attachmentId/played', async (req, res) => {
  const chatId = uuid.parse(req.params.chatId);
  const attachmentId = uuid.parse(req.params.attachmentId);
  const { peer_id } = await membership(chatId, req.user.id);
  const common = `a.id = $1 AND a.chat_id = $2 AND a.author_id = $4 AND a.playback_enabled = true
        AND a.message_id IS NOT NULL AND (a.expires_at IS NULL OR a.expires_at > now())
        AND NOT EXISTS (SELECT 1 FROM private_message_hidden hidden
                         WHERE hidden.message_id = a.message_id AND hidden.user_id = $3)`;
  const { rows: [started] } = await query(
    `UPDATE private_attachments a
        SET first_played_at = now(), played_by = $3, expires_at = now() + interval '24 hours'
      WHERE ${common} AND a.first_played_at IS NULL
      RETURNING a.first_played_at, a.expires_at`,
    [attachmentId, chatId, req.user.id, peer_id],
  );
  if (started) {
    sendToUser(peer_id, 'private.attachment_played', { chat_id: chatId, attachment_id: attachmentId, ...started });
    return res.json({ started: true, first_played_at: started.first_played_at, expires_at: started.expires_at });
  }
  const { rows: [existing] } = await query(
    `SELECT a.first_played_at, a.expires_at FROM private_attachments a
      WHERE ${common} AND a.first_played_at IS NOT NULL`,
    [attachmentId, chatId, req.user.id, peer_id],
  );
  if (!existing) throw new HttpError(404, 'Áudio não encontrado, expirado ou enviado por si');
  res.json({ started: false, first_played_at: existing.first_played_at, expires_at: existing.expires_at });
});

r.get('/:chatId/messages', async (req, res) => {
  const chatId = uuid.parse(req.params.chatId);
  const { peer_id } = await membership(chatId, req.user.id);
  const q = z.object({ before: z.coerce.number().int().positive().optional(), after: z.coerce.number().int().nonnegative().optional(), limit: z.coerce.number().int().min(1).max(100).default(30) }).parse(req.query);
  const p = [chatId], where = ['m.chat_id = $1'];
  if (q.before) { p.push(q.before); where.push(`m.seq < $${p.length}`); }
  if (q.after !== undefined) { p.push(q.after); where.push(`m.seq > $${p.length}`); }
  p.push(req.user.id);
  where.push(`NOT EXISTS (SELECT 1 FROM private_message_hidden hidden WHERE hidden.message_id = m.id AND hidden.user_id = $${p.length})`);
  p.push(q.limit + 1);
  const asc = q.after !== undefined;
  const { rows } = await query(`${SELECT} WHERE ${where.join(' AND ')} ORDER BY m.seq ${asc ? 'ASC' : 'DESC'} LIMIT $${p.length}`, p);
  const more = rows.length > q.limit;
  const page = rows.slice(0, q.limit);
  if (!asc) page.reverse();
  const replyIds = [...new Set(page.map((message) => message.r_id).filter(Boolean))];
  if (replyIds.length) {
    const { rows: hiddenReplies } = await query(
      'SELECT message_id FROM private_message_hidden WHERE user_id = $1 AND message_id = ANY($2::uuid[])',
      [req.user.id, replyIds],
    );
    const hiddenIds = new Set(hiddenReplies.map((row) => row.message_id));
    for (const message of page) if (hiddenIds.has(message.r_id)) {
      message.r_id = null;
      message.r_author = null;
      message.r_snippet = null;
    }
  }
  // ao abrir a conversa, o que o destinatário recebe fica "entregue"
  const incoming = page.filter((x) => x.author_id !== req.user.id && !x.delivered_at).map((x) => x.id);
  if (incoming.length) {
    await query('UPDATE private_messages SET delivered_at = now() WHERE id = ANY($1::uuid[]) AND delivered_at IS NULL', [incoming]);
    sendToUser(peer_id, 'private.receipt', { chat_id: chatId, ids: incoming, state: 'delivered' });
    for (const x of page) if (incoming.includes(x.id)) x.delivered_at = new Date();
  }
  const out = page.map(serialize);
  await loadReactions('private', out, req.user.id);
  res.json({ messages: out, has_more: more, next_before: !asc && more ? Number(page[0].seq) : null });
});

r.post('/:chatId/messages', async (req, res) => {
  const chatId = uuid.parse(req.params.chatId);
  const { peer_id } = await membership(chatId, req.user.id);
  const b = z.object({
    client_id: uuid,
    body: Body.optional(),
    encrypted_payload: encryptedPayload.optional(),
    attachment_ids: z.array(uuid).max(5).default([]),
    attachment_metadata: z.array(plainAttachmentMetadata).max(5).default([]),
    reply_to: uuid.optional(),
  }).strict().refine((value) => value.encrypted_payload ? !value.body : true, {
    message: 'A mensagem E2EE não pode conter texto em claro',
  }).refine((value) => {
    if (value.encrypted_payload) return value.attachment_metadata.length === 0;
    return Boolean(value.body) || value.attachment_ids.length > 0;
  }, 'Uma mensagem deve conter texto ou pelo menos um anexo').parse(req.body ?? {});
  const dup = await query('SELECT id FROM private_messages WHERE author_id = $1 AND client_id = $2', [req.user.id, b.client_id]);
  if (dup.rowCount) return res.json({ message: await getOne(dup.rows[0].id, req.user.id), duplicate: true });
  if (!(await peerActive(peer_id)) || (await blockedEither(req.user.id, peer_id))) throw new HttpError(403, 'Não foi possível enviar a mensagem');
  const { rows: [chat] } = await query('SELECT e2ee_enabled_at IS NOT NULL AS enabled FROM private_chats WHERE id = $1', [chatId]);
  if (b.encrypted_payload && !chat.enabled) {
    throw new HttpError(409, 'Ative E2EE na conversa antes de enviar uma mensagem cifrada');
  }
  if (!b.encrypted_payload && chat.enabled && b.body && !b.attachment_ids.length) {
    throw new HttpError(409, 'Esta conversa exige mensagens E2EE; o envio sem cifragem foi recusado');
  }
  if (new Set(b.attachment_ids).size !== b.attachment_ids.length) {
    throw new HttpError(400, 'O mesmo anexo não pode ser associado mais de uma vez');
  }
  if (!b.encrypted_payload && b.attachment_ids.length) {
    if (b.attachment_metadata.length !== b.attachment_ids.length) {
      throw new HttpError(400, 'Os metadados não correspondem aos anexos enviados');
    }
    const metadataIds = b.attachment_metadata.map((item) => item.id);
    if (new Set(metadataIds).size !== metadataIds.length
      || metadataIds.some((id) => !b.attachment_ids.includes(id))) {
      throw new HttpError(400, 'Os identificadores dos anexos em claro são inválidos');
    }
  }
  const storedPayload = b.encrypted_payload ?? null;
  const repeatedValue = b.body ?? JSON.stringify(storedPayload);
  await checkSendLimits(req.user.id, repeatedValue, { chatId });
  if (storedPayload) {
    const participants = [req.user.id, peer_id];
    const { rows: activeDevices } = await query(
      `SELECT device_id, user_id, signing_public_jwk FROM e2ee_devices
        WHERE user_id = ANY($1::uuid[]) AND revoked_at IS NULL`,
      [participants],
    );
    const senderDevice = activeDevices.find((device) =>
      device.device_id === storedPayload.sender_device_id && device.user_id === req.user.id);
    if (!senderDevice?.signing_public_jwk) {
      throw new HttpError(403, 'O dispositivo de envio não está autorizado ou precisa ser atualizado');
    }
    // Registos antigos sem chave de assinatura (anteriores ao protocolo atual) ficam pendentes de
    // atualização: não são revogados nem apagados, mas deixam de bloquear o envio de toda a conversa.
    const devices = activeDevices.filter((device) => device.signing_public_jwk);
    if (new Set(devices.map((device) => device.user_id)).size !== 2) {
      throw new HttpError(409, 'Ambos os contactos precisam de um dispositivo E2EE ativo para enviar');
    }
    const envelopes = storedPayload.envelopes;
    if (devices.length !== Object.keys(envelopes).length || devices.length > 20) {
      throw new HttpError(409, 'A lista de dispositivos E2EE mudou. Atualize as chaves e tente novamente');
    }
    for (const device of devices) {
      const envelope = envelopes[device.device_id];
      if (!envelope || envelope.recipient_user_id !== device.user_id) {
        throw new HttpError(400, 'Falta um envelope cifrado para um dispositivo autorizado');
      }
      const context = messageContext({
        chatId,
        clientId: b.client_id,
        senderId: req.user.id,
        senderDeviceId: storedPayload.sender_device_id,
        recipientUserId: device.user_id,
        recipientDeviceId: device.device_id,
      });
      if (!verifySignature(
        senderDevice.signing_public_jwk,
        messageSigningPayload(context, envelope.enc, envelope.ct),
        envelope.signature,
      )) {
        throw new HttpError(400, 'A assinatura de um envelope E2EE é inválida');
      }
    }
  }
  if (!b.encrypted_payload && b.attachment_ids.length) {
    const { rows: attachments } = await query(
      `SELECT id, ciphertext_size
         FROM private_attachments
        WHERE id = ANY($1::uuid[]) AND chat_id = $2 AND author_id = $3
          AND message_id IS NULL AND encrypted = false AND expires_at > now()`,
      [b.attachment_ids, chatId, req.user.id],
    );
    if (attachments.length !== b.attachment_ids.length) {
      throw new HttpError(409, 'Um anexo em claro não pertence a esta conversa ou já foi associado');
    }
    for (const metadata of b.attachment_metadata) {
      const attachment = attachments.find((item) => item.id === metadata.id);
      if (!attachment || attachment.ciphertext_size !== metadata.size) {
        throw new HttpError(400, 'O tamanho declarado do anexo em claro não corresponde ao ficheiro enviado');
      }
    }
  }
  if (b.reply_to && !(await query(
    `SELECT 1 FROM private_messages message
      WHERE message.id = $1 AND message.chat_id = $2
        AND NOT EXISTS (SELECT 1 FROM private_message_hidden hidden WHERE hidden.message_id = message.id AND hidden.user_id = $3)`,
    [b.reply_to, chatId, req.user.id],
  )).rowCount) throw new HttpError(400, 'Mensagem de resposta inexistente');
  const insertedId = await tx(async (c) => {
    const ins = await c.query(
      `INSERT INTO private_messages(chat_id, author_id, client_id, body, encrypted_payload, attachment_ids, attachment_metadata, reply_to)
       VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8)
       ON CONFLICT (author_id, client_id) DO NOTHING RETURNING id`,
      [
        chatId, req.user.id, b.client_id, b.body ?? null, storedPayload,
        b.attachment_ids, JSON.stringify(b.attachment_metadata), b.reply_to ?? null,
      ],
    );
    if (!ins.rowCount) return null;
    const id = ins.rows[0].id;
    if (b.attachment_ids.length) {
      const attached = await c.query(
        `UPDATE private_attachments
            SET message_id = $1,
                expires_at = CASE WHEN playback_enabled THEN NULL ELSE expires_at END
          WHERE id = ANY($2::uuid[]) AND chat_id = $3 AND author_id = $4
            AND message_id IS NULL AND expires_at > now()
          RETURNING id`,
        [id, b.attachment_ids, chatId, req.user.id],
      );
      if (attached.rowCount !== b.attachment_ids.length) {
        throw new HttpError(409, 'Um anexo já foi associado a outra mensagem');
      }
    }
    return id;
  });
  if (!insertedId) {
    const e = await query('SELECT id FROM private_messages WHERE author_id = $1 AND client_id = $2', [req.user.id, b.client_id]);
    return res.json({ message: await getOne(e.rows[0].id, req.user.id), duplicate: true });
  }
  const id = insertedId;
  let message = await getOne(id, req.user.id);
  if (sendToUser(peer_id, 'private.new', message) > 0) { // destinatário ligado: entregue de imediato
    await query('UPDATE private_messages SET delivered_at = now() WHERE id = $1', [id]);
    message = await getOne(id, req.user.id);
  }
  queuePushToUser(peer_id, {
    eventId: id,
    kind: 'private_message',
    targetType: 'chat',
    targetId: chatId,
    chatId,
  });
  sendToUser(req.user.id, 'private.new', message); // outros dispositivos do autor
  message.reactions = [];
  res.status(201).json({ message, duplicate: false });
});

r.post('/:chatId/read', async (req, res) => {
  const chatId = uuid.parse(req.params.chatId);
  const { peer_id } = await membership(chatId, req.user.id);
  const { up_to_seq } = z.object({ up_to_seq: z.number().int().positive() }).parse(req.body ?? {});
  const { rows } = await query(
    `UPDATE private_messages SET read_at = now(), delivered_at = COALESCE(delivered_at, now())
      WHERE chat_id = $1 AND author_id <> $2 AND seq <= $3 AND read_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM private_message_hidden hidden WHERE hidden.message_id = private_messages.id AND hidden.user_id = $2)
      RETURNING id`, [chatId, req.user.id, up_to_seq]);
  await query(
    'UPDATE private_chat_members SET marked_unread_at = NULL WHERE chat_id = $1 AND user_id = $2',
    [chatId, req.user.id],
  );
  if (rows.length) sendToUser(peer_id, 'private.receipt', { chat_id: chatId, ids: rows.map((x) => x.id), state: 'read' });
  sendToUser(req.user.id, 'private.unread', { chat_id: chatId, marked_unread: false });
  res.json({ read: rows.length });
});

r.patch('/:chatId/messages/:id', async (req, res) => {
  const chatId = uuid.parse(req.params.chatId), id = uuid.parse(req.params.id);
  const { peer_id } = await membership(chatId, req.user.id);
  const { body } = z.object({ body: Body }).parse(req.body ?? {});
  await tx(async (c) => {
    const { rows: [m] } = await c.query(
      `SELECT author_id, deleted_at, read_at, encrypted_payload,
              created_at > now() - make_interval(mins => $3::int) AS in_window
         FROM private_messages
        WHERE id = $1 AND chat_id = $2
          AND NOT EXISTS (SELECT 1 FROM private_message_hidden hidden WHERE hidden.message_id = private_messages.id AND hidden.user_id = $4)
        FOR UPDATE`,
      [id, chatId, EDIT_WINDOW_MIN, req.user.id],
    );
    if (!m || m.deleted_at) throw new HttpError(404, 'Mensagem não encontrada');
    if (m.author_id !== req.user.id) throw new HttpError(403, 'Só o autor pode editar');
    if (m.encrypted_payload) throw new HttpError(409, 'Mensagens E2EE não podem ser editadas no servidor');
    if (m.read_at) throw new HttpError(403, 'Uma mensagem lida não pode ser editada');
    if (!m.in_window) throw new HttpError(403, `A edição só é possível nos primeiros ${EDIT_WINDOW_MIN} minutos`);
    await c.query('UPDATE private_messages SET body = $2, edited_at = now() WHERE id = $1', [id, body]);
  });
  const message = await getOne(id, req.user.id);
  sendToUser(req.user.id, 'private.edit', message);
  const { rowCount: hiddenForPeer } = await query(
    'SELECT 1 FROM private_message_hidden WHERE message_id = $1 AND user_id = $2',
    [id, peer_id],
  );
  if (!hiddenForPeer) sendToUser(peer_id, 'private.edit', message);
  res.json({ message });
});

// Apenas o autor apaga. A moderação não tem acesso às conversas privadas.
r.delete('/:chatId/messages/:id', async (req, res) => {
  const chatId = uuid.parse(req.params.chatId), id = uuid.parse(req.params.id);
  const { peer_id } = await membership(chatId, req.user.id);
  const scope = z.enum(['me', 'all']).default('all').parse(req.query.scope);
  const { rows: [m] } = await query('SELECT author_id, deleted_at, seq FROM private_messages WHERE id = $1 AND chat_id = $2', [id, chatId]);
  if (!m) throw new HttpError(404, 'Mensagem não encontrada');
  if (scope === 'me') {
    await query(
      'INSERT INTO private_message_hidden(message_id, user_id) VALUES($1, $2) ON CONFLICT DO NOTHING',
      [id, req.user.id],
    );
    sendToUser(req.user.id, 'private.hide', { chat_id: chatId, id });
    return res.json({ ok: true, scope });
  }
  if (m.author_id !== req.user.id) throw new HttpError(403, 'Só o autor pode apagar');
  if (!m.deleted_at) {
    await tx(async (c) => {
      await c.query('DELETE FROM private_attachments WHERE message_id = $1', [id]);
      await c.query(
        `UPDATE private_messages
            SET deleted_at = now(), deleted_by = $2, body = NULL, encrypted_payload = NULL, attachment_ids = '{}'
          WHERE id = $1`,
        [id, req.user.id],
      );
    });
    both(req.user.id, peer_id, 'private.delete', { chat_id: chatId, id, seq: Number(m.seq) });
  }
  res.json({ ok: true, scope });
});

r.use('/:chatId/messages/:id/reactions', reactionRoutes('private', async (req, id) => {
  const chatId = uuid.parse(req.params.chatId);
  const { peer_id } = await membership(chatId, req.user.id);
  if (!(await query(
    `SELECT 1 FROM private_messages message
      WHERE message.id = $1 AND message.chat_id = $2 AND message.deleted_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM private_message_hidden hidden WHERE hidden.message_id = message.id AND hidden.user_id = $3)`,
    [id, chatId, req.user.id],
  )).rowCount) throw new HttpError(404, 'Mensagem não encontrada');
  return { notify: (type, data) => both(req.user.id, peer_id, type, { chat_id: chatId, ...data }) };
}));

export default r;
