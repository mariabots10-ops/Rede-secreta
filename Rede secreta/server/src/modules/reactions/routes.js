import { Router } from 'express';
import { z } from 'zod';
import { query, tx } from '../../db.js';
import { HttpError } from '../../utils/errors.js';
import { queuePushToUser } from '../../utils/pushy.js';
import { addNotification } from '../../utils/notifications.js';

export const EMOJIS = ['👍', '❤️', '😂', '😮', '😢', '🔥', '👏', '💯', '🤝', '🫡', '🎯', '🙏'];
const COL = { community: 'message_id', private: 'private_message_id', comment: 'comment_id' };

// Junta `reactions: [{emoji, count, mine}]` a cada mensagem (uma só consulta para a página).
export async function loadReactions(kind, items, userId) {
  if (!items.length) return;
  const col = COL[kind];
  const people = kind === 'private' ? '' : ', json_agg(json_build_object(\'id\', r.user_id, \'display_name\', p.display_name) ORDER BY r.created_at) AS people';
  const profileJoin = kind === 'private' ? '' : 'JOIN user_profiles p ON p.user_id = r.user_id';
  const { rows } = await query(
    `SELECT r.${col} AS mid, r.emoji, count(*)::int AS count, bool_or(r.user_id = $2) AS mine${people}
       FROM reactions r ${profileJoin}
      WHERE r.${col} = ANY($1::uuid[]) GROUP BY r.${col}, r.emoji ORDER BY min(r.created_at)`, [items.map((i) => i.id), userId]);
  const map = new Map();
  for (const r of rows) {
    const reaction = { emoji: r.emoji, count: r.count, mine: r.mine };
    if (r.people) reaction.people = r.people;
    (map.get(r.mid) ?? map.set(r.mid, []).get(r.mid)).push(reaction);
  }
  for (const i of items) i.reactions = map.get(i.id) ?? [];
}

// guard(req, id) valida acesso à mensagem e devolve { notify(type, data) }.
export function reactionRoutes(kind, guard) {
  const col = COL[kind];
  const r = Router({ mergeParams: true });
  const Emoji = z.string().refine((e) => EMOJIS.includes(e), 'Emoji não permitido');
  const counts = async (id) => (await query(`SELECT emoji, count(*)::int AS count FROM reactions WHERE ${col} = $1 GROUP BY emoji ORDER BY min(created_at)`, [id])).rows;

  r.get('/', async (req, res) => {
    const id = z.string().uuid().parse(req.params.id);
    await guard(req, id);
    const { rows } = await query(
      `SELECT r.emoji, r.user_id, p.display_name FROM reactions r JOIN user_profiles p ON p.user_id = r.user_id
        WHERE r.${col} = $1 ORDER BY r.created_at`, [id]);
    const out = {};
    for (const x of rows) (out[x.emoji] ??= []).push({ id: x.user_id, display_name: x.display_name });
    res.json({ reactions: out });
  });

  const change = (add) => async (req, res) => {
    const id = z.string().uuid().parse(req.params.id);
    const emoji = Emoji.parse(req.params.emoji);
    const { notify } = await guard(req, id);
    let inserted = { rowCount: 0, rows: [] };
    if (add) {
      const create = (client) => client.query(
        `INSERT INTO reactions(${col}, user_id, emoji) VALUES($1,$2,$3)
         ON CONFLICT DO NOTHING RETURNING created_at`,
        [id, req.user.id, emoji],
      );
      if (kind === 'private') {
        inserted = await create({ query });
      } else {
        inserted = await tx(async (client) => {
          await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`${kind}:${id}:${req.user.id}`]);
          await client.query(`DELETE FROM reactions WHERE ${col} = $1 AND user_id = $2 AND emoji <> $3`, [id, req.user.id, emoji]);
          return create(client);
        });
      }
    } else {
      await query(`DELETE FROM reactions WHERE ${col} = $1 AND user_id = $2 AND emoji = $3`, [id, req.user.id, emoji]);
    }
    const c = await counts(id);
    notify('reaction.update', { message_id: id, counts: c, actor: req.user.id, emoji, action: add ? 'add' : 'remove' });
    if (inserted.rowCount) {
      const ownerQuery = kind === 'private'
        ? 'SELECT author_id, chat_id, NULL::uuid AS message_id FROM private_messages WHERE id = $1'
        : kind === 'comment'
          ? 'SELECT author_id, NULL::uuid AS chat_id, message_id FROM community_comments WHERE id = $1'
          : 'SELECT author_id, NULL::uuid AS chat_id, id AS message_id FROM messages WHERE id = $1';
      const { rows: [message] } = await query(ownerQuery, [id]);
      if (message && message.author_id !== req.user.id) {
        if (kind === 'private') {
          queuePushToUser(message.author_id, {
            eventId: `${id}:${req.user.id}:${inserted.rows[0].created_at.toISOString()}`,
            kind: 'reaction',
            targetType: 'chat',
            targetId: message.chat_id,
            chatId: message.chat_id,
          });
        } else {
          const { rows: [actor] } = await query('SELECT display_name FROM user_profiles WHERE user_id = $1', [req.user.id]);
          const targetType = kind === 'comment' ? 'comment' : 'message';
          await addNotification({
            userId: message.author_id,
            kind: 'reaction',
            title: `${actor.display_name} reagiu à sua ${targetType === 'comment' ? 'resposta' : 'publicação'}`,
            meta: { target_type: 'community', target_id: message.message_id, comment_id: kind === 'comment' ? id : null },
            dedupeKey: `community-reaction:${kind}:${id}:${req.user.id}`,
          });
        }
      }
    }
    res.json({ message_id: id, counts: c });
  };
  r.put('/:emoji', change(true));
  r.delete('/:emoji', change(false));
  return r;
}
export { HttpError };
