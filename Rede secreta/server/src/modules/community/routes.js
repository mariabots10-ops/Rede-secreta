import { Router } from 'express';
import { z } from 'zod';
import { query } from '../../db.js';
import { audit } from '../../utils/audit.js';
import { HttpError } from '../../utils/errors.js';
import { requireCommunityMember, isStaff, userHasPermission } from '../../middleware/auth.js';
import { extractLinks } from '../../utils/links.js';
import { broadcast } from '../../ws/hub.js';
import { Body, checkSendLimits, EDIT_WINDOW_MIN, RATE_PER_MIN, REPEAT_SECONDS } from '../../utils/messaging.js';
import { reactionRoutes, loadReactions } from '../reactions/routes.js';
import { addNotification } from '../../utils/notifications.js';

const r = Router();
r.use(requireCommunityMember);

let communityId;
const community = async () => (communityId ??= (await query("SELECT id FROM communities WHERE slug = 'principal'")).rows[0].id);

const SELECT = `SELECT m.id, m.seq, m.author_id, p.display_name, p.avatar_emoji,
    CASE WHEN m.deleted_at IS NULL THEN m.body END AS body, m.created_at, m.edited_at, (m.deleted_at IS NOT NULL) AS deleted,
    (SELECT count(*)::int FROM community_comments c WHERE c.message_id = m.id AND c.deleted_at IS NULL) AS comment_count,
    rm.id AS r_id, rp.display_name AS r_author, CASE WHEN rm.deleted_at IS NULL THEN left(rm.body, 80) END AS r_snippet
  FROM messages m JOIN user_profiles p ON p.user_id = m.author_id
  LEFT JOIN messages rm ON rm.id = m.reply_to LEFT JOIN user_profiles rp ON rp.user_id = rm.author_id`;

const COMMENT_SELECT = `SELECT c.id, c.seq, c.message_id, c.author_id, p.display_name, p.avatar_emoji,
    CASE WHEN c.deleted_at IS NULL THEN c.body END AS body, c.created_at, c.edited_at,
    (c.deleted_at IS NOT NULL) AS deleted, c.parent_id,
    parent.author_id AS parent_author_id, parent_profile.display_name AS parent_author,
    CASE WHEN parent.deleted_at IS NULL THEN left(parent.body, 80) END AS parent_snippet
  FROM community_comments c JOIN user_profiles p ON p.user_id = c.author_id
  LEFT JOIN community_comments parent ON parent.id = c.parent_id
  LEFT JOIN user_profiles parent_profile ON parent_profile.user_id = parent.author_id`;

const serialize = (x) => ({
  id: x.id, seq: Number(x.seq), author: { id: x.author_id, display_name: x.display_name, avatar_emoji: x.avatar_emoji },
  body: x.body, deleted: x.deleted, created_at: x.created_at, edited_at: x.edited_at,
  comment_count: Number(x.comment_count ?? 0),
  links: x.body ? extractLinks(x.body) : [],
  reply_to: x.r_id ? { id: x.r_id, author: x.r_author, snippet: x.r_snippet } : null,
});
const getOne = async (id) => serialize((await query(`${SELECT} WHERE m.id = $1`, [id])).rows[0]);
const serializeComment = (x) => ({
  id: x.id, seq: Number(x.seq), message_id: x.message_id,
  author: { id: x.author_id, display_name: x.display_name, avatar_emoji: x.avatar_emoji },
  body: x.body, deleted: x.deleted, created_at: x.created_at, edited_at: x.edited_at,
  reply_to: x.parent_id ? { id: x.parent_id, author: x.parent_author, snippet: x.parent_snippet } : null,
});
const getComment = async (id) => {
  const { rows: [comment] } = await query(`${COMMENT_SELECT} WHERE c.id = $1`, [id]);
  return comment ? serializeComment(comment) : null;
};

const Send = z.object({ client_id: z.string().uuid(), body: Body, reply_to: z.string().uuid().optional() });
const Edit = z.object({ body: Body });

