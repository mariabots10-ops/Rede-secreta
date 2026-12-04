import { Router } from 'express';
import { z } from 'zod';
import { query } from '../../db.js';
import { HttpError } from '../../utils/errors.js';
import { requireApproved, requireCommunityMember } from '../../middleware/auth.js';
import { isValidAvatarEmoji } from '../../utils/profile.js';
import {
  createEmailVerification,
  emailConfigured,
  emailDeliveryErrorCode,
  emailDeliveryFailureMessage,
  sendEmailVerification,
} from '../../utils/email.js';
import { logger } from '../../utils/logger.js';
import { audit } from '../../utils/audit.js';
import { decryptProfileData, encryptProfileData, profileLookupHash } from '../../utils/profile-data.js';

export const members = Router();
export const profile = Router();
members.use(requireCommunityMember);
profile.use(requireApproved);
profile.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
const phone = z.string().transform((value) => value.replace(/[\s()-]/g, '')).pipe(z.string().regex(/^\+[1-9]\d{7,14}$/, 'Use o formato internacional, ex.: +244...'));

// Nunca expõe telefone, nome de utilizador, ficha ou credenciais. O ramo só aparece se o membro autorizou.
const PUBLIC = `u.id, p.display_name, p.avatar_emoji, p.bio,
  CASE WHEN p.show_branch THEN a.branch END AS branch, u.status, u.created_at AS joined_at,
  p.phone_e164_enc, p.email_enc, p.email_verified_at, p.show_phone, p.show_email,
  EXISTS(SELECT 1 FROM contact_relationships cr WHERE cr.status = 'ACCEPTED'
    AND cr.user_low = LEAST($1::uuid, u.id) AND cr.user_high = GREATEST($1::uuid, u.id)) AS is_contact,
  EXISTS(SELECT 1 FROM user_blocks b WHERE b.blocker_id = $1 AND b.blocked_id = u.id) AS blocked_by_me`;
const FROM = `FROM users u JOIN user_profiles p ON p.user_id = u.id LEFT JOIN applications a ON a.user_id = u.id
  WHERE u.status = 'ACTIVE' AND u.deleted_at IS NULL AND u.id <> $1
    AND NOT EXISTS (SELECT 1 FROM user_blocks b WHERE b.blocker_id = u.id AND b.blocked_id = $1)`;
const serializePublicMember = (member) => {
  const result = {
    ...member,
    phone_e164: member.show_phone ? decryptProfileData(member.phone_e164_enc) : null,
    email: member.show_email && member.email_verified_at ? decryptProfileData(member.email_enc) : null,
  };
  delete result.phone_e164_enc;
  delete result.email_enc;
  delete result.email_verified_at;
  return result;
};
const serializeMemberSummary = (member) => {
  const result = { ...member };
  delete result.phone_e164_enc;
  delete result.email_enc;
  delete result.email_verified_at;
  delete result.show_phone;
  delete result.show_email;
  delete result.is_contact;
  delete result.joined_at;
  return result;
};

members.get('/', async (req, res) => {
  const q = z.object({ q: z.string().trim().min(1).max(60).optional(), after: z.string().uuid().optional(), limit: z.coerce.number().int().min(1).max(100).default(30) }).parse(req.query);
  const like = q.q ? `%${q.q.replace(/[\\%_]/g, '\\$&')}%` : null;
  const { rows } = await query(
    `SELECT ${PUBLIC} ${FROM}
       AND ($2::text IS NULL OR p.display_name ILIKE $2)
       AND ($3::uuid IS NULL OR (lower(p.display_name), u.id) > (SELECT lower(display_name), user_id FROM user_profiles WHERE user_id = $3))
     ORDER BY lower(p.display_name), u.id LIMIT $4`, [req.user.id, like, q.after ?? null, q.limit + 1]);
  const more = rows.length > q.limit;
  const page = rows.slice(0, q.limit);
  res.json({ members: page.map(serializeMemberSummary), has_more: more, next_after: more ? page.at(-1).id : null });
});

members.get('/:id', async (req, res) => {
  const id = z.string().uuid().parse(req.params.id);
  const { rows: [m] } = await query(`SELECT ${PUBLIC}, u.username ${FROM} AND u.id = $2`, [req.user.id, id]);
  if (!m) throw new HttpError(404, 'Membro não encontrado');
  const presence = m.is_contact ? await query(
    `SELECT EXISTS(SELECT 1 FROM user_sessions s WHERE s.user_id = $1 AND s.revoked_at IS NULL
      AND s.expires_at > now() AND s.last_seen_at > now() - interval '5 minutes') AS online,
      (SELECT max(last_seen_at) FROM user_sessions WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > now()) AS last_seen_at`,
    [id],
  ) : null;
  res.set('Cache-Control', 'no-store');
  res.json({ member: { ...serializePublicMember(m), ...(presence?.rows[0] ?? { online: null, last_seen_at: null }) } });
});

