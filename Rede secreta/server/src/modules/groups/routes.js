import { Router } from 'express';
import { z } from 'zod';
import { query } from '../../db.js';
import { HttpError } from '../../utils/errors.js';
import { requireCommunityMember, requirePermission, userHasPermission } from '../../middleware/auth.js';
import { notifyGroupMembers } from '../../utils/notifications.js';

const r = Router();
r.use(requireCommunityMember);

const slug = z.string().trim().toLowerCase().regex(/^[a-z0-9-]+$/, 'Use apenas letras, números e hífen');
const CreateGroup = z.object({
  name: z.string().trim().min(2).max(80),
  slug: slug.optional(),
  description: z.string().trim().max(500).optional(),
});
const Announcement = z.object({ title: z.string().trim().min(1).max(80), body: z.string().trim().min(1).max(2000) });

const normalizeSlug = (value) => value.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

const memberRole = async (groupId, userId) => {
  const { rows: [row] } = await query('SELECT role FROM group_members WHERE group_id = $1 AND user_id = $2', [groupId, userId]);
  return row?.role ?? null;
};

r.get('/', async (req, res) => {
  const { rows } = await query(
    `SELECT g.id, g.slug, g.name, g.description, g.created_at,
            COUNT(gm.user_id)::int AS member_count,
            EXISTS(SELECT 1 FROM group_members gm2 WHERE gm2.group_id = g.id AND gm2.user_id = $1) AS joined,
            (SELECT gm3.role FROM group_members gm3 WHERE gm3.group_id = g.id AND gm3.user_id = $1) AS my_role
       FROM groups g
       LEFT JOIN group_members gm ON gm.group_id = g.id
      GROUP BY g.id
      ORDER BY g.name ASC`,
    [req.user.id],
  );
  res.json({ groups: rows.map((group) => ({ ...group, joined: !!group.joined, my_role: group.my_role ?? null })) });
});

r.post('/', requirePermission('manage_groups'), async (req, res) => {
  const b = CreateGroup.parse(req.body ?? {});
  const slugValue = normalizeSlug(b.slug ?? b.name);
  if (!slugValue) throw new HttpError(400, 'Slug inválido');

  const { rows: [group] } = await query(
    `INSERT INTO groups(slug, name, description, created_by)
       VALUES($1, $2, $3, $4)
       RETURNING id, slug, name, description, created_by, created_at`,
    [slugValue, b.name, b.description ?? null, req.user.id],
  );
  await query('INSERT INTO group_members(group_id, user_id, role) VALUES($1, $2, $3) ON CONFLICT DO NOTHING', [group.id, req.user.id, 'owner']);
  res.status(201).json({ group });
});

r.get('/:id', async (req, res) => {
  const id = z.coerce.number().int().positive().parse(req.params.id);
  const { rows: [group] } = await query(
    `SELECT g.id, g.slug, g.name, g.description, g.created_at, g.created_by,
            (SELECT COUNT(*)::int FROM group_members WHERE group_id = g.id) AS member_count,
            (SELECT role FROM group_members WHERE group_id = g.id AND user_id = $2) AS my_role
       FROM groups g
      WHERE g.id = $1`,
    [id, req.user.id],
  );
  if (!group) throw new HttpError(404, 'Grupo não encontrado');
  const role = group.my_role ?? await memberRole(id, req.user.id);
  if (!role) throw new HttpError(403, 'Você não é membro deste grupo');
  const { rows: members } = await query(
    `SELECT gm.role, u.id AS user_id, p.display_name, p.avatar_emoji
       FROM group_members gm
       JOIN users u ON u.id = gm.user_id
       JOIN user_profiles p ON p.user_id = gm.user_id
      WHERE gm.group_id = $1 ORDER BY p.display_name ASC`,
    [id],
  );
  res.json({ group: { ...group, members, my_role: role } });
});

r.post('/:id/join', async (req, res) => {
  const id = z.coerce.number().int().positive().parse(req.params.id);
  const { rows: [group] } = await query('SELECT id FROM groups WHERE id = $1', [id]);
  if (!group) throw new HttpError(404, 'Grupo não encontrado');
  const role = await memberRole(id, req.user.id);
  if (role) return res.json({ joined: true, role });
  await query('INSERT INTO group_members(group_id, user_id, role) VALUES($1, $2, $3)', [id, req.user.id, 'member']);
  res.json({ joined: true, role: 'member' });
});

r.delete('/:id/members/me', async (req, res) => {
  const id = z.coerce.number().int().positive().parse(req.params.id);
  const role = await memberRole(id, req.user.id);
  if (!role) return res.json({ joined: false });
  if (role === 'owner') throw new HttpError(400, 'O dono não pode sair do grupo');
  await query('DELETE FROM group_members WHERE group_id = $1 AND user_id = $2', [id, req.user.id]);
  res.json({ joined: false });
});

r.get('/:id/members', async (req, res) => {
  const id = z.coerce.number().int().positive().parse(req.params.id);
  const role = await memberRole(id, req.user.id);
  if (!role) throw new HttpError(403, 'Você não é membro deste grupo');
  const { rows } = await query(
    `SELECT gm.role, u.id AS user_id, p.display_name, p.avatar_emoji
       FROM group_members gm
       JOIN users u ON u.id = gm.user_id
       JOIN user_profiles p ON p.user_id = gm.user_id
      WHERE gm.group_id = $1 ORDER BY p.display_name ASC`,
    [id],
  );
  res.json({ members: rows });
});

r.get('/:id/announcements', async (req, res) => {
  const id = z.coerce.number().int().positive().parse(req.params.id);
  const role = await memberRole(id, req.user.id);
  if (!role) throw new HttpError(403, 'Você não é membro deste grupo');
  const { rows } = await query(
    `SELECT a.id, a.title, a.body, a.created_at, p.display_name AS author_name, p.avatar_emoji AS author_avatar_emoji
       FROM announcements a
       JOIN users u ON u.id = a.author_id
       JOIN user_profiles p ON p.user_id = u.id
      WHERE a.group_id = $1 ORDER BY a.created_at DESC LIMIT 50`,
    [id],
  );
  res.json({ announcements: rows });
});

r.post('/:id/announcements', async (req, res) => {
  const id = z.coerce.number().int().positive().parse(req.params.id);
  const role = await memberRole(id, req.user.id);
  if (!role) throw new HttpError(403, 'Você não é membro deste grupo');
  const canPublish = ['owner', 'admin'].includes(role) || await userHasPermission(req.user, 'manage_groups');
  if (!canPublish) throw new HttpError(403, 'Sem permissão para publicar comunicados');
  const b = Announcement.parse(req.body ?? {});

  const { rows: [announcement] } = await query(
    `INSERT INTO announcements(group_id, author_id, title, body)
       VALUES($1, $2, $3, $4)
       RETURNING id, group_id, author_id, title, body, created_at`,
    [id, req.user.id, b.title, b.body],
  );
  await notifyGroupMembers(id, { actorId: req.user.id, kind: 'group', title: b.title, body: b.body, meta: { group_id: id, announcement_id: announcement.id } });
  res.status(201).json({ announcement });
});

export default r;