r.get('/messages', async (req, res) => {
  const q = z.object({
    before: z.coerce.number().int().positive().optional(), after: z.coerce.number().int().nonnegative().optional(),
    limit: z.coerce.number().int().min(1).max(100).default(30), q: z.string().trim().min(2).max(100).optional(),
  }).parse(req.query);
  const p = [await community()], where = ['m.community_id = $1'];
  if (q.before) { p.push(q.before); where.push(`m.seq < $${p.length}`); }
  if (q.after !== undefined) { p.push(q.after); where.push(`m.seq > $${p.length}`); }
  if (q.q) { p.push(`%${q.q.replace(/[\\%_]/g, '\\$&')}%`); where.push(`m.deleted_at IS NULL AND m.body ILIKE $${p.length}`); }
  p.push(q.limit + 1);
  const asc = q.after !== undefined;
  const { rows } = await query(`${SELECT} WHERE ${where.join(' AND ')} ORDER BY m.seq ${asc ? 'ASC' : 'DESC'} LIMIT $${p.length}`, p);
  const more = rows.length > q.limit;
  const page = rows.slice(0, q.limit);
  if (!asc) page.reverse();
  const out = page.map(serialize);
  await loadReactions('community', out, req.user.id);
  res.json({ messages: out, has_more: more, next_before: !asc && more ? Number(page[0].seq) : null });
});

r.post('/messages', async (req, res) => {
  const b = Send.parse(req.body ?? {});
  const uid = req.user.id;
  const existing = await query('SELECT id FROM messages WHERE author_id = $1 AND client_id = $2', [uid, b.client_id]);
  if (existing.rowCount) { const dupMsg = await getOne(existing.rows[0].id); await loadReactions('community', [dupMsg], uid); return res.status(200).json({ message: dupMsg, duplicate: true }); }

  await checkSendLimits(uid, b.body);
  const cid = await community();
  if (b.reply_to && !(await query('SELECT 1 FROM messages WHERE id = $1 AND community_id = $2', [b.reply_to, cid])).rowCount) {
    throw new HttpError(400, 'Mensagem de resposta inexistente');
  }
  const ins = await query(
    `INSERT INTO messages(community_id, author_id, client_id, body, reply_to) VALUES($1,$2,$3,$4,$5)
     ON CONFLICT (author_id, client_id) DO NOTHING RETURNING id`, [cid, uid, b.client_id, b.body, b.reply_to ?? null]);
  if (!ins.rowCount) { // pedido simultâneo com o mesmo client_id
    const e = await query('SELECT id FROM messages WHERE author_id = $1 AND client_id = $2', [uid, b.client_id]);
    const dupMsg = await getOne(e.rows[0].id);
    await loadReactions('community', [dupMsg], uid);
    return res.status(200).json({ message: dupMsg, duplicate: true });
  }
  const message = await getOne(ins.rows[0].id);
  broadcast('message.new', message);
  message.reactions = [];
  res.status(201).json({ message, duplicate: false });
});

r.patch('/messages/:id', async (req, res) => {
  const id = z.string().uuid().parse(req.params.id);
  const { body } = Edit.parse(req.body ?? {});
  const { rows: [m] } = await query('SELECT author_id, deleted_at, created_at > now() - make_interval(mins => $2::int) AS in_window FROM messages WHERE id = $1', [id, EDIT_WINDOW_MIN]);
  if (!m || m.deleted_at) throw new HttpError(404, 'Mensagem não encontrada');
  if (!m.in_window) throw new HttpError(403, `A edição só é possível nos primeiros ${EDIT_WINDOW_MIN} minutos`);
  if (m.author_id !== req.user.id) {
    if (isStaff(req.user) && !req.user.mfaEnabled) throw new HttpError(403, 'Confirme a sua identidade antes de moderar.', { code: 'MFA_REQUIRED' });
    if (!(await userHasPermission(req.user, 'moderate_content'))) throw new HttpError(403, 'Sem permissão');
    await audit(null, { actor: req.user.id, action: 'MESSAGE_EDITED_MODERATION', targetType: 'message', targetId: id, meta: { author: m.author_id }, ip: req.ip });
  }
  await query('UPDATE messages SET body = $2, edited_at = now() WHERE id = $1', [id, body]);
  const message = await getOne(id);
  broadcast('message.edit', message);
  await loadReactions('community', [message], req.user.id);
  res.json({ message });
});

