import { Router } from 'express';
import { z } from 'zod';
import { query } from '../../db.js';
import { requirePermission } from '../../middleware/auth.js';

const r = Router();
r.use(requirePermission('view_audit'));

r.get('/overview', async (_req, res) => {
  const [users, applicants, sessions, reports] = await Promise.all([
    query(`SELECT COUNT(*)::int AS count FROM users WHERE deleted_at IS NULL`),
    query(`SELECT COUNT(*)::int AS count FROM applications a JOIN users u ON u.id = a.user_id
      WHERE a.status IN ('PENDING', 'UNDER_REVIEW', 'NEEDS_CLARIFICATION') AND u.deleted_at IS NULL`),
    query(`SELECT COUNT(*)::int AS count FROM user_sessions WHERE revoked_at IS NULL AND expires_at > now() AND last_seen_at > now() - make_interval(mins => 60)`),
    query(`SELECT COUNT(*)::int AS count FROM message_reports WHERE status = 'OPEN'`),
  ]);

  const activeUsers = await query(`SELECT COUNT(*)::int AS count FROM users WHERE status = 'ACTIVE' AND deleted_at IS NULL`);
  const totalMessages = await query(`SELECT COUNT(*)::int AS count FROM messages`);

  res.json({
    generated_at: new Date().toISOString(),
    totals: {
      users: Number(users.rows[0].count),
      active_users: Number(activeUsers.rows[0].count),
      pending_applications: Number(applicants.rows[0].count),
      active_sessions: Number(sessions.rows[0].count),
      open_reports: Number(reports.rows[0].count),
      total_messages: Number(totalMessages.rows[0].count),
    },
  });
});

r.get('/audit', async (req, res) => {
  const q = z.object({
    limit: z.coerce.number().int().min(1).max(200).default(50),
    action: z.string().trim().optional(),
  }).parse(req.query);

  const { rows } = await query(
    `SELECT l.id, l.action, l.target_type, l.target_id, l.ip, l.created_at, u.username AS actor_name, l.meta
       FROM audit_logs l
       LEFT JOIN users u ON u.id = l.actor_id
      WHERE ($1::text IS NULL OR l.action = $1)
      ORDER BY l.created_at DESC
      LIMIT $2`,
    [q.action || null, q.limit],
  );

  res.json({ audit: rows });
});

export default r;