profile.get('/', async (req, res) => {
  const { rows: [p] } = await query(
    `SELECT display_name, bio, show_branch, show_phone, show_email,
            phone_e164_enc, email_enc, email_verified_at, avatar_emoji
       FROM user_profiles WHERE user_id = $1`,
    [req.user.id]);
  const result = { ...p, phone_e164: decryptProfileData(p.phone_e164_enc), email: decryptProfileData(p.email_enc) };
  delete result.phone_e164_enc;
  delete result.email_enc;
  res.json({ profile: result });
});
profile.patch('/', async (req, res) => {
  const b = z.object({
    display_name: z.string().trim().min(2).max(60).optional(),
    bio: z.string().trim().max(300).optional(),
    show_branch: z.boolean().optional(),
    show_phone: z.boolean().optional(),
    show_email: z.boolean().optional(),
    phone_e164: phone.nullable().optional(),
    avatar_emoji: z.string().refine(isValidAvatarEmoji, 'Escolha um único emoji válido').optional(),
  }).parse(req.body ?? {});
  const phoneProvided = Object.hasOwn(b, 'phone_e164');
  if (b.show_email === true) {
    const { rows: [current] } = await query('SELECT email_verified_at FROM user_profiles WHERE user_id = $1', [req.user.id]);
    if (!current?.email_verified_at) throw new HttpError(409, 'Confirme o email antes de o disponibilizar no perfil');
  }
  await query(
    `UPDATE user_profiles SET display_name = COALESCE($2, display_name), bio = COALESCE($3, bio),
       show_branch = COALESCE($4, show_branch), avatar_emoji = COALESCE($5, avatar_emoji),
       show_phone = COALESCE($6, show_phone), show_email = COALESCE($7, show_email),
       phone_e164_enc = CASE WHEN $8 THEN $9 ELSE phone_e164_enc END,
       phone_lookup_hash = CASE WHEN $8 THEN $10 ELSE phone_lookup_hash END,
       phone_e164 = NULL WHERE user_id = $1`,
    [
      req.user.id, b.display_name ?? null, b.bio ?? null, b.show_branch ?? null,
      b.avatar_emoji ?? null, b.show_phone ?? null, b.show_email ?? null,
      phoneProvided, encryptProfileData(b.phone_e164), profileLookupHash('phone', b.phone_e164),
    ]);
  const { rows: [p] } = await query(
    `SELECT display_name, bio, show_branch, show_phone, show_email, phone_e164_enc,
            email_enc, email_verified_at, avatar_emoji FROM user_profiles WHERE user_id = $1`,
    [req.user.id],
  );
  const result = { ...p, phone_e164: decryptProfileData(p.phone_e164_enc), email: decryptProfileData(p.email_enc) };
  delete result.phone_e164_enc;
  delete result.email_enc;
  res.json({ profile: result });
});

profile.put('/email', async (req, res) => {
  const { email } = z.object({ email: z.string().trim().toLowerCase().email().max(254) }).parse(req.body ?? {});
  const emailEncrypted = encryptProfileData(email);
  const emailLookupHash = profileLookupHash('email', email);
  try {
    const { rows: [profileRow] } = await query(
      `UPDATE user_profiles SET email = NULL, email_enc = $2, email_lookup_hash = $3,
              email_verified_at = NULL, show_email = false
        WHERE user_id = $1 AND (email_lookup_hash IS DISTINCT FROM $3 OR email_verified_at IS NULL)
        RETURNING email_lookup_hash`,
      [req.user.id, emailEncrypted, emailLookupHash]);
    if (!profileRow) {
      res.json({ email, verified: true, verification_sent: false });
      return;
    }
    await audit(null, { actor: req.user.id, action: 'ACCOUNT_EMAIL_CHANGED', targetType: 'user', targetId: req.user.id, ip: req.ip });
    const token = await createEmailVerification(req.user.id, email);
    if (!emailConfigured) {
      res.json({ email, verified: false, verification_sent: false, message: 'Configure um serviço de email no servidor para enviar a confirmação.' });
      return;
    }
    if (!token) {
      res.json({
        email,
        verified: false,
        verification_sent: false,
        message: 'Uma confirmação foi enviada recentemente. Aguarde antes de pedir outra.',
      });
      return;
    }
    try {
      await sendEmailVerification(email, token);
    } catch (error) {
      logger.error({ msg: 'verification email delivery failed', userId: req.user.id, errorCode: emailDeliveryErrorCode(error) });
      res.status(503).json({ error: emailDeliveryFailureMessage(error) });
      return;
    }
    res.json({ email, verified: false, verification_sent: true });
  } catch (error) {
    if (error.code === '23505' && error.constraint === 'user_profiles_email_lookup_hash_uq') {
      throw new HttpError(409, 'Este email já está associado a outra conta');
    }
    throw error;
  }
});
