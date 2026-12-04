import { Router } from 'express';
import { z } from 'zod';
import { query, tx } from '../../db.js';
import { requireApproved } from '../../middleware/auth.js';
import config from '../../config.js';
import { audit } from '../../utils/audit.js';
import { newInviteCode, normalizeCode, sha256 } from '../../utils/crypto.js';
import { HttpError } from '../../utils/errors.js';
import { acceptContactInvitation } from '../../utils/contacts.js';
import { queuePushToUser } from '../../utils/pushy.js';
import { decryptProfileData } from '../../utils/profile-data.js';

const r = Router();
r.use(requireApproved);

const InviteCode = z.string().trim().min(8).max(40);

r.get('/', async (req, res) => {
  const { rows } = await query(
    `SELECT peer.id, profile.display_name, profile.avatar_emoji, profile.bio,
            CASE WHEN profile.show_branch THEN application.branch END AS branch,
            relation.created_at,
            EXISTS(SELECT 1 FROM user_sessions s WHERE s.user_id = peer.id AND s.revoked_at IS NULL AND s.expires_at > now()
              AND s.last_seen_at > now() - make_interval(mins => 5)) AS online,
            (SELECT max(s.last_seen_at) FROM user_sessions s
              WHERE s.user_id = peer.id AND s.revoked_at IS NULL AND s.expires_at > now()) AS last_seen_at
       FROM contact_relationships relation
       JOIN users me ON me.id = $1
       JOIN users peer ON peer.id = CASE WHEN relation.user_low = $1 THEN relation.user_high ELSE relation.user_low END
       JOIN user_profiles profile ON profile.user_id = peer.id
       LEFT JOIN applications application ON application.user_id = peer.id
      WHERE relation.status = 'ACCEPTED'
        AND $1 IN (relation.user_low, relation.user_high)
        AND peer.status = 'ACTIVE' AND peer.deleted_at IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM user_blocks block
           WHERE (block.blocker_id = $1 AND block.blocked_id = peer.id)
              OR (block.blocker_id = peer.id AND block.blocked_id = $1)
        )
      ORDER BY lower(profile.display_name), peer.id`,
    [req.user.id],
  );
  res.json({ contacts: rows });
});

r.get('/:userId/profile', async (req, res) => {
  const peerId = z.string().uuid().parse(req.params.userId);
  if (peerId === req.user.id) throw new HttpError(404, 'Perfil não encontrado');
  const { rows: [profile] } = await query(
    `SELECT peer.id, peer.username, peer.created_at AS joined_at, peer.status,
            data.display_name, data.avatar_emoji, data.bio, data.show_branch,
            data.show_phone, data.show_email, data.phone_e164_enc, data.email_enc,
            data.email_verified_at,
            CASE WHEN data.show_branch THEN application.branch END AS branch
       FROM contact_relationships relation
       JOIN users peer ON peer.id = $2 AND peer.status = 'ACTIVE' AND peer.deleted_at IS NULL
       JOIN user_profiles data ON data.user_id = peer.id
       LEFT JOIN applications application ON application.user_id = peer.id
      WHERE relation.status = 'ACCEPTED'
        AND relation.user_low = LEAST($1::uuid, $2::uuid)
        AND relation.user_high = GREATEST($1::uuid, $2::uuid)
        AND NOT EXISTS (
          SELECT 1 FROM user_blocks block
           WHERE (block.blocker_id = $1 AND block.blocked_id = $2)
              OR (block.blocker_id = $2 AND block.blocked_id = $1)
        )`,
    [req.user.id, peerId],
  );
  if (!profile) throw new HttpError(404, 'Perfil não encontrado');
  const { rows: [presence] } = await query(
    `SELECT EXISTS(SELECT 1 FROM user_sessions s WHERE s.user_id = $1 AND s.revoked_at IS NULL
      AND s.expires_at > now() AND s.last_seen_at > now() - interval '5 minutes') AS online,
      (SELECT max(last_seen_at) FROM user_sessions WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > now()) AS last_seen_at`,
    [peerId],
  );
  const result = {
    ...profile,
    phone_e164: profile.show_phone ? decryptProfileData(profile.phone_e164_enc) : null,
    email: profile.show_email && profile.email_verified_at ? decryptProfileData(profile.email_enc) : null,
    ...presence,
    is_contact: true,
  };
  delete result.phone_e164_enc;
  delete result.email_enc;
  delete result.email_verified_at;
  delete result.show_phone;
  delete result.show_email;
  delete result.show_branch;
  res.set('Cache-Control', 'no-store');
  res.json({ profile: result });
});