// Autor apaga a sua; moderação (com MFA) apaga qualquer uma e fica auditado.
r.delete('/messages/:id', async (req, res) => {
  const id = z.string().uuid().parse(req.params.id);
  const { rows: [m] } = await query('SELECT author_id, deleted_at, seq FROM messages WHERE id = $1', [id]);
  if (!m) throw new HttpError(404, 'Mensagem não encontrada');
  if (m.deleted_at) return res.json({ ok: true });
  const own = m.author_id === req.user.id;
  if (!own) {
    if (isStaff(req.user) && !req.user.mfaEnabled) throw new HttpError(403, 'Confirme a sua identidade antes de moderar.', { code: 'MFA_REQUIRED' });
    if (!(await userHasPermission(req.user, 'moderate_content'))) throw new HttpError(403, 'Sem permissão');
    await audit(null, { actor: req.user.id, action: 'MESSAGE_DELETED_MODERATION', targetType: 'message', targetId: id, meta: { author: m.author_id }, ip: req.ip });
  } else {
    await audit(null, { actor: req.user.id, action: 'MESSAGE_DELETED', targetType: 'message', targetId: id, ip: req.ip });
  }
  await query('UPDATE messages SET deleted_at = now(), deleted_by = $2 WHERE id = $1', [id, req.user.id]);
  broadcast('message.delete', { id, seq: Number(m.seq) });
  res.json({ ok: true });
});

r.get('/messages/:messageId/comments', async (req, res) => {
  const messageId = z.string().uuid().parse(req.params.messageId);
  const page = z.object({
    before: z.coerce.number().int().positive().optional(),
    limit: z.coerce.number().int().min(1).max(100).default(30),
  }).parse(req.query);
  if (!(await query('SELECT 1 FROM messages WHERE id = $1 AND deleted_at IS NULL', [messageId])).rowCount) {
    throw new HttpError(404, 'Publicação não encontrada');
  }
  const params = [messageId];
  const where = ['c.message_id = $1'];
  if (page.before) {
    params.push(page.before);
    where.push(`c.seq < $${params.length}`);
  }
  params.push(page.limit + 1);
  const { rows } = await query(
    `${COMMENT_SELECT} WHERE ${where.join(' AND ')} ORDER BY c.seq DESC LIMIT $${params.length}`,
    params,
  );
  const hasMore = rows.length > page.limit;
  const comments = rows.slice(0, page.limit).reverse().map(serializeComment);
  await loadReactions('comment', comments, req.user.id);
  res.json({ comments, has_more: hasMore, next_before: hasMore ? comments[0].seq : null });
});

r.post('/messages/:messageId/comments', async (req, res) => {
  const messageId = z.string().uuid().parse(req.params.messageId);
  const body = z.object({ client_id: z.string().uuid(), body: Body, parent_id: z.string().uuid().optional() }).parse(req.body ?? {});
  const { rows: [message] } = await query(
    'SELECT author_id FROM messages WHERE id = $1 AND deleted_at IS NULL',
    [messageId],
  );
  if (!message) throw new HttpError(404, 'Publicação não encontrada');

  const { rows: [existing] } = await query(
    'SELECT id, message_id FROM community_comments WHERE author_id = $1 AND client_id = $2',
    [req.user.id, body.client_id],
  );
  if (existing) {
    if (existing.message_id !== messageId) throw new HttpError(409, 'O identificador do comentário já foi utilizado');
    const comment = await getComment(existing.id);
    await loadReactions('comment', [comment], req.user.id);
    return res.json({ comment, duplicate: true });
  }

  if (body.parent_id) {
    const { rowCount } = await query(
      'SELECT 1 FROM community_comments WHERE id = $1 AND message_id = $2 AND parent_id IS NULL AND deleted_at IS NULL',
      [body.parent_id, messageId],
    );
    if (!rowCount) throw new HttpError(400, 'Comentário de resposta inválido');
  }
  const { rows: [recent] } = await query(
    'SELECT count(*)::int AS count FROM community_comments WHERE author_id = $1 AND created_at > now() - interval \'60 seconds\'',
    [req.user.id],
  );
  if (recent.count >= RATE_PER_MIN) throw new HttpError(429, 'Está a comentar demasiado depressa. Aguarde um momento.');
  if ((await query(
    `SELECT 1 FROM community_comments
      WHERE author_id = $1 AND message_id = $2 AND body = $3
        AND created_at > now() - make_interval(secs => $4::int)`,
    [req.user.id, messageId, body.body, REPEAT_SECONDS],
  )).rowCount) throw new HttpError(429, 'Comentário repetido. Aguarde antes de o enviar novamente.');
  await checkSendLimits(req.user.id, body.body);
  const { rows: [inserted] } = await query(
    `INSERT INTO community_comments(message_id, author_id, client_id, parent_id, body)
       VALUES($1, $2, $3, $4, $5)
       ON CONFLICT (author_id, client_id) DO NOTHING RETURNING id`,
    [messageId, req.user.id, body.client_id, body.parent_id ?? null, body.body],
  );
  if (!inserted) {
    const { rows: [duplicate] } = await query(
      'SELECT id, message_id FROM community_comments WHERE author_id = $1 AND client_id = $2',
      [req.user.id, body.client_id],
    );
    if (!duplicate || duplicate.message_id !== messageId) throw new HttpError(409, 'O identificador do comentário já foi utilizado');
    const comment = await getComment(duplicate.id);
    await loadReactions('comment', [comment], req.user.id);
    return res.json({ comment, duplicate: true });
  }

  const comment = await getComment(inserted.id);
  comment.reactions = [];
  broadcast('community.comment.new', comment);
  const recipientId = body.parent_id
    ? (await query('SELECT author_id FROM community_comments WHERE id = $1', [body.parent_id])).rows[0]?.author_id
    : message.author_id;
  if (recipientId && recipientId !== req.user.id) {
    await addNotification({
      userId: recipientId,
      kind: 'message',
      title: `${comment.author.display_name} ${body.parent_id ? 'respondeu ao seu comentário' : 'comentou na sua publicação'}`,
      meta: { target_type: 'community', target_id: messageId, comment_id: comment.id },
      dedupeKey: `community-comment:${comment.id}`,
    });
  }
  res.status(201).json({ comment, duplicate: false });
});

