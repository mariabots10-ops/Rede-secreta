import { query } from '../db.js';
import { sendToUser } from '../ws/hub.js';
import { queuePushToUser } from './pushy.js';

export async function addNotification({ userId, kind, title, body = null, meta = {}, dedupeKey = null }) {
  const { rows: [preferences] } = await query(
    'SELECT muted_kinds FROM notification_preferences WHERE user_id = $1',
    [userId],
  );
  if ((preferences?.muted_kinds ?? []).includes(kind)) return null;

  const { rows: [row] } = await query(
     `INSERT INTO notifications(user_id, kind, title, body, meta, dedupe_key)
       VALUES($1, $2, $3, $4, $5, $6)
       ON CONFLICT (dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING
       RETURNING id, user_id, kind, title, body, meta, read_at, created_at`,
     [userId, kind, title, body, meta, dedupeKey],
  );
  if (!row) return null;
  sendToUser(userId, 'notification.new', row);
  queuePushToUser(userId, {
    eventId: row.id,
    kind,
    targetType: meta.target_type ?? (meta.group_id ? 'group' : 'notifications'),
    targetId: meta.target_id ?? meta.group_id ?? '',
  });
  return row;
}

export async function notifyGroupMembers(groupId, { actorId = null, kind = 'group', title, body = null, meta = {} }) {
  const { rows } = await query('SELECT user_id FROM group_members WHERE group_id = $1', [groupId]);
  const out = [];
  for (const row of rows) {
    if (actorId && row.user_id === actorId) continue;
    out.push(await addNotification({ userId: row.user_id, kind, title, body, meta: { ...meta, group_id: groupId } }));
  }
  return out;
}