r.delete('/:userId', async (req, res) => {
  const peerId = z.string().uuid().parse(req.params.userId);
  if (peerId === req.user.id) throw new HttpError(400, 'Contacto inválido');
  const low = [req.user.id, peerId].sort()[0];
  const high = [req.user.id, peerId].sort()[1];
  const { rowCount } = await query(
    `UPDATE contact_relationships SET status = 'REVOKED', updated_at = now()
      WHERE user_low = $1 AND user_high = $2 AND status = 'ACCEPTED'`,
    [low, high],
  );
  if (!rowCount) throw new HttpError(404, 'Contacto não encontrado');
  await audit(null, { actor: req.user.id, action: 'CONTACT_RELATION_REVOKED', targetType: 'user', targetId: peerId, ip: req.ip });
  res.json({ revoked: true });
});

r.get('/invites', async (req, res) => {
  const { rows } = await query(
    `SELECT id, status, expires_at, created_at, used_at,
            CASE WHEN status = 'ACTIVE' AND expires_at <= now() THEN 'EXPIRED' ELSE status END AS state
       FROM contact_invitations
      WHERE created_by = $1
      ORDER BY created_at DESC LIMIT 100`,
    [req.user.id],
  );
  res.json({ invitations: rows });
});

r.post('/invites', async (req, res) => {
  const code = newInviteCode();
  const { rows: [invite] } = await tx(async (c) => {
    await c.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [req.user.id]);
    const { rows: [usage] } = await c.query(
      `SELECT count(*)::int AS count FROM contact_invitations
        WHERE created_by = $1 AND created_at > now() - interval '24 hours'`,
      [req.user.id],
    );
    if (usage.count >= 20) throw new HttpError(429, 'Limite diário de convites atingido. Tente novamente amanhã.');
    const { rows: [created] } = await c.query(
      `INSERT INTO contact_invitations(created_by, token_hash, expires_at)
       VALUES($1, $2, now() + make_interval(hours => $3::int)) RETURNING id, expires_at`,
      [req.user.id, sha256(normalizeCode(code)), config.contactInviteTtlHours],
    );
    await audit(c, { actor: req.user.id, action: 'CONTACT_INVITE_CREATED', targetType: 'contact_invitation', targetId: created.id, ip: req.ip });
    return { rows: [created] };
  });
  res.status(201).json({ id: invite.id, code, expires_at: invite.expires_at });
});

r.post('/invites/accept', async (req, res) => {
  const { code } = z.object({ code: InviteCode }).parse(req.body ?? {});
  const relationship = await tx(async (c) => acceptContactInvitation(c, code, req.user.id, req.ip));
  queuePushToUser(relationship.contact_id, {
    eventId: relationship.invitation_id,
    kind: 'invite',
    targetType: 'contact',
    targetId: req.user.id,
  });
  res.status(201).json({ relationship });
});

r.post('/invites/reject', async (req, res) => {
  const { code } = z.object({ code: InviteCode }).parse(req.body ?? {});
  await tx(async (c) => {
    const { rows: [invite] } = await c.query(
      `UPDATE contact_invitations SET status = 'REJECTED'
        WHERE token_hash = $1 AND status = 'ACTIVE' AND expires_at > now() AND created_by <> $2
        RETURNING id, created_by`,
      [sha256(normalizeCode(code)), req.user.id],
    );
    if (!invite) throw new HttpError(404, 'Convite inválido ou expirado');
    await audit(c, { actor: req.user.id, action: 'CONTACT_INVITE_REJECTED', targetType: 'contact_invitation', targetId: invite.id, meta: { inviter: invite.created_by }, ip: req.ip });
  });
  res.json({ rejected: true });
});

r.post('/invites/:id/revoke', async (req, res) => {
  const id = z.string().uuid().parse(req.params.id);
  const { rowCount } = await query(
    `UPDATE contact_invitations SET status = 'REVOKED', revoked_at = now()
      WHERE id = $1 AND created_by = $2 AND status = 'ACTIVE'`,
    [id, req.user.id],
  );
  if (!rowCount) throw new HttpError(404, 'Convite ativo não encontrado');
  await audit(null, { actor: req.user.id, action: 'CONTACT_INVITE_REVOKED', targetType: 'contact_invitation', targetId: id, ip: req.ip });
  res.json({ revoked: true });
});

export default r;