r.patch('/messages/:messageId/comments/:commentId', async (req, res) => {
  const messageId = z.string().uuid().parse(req.params.messageId);
  const commentId = z.string().uuid().parse(req.params.commentId);
  const { body } = z.object({ body: Body }).parse(req.body ?? {});
  const { rows: [comment] } = await query(
    'SELECT author_id, deleted_at FROM community_comments WHERE id = $1 AND message_id = $2',
    [commentId, messageId],
  );
  if (!comment || comment.deleted_at) throw new HttpError(404, 'Comentário não encontrado');
  if (comment.author_id !== req.user.id) throw new HttpError(403, 'Só o autor pode editar este comentário');
  await query('UPDATE community_comments SET body = $2, edited_at = now() WHERE id = $1', [commentId, body]);
  const updated = await getComment(commentId);
  await loadReactions('comment', [updated], req.user.id);
  broadcast('community.comment.edit', updated);
  res.json({ comment: updated });
});

r.delete('/messages/:messageId/comments/:commentId', async (req, res) => {
  const messageId = z.string().uuid().parse(req.params.messageId);
  const commentId = z.string().uuid().parse(req.params.commentId);
  const { rows: [comment] } = await query(
    'SELECT author_id, deleted_at FROM community_comments WHERE id = $1 AND message_id = $2',
    [commentId, messageId],
  );
  if (!comment) throw new HttpError(404, 'Comentário não encontrado');
  if (comment.deleted_at) return res.json({ ok: true });
  const own = comment.author_id === req.user.id;
  if (!own) {
    if (isStaff(req.user) && !req.user.mfaEnabled) throw new HttpError(403, 'Confirme a sua identidade antes de moderar.', { code: 'MFA_REQUIRED' });
    if (!(await userHasPermission(req.user, 'moderate_content'))) throw new HttpError(403, 'Sem permissão');
  }
  await query('UPDATE community_comments SET deleted_at = now(), deleted_by = $2 WHERE id = $1', [commentId, req.user.id]);
  await audit(null, {
    actor: req.user.id,
    action: own ? 'COMMENT_DELETED' : 'COMMENT_DELETED_MODERATION',
    targetType: 'community_comment',
    targetId: commentId,
    ...(own ? {} : { meta: { author: comment.author_id } }),
    ip: req.ip,
  });
  broadcast('community.comment.delete', { id: commentId, message_id: messageId });
  res.json({ ok: true });
});

r.use('/messages/:id/reactions', reactionRoutes('community', async (_req, id) => {
  if (!(await query('SELECT 1 FROM messages WHERE id = $1 AND deleted_at IS NULL', [id])).rowCount) throw new HttpError(404, 'Mensagem não encontrada');
  return { notify: (type, data) => broadcast(type, data) };
}));

r.use('/messages/:messageId/comments/:id/reactions', reactionRoutes('comment', async (req, id) => {
  const { rowCount } = await query(
    'SELECT 1 FROM community_comments WHERE id = $1 AND message_id = $2 AND deleted_at IS NULL',
    [id, req.params.messageId],
  );
  if (!rowCount) throw new HttpError(404, 'Comentário não encontrado');
  return { notify: (_type, data) => broadcast('community.comment.reaction', { ...data, comment_id: id, message_id: req.params.messageId }) };
}));

export default r;
