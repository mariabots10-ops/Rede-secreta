import { Router } from 'express';
import argon2 from 'argon2';
import { authenticator } from 'otplib';
import { z } from 'zod';
import config from '../../config.js';
import { query, tx } from '../../db.js';
import { sha256, randomToken, normalizeCode, encrypt, decrypt } from '../../utils/crypto.js';
import { audit } from '../../utils/audit.js';
import { HttpError } from '../../utils/errors.js';
import { requireAuth } from '../../middleware/auth.js';
import { events } from '../../utils/events.js';
import { logger } from '../../utils/logger.js';
import {
  createEmailVerification,
  createPasswordReset,
  emailConfigured,
  emailDeliveryErrorCode,
  emailDeliveryFailureMessage,
  sendEmailVerification,
  sendPasswordReset,
} from '../../utils/email.js';
import { isValidAvatarEmoji } from '../../utils/profile.js';
import { acceptContactInvitation } from '../../utils/contacts.js';
import { queuePushToUser } from '../../utils/pushy.js';
import { decryptProfileData, encryptProfileData, profileLookupHash } from '../../utils/profile-data.js';

authenticator.options = { window: 1 };
const r = Router();
const DUMMY_HASH = await argon2.hash('dummy-password-for-timing', { type: argon2.argon2id });
const MAX_FAILS = 5, LOCK_MINUTES = 15;

const phone = z.string().transform((s) => s.replace(/[\s()-]/g, '')).pipe(z.string().regex(/^\+[1-9]\d{7,14}$/, 'Use o formato internacional, ex.: +244...'));
const text = (max = 80) => z.string().trim().min(1).max(max);

const Register = z.object({
  invite_code: z.string().min(8).max(40),
  username: z.string().trim().toLowerCase().regex(/^[a-z0-9_.]{3,32}$/, '3 a 32 caracteres: letras, números, _ ou .'),
  password: z.string().min(12, 'Mínimo de 12 caracteres').max(128),
  display_name: z.string().trim().min(2).max(60),
  email: z.string().trim().toLowerCase().email().max(254).optional(),
  avatar_emoji: z.string().refine(isValidAvatarEmoji, 'Escolha um único emoji válido').optional(),
  full_name: text(120), phone,
  branch: text(), military_region: text(), grade_category: text(), rank: text(),
  eligibility_confirmed: z.literal(true, { error: 'Confirmação de elegibilidade obrigatória' }),
});
const ContactRegister = z.object({
  invite_code: z.string().min(8).max(40),
  username: z.string().trim().toLowerCase().regex(/^[a-z0-9_.]{3,32}$/, '3 a 32 caracteres: letras, números, _ ou .'),
  password: z.string().min(12, 'Mínimo de 12 caracteres').max(128),
  display_name: z.string().trim().min(2).max(60),
  avatar_emoji: z.string().refine(isValidAvatarEmoji, 'Escolha um único emoji válido').optional(),
});
const Login = z.object({ username: z.string().trim().toLowerCase().max(32), password: z.string().max(128), totp: z.string().regex(/^\d{6}$/).optional() });

r.get('/invite/:code', async (req, res) => {
  const code = z.string().trim().min(8).max(40).parse(req.params.code);
  const tokenHash = sha256(normalizeCode(code));
  const { rows: [invitation] } = await query(
    `SELECT id, kind, recipient_label, expires_at, status, max_uses, uses_count,
            CASE
              WHEN status = 'REVOKED' THEN 'REVOKED'
              WHEN expires_at <= now() THEN 'EXPIRED'
              WHEN status = 'USED' OR uses_count >= max_uses THEN 'USED'
              WHEN status = 'ACTIVE' THEN 'ACTIVE'
              ELSE 'EXPIRED'
            END AS state
       FROM invitations WHERE token_hash = $1 LIMIT 1`,
    [tokenHash],
  );
  if (!invitation || invitation.state !== 'ACTIVE') {
    throw new HttpError(404, 'Convite inválido, utilizado, expirado ou revogado');
  }
  res.set('Cache-Control', 'no-store');
  res.json({
    valid: true,
    kind: invitation.kind,
    recipient_label: invitation.recipient_label,
    expires_at: invitation.expires_at,
    max_uses: invitation.max_uses,
    uses_remaining: Math.max(0, invitation.max_uses - invitation.uses_count),
  });
});

r.get('/contact-invite/:code', async (req, res) => {
  const code = z.string().trim().min(8).max(40).parse(req.params.code);
  const { rows: [invitation] } = await query(
    `SELECT id, expires_at, status,
            CASE
              WHEN status = 'REVOKED' THEN 'REVOKED'
              WHEN status = 'REJECTED' THEN 'REVOKED'
              WHEN expires_at <= now() THEN 'EXPIRED'
              WHEN status = 'USED' THEN 'USED'
              WHEN status = 'ACTIVE' THEN 'ACTIVE'
              ELSE 'EXPIRED'
            END AS state
       FROM contact_invitations WHERE token_hash = $1 LIMIT 1`,
    [sha256(normalizeCode(code))],
  );
  if (!invitation || invitation.state !== 'ACTIVE') {
    throw new HttpError(404, 'Convite inválido, utilizado, expirado ou revogado');
  }
  res.set('Cache-Control', 'no-store');
  res.json({ valid: true, kind: 'CONTACT', expires_at: invitation.expires_at, max_uses: 1, uses_remaining: 1 });
});

r.post('/register', async (req, res) => {
  const b = Register.parse(req.body ?? {});
  const hash = await argon2.hash(b.password, { type: argon2.argon2id });
  const phoneEncrypted = encryptProfileData(b.phone);
  const phoneLookupHash = profileLookupHash('phone', b.phone);
  const emailEncrypted = encryptProfileData(b.email);
  const emailLookupHash = profileLookupHash('email', b.email);
  const account = await tx(async (c) => {
    // Consumo atómico: só um pedido consegue usar o convite.
    const { rows: [inv] } = await c.query(
      `UPDATE invitations
          SET uses_count = uses_count + 1,
              status = CASE WHEN uses_count + 1 >= max_uses THEN 'USED' ELSE status END,
              used_at = CASE WHEN uses_count + 1 >= max_uses THEN now() ELSE used_at END
        WHERE token_hash = $1 AND status = 'ACTIVE' AND expires_at > now()
          AND uses_count < max_uses
          AND (kind = 'CODE' OR phone_lookup_hash = $2)
        RETURNING id, max_uses, uses_count`,
      [sha256(normalizeCode(b.invite_code)), phoneLookupHash]);
    if (!inv) throw new HttpError(400, 'Convite inválido ou expirado');
    let user;
    try {
      ({ rows: [user] } = await c.query('INSERT INTO users(username, password_hash) VALUES($1,$2) RETURNING id', [b.username, hash]));
    } catch (e) {
      if (e.code === '23505') throw new HttpError(409, 'Nome de utilizador indisponível'); // rollback devolve o convite
      throw e;
    }
    await c.query('UPDATE invitations SET used_by = $1 WHERE id = $2', [user.id, inv.id]);
    try {
      await c.query(
        `INSERT INTO user_profiles(
           user_id, display_name, phone_e164, phone_e164_enc, phone_lookup_hash,
           email, email_enc, email_lookup_hash, avatar_emoji
         ) VALUES($1,$2,NULL,$3,$4,NULL,$5,$6,$7)`,
        [user.id, b.display_name, phoneEncrypted, phoneLookupHash, emailEncrypted, emailLookupHash, b.avatar_emoji ?? '🧭']);
    } catch (error) {
      if (error.code === '23505' && ['user_profiles_email_uq', 'user_profiles_email_lookup_hash_uq'].includes(error.constraint)) {
        throw new HttpError(409, 'Este email já está associado a outra conta');
      }
      throw error;
    }
    await c.query("INSERT INTO user_roles(user_id, role_id) SELECT $1, id FROM roles WHERE name = 'MEMBER'", [user.id]);
    await c.query(
      `INSERT INTO applications(
         user_id, invitation_id, full_name, phone_e164, phone_e164_enc, phone_lookup_hash,
         branch, military_region, grade_category, rank, eligibility_confirmed
       ) VALUES($1,$2,$3,NULL,$4,$5,$6,$7,$8,$9,true)`,
      [user.id, inv.id, b.full_name, phoneEncrypted, phoneLookupHash, b.branch, b.military_region, b.grade_category, b.rank]);
    await audit(c, { actor: user.id, action: 'REGISTER', targetType: 'invitation', targetId: inv.id, ip: req.ip });
    return { id: user.id };
  });
  let verificationSent = false;
  let verificationIssue = '';
  if (b.email) {
    const token = await createEmailVerification(account.id, b.email);
    if (emailConfigured) {
      if (!token) {
        verificationIssue = 'Uma confirmação foi enviada recentemente. Aguarde antes de pedir outra.';
      } else {
        try {
          await sendEmailVerification(b.email, token);
          verificationSent = true;
        } catch (error) {
          logger.error({ msg: 'verification email delivery failed', userId: account.id, errorCode: emailDeliveryErrorCode(error) });
          verificationIssue = emailDeliveryFailureMessage(error);
        }
      }
    } else {
      logger.warn({ msg: 'verification email not sent; email provider is not configured', userId: account.id });
      verificationIssue = 'Candidatura enviada, mas o serviço de email não está configurado. Contacte a administração.';
    }
  }
  res.status(201).json({
    status: 'PENDING',
    verification_sent: verificationSent,
    message: b.email
      ? verificationSent
        ? 'Candidatura enviada. Confirme o endereço de email e aguarde a análise da equipa.'
        : verificationIssue || 'Candidatura enviada, mas não foi possível enviar a confirmação de email. Inicie sessão para tentar reenviá-la.'
      : 'Candidatura submetida. Aguarde a verificação do administrador.',
  });
});

r.post('/contact/register', async (req, res) => {
  const b = ContactRegister.parse(req.body ?? {});
  const hash = await argon2.hash(b.password, { type: argon2.argon2id });
  try {
    const user = await tx(async (c) => {
      const { rows: [created] } = await c.query(
        "INSERT INTO users(username, password_hash, status) VALUES($1, $2, 'ACTIVE') RETURNING id",
        [b.username, hash],
      );
      await c.query(
        'INSERT INTO user_profiles(user_id, display_name, avatar_emoji) VALUES($1, $2, $3)',
        [created.id, b.display_name, b.avatar_emoji ?? '🧭'],
      );
      await c.query(
        "INSERT INTO user_roles(user_id, role_id) SELECT $1, id FROM roles WHERE name = 'PRIVATE_CONTACT'",
        [created.id],
      );
      const relationship = await acceptContactInvitation(c, b.invite_code, created.id, req.ip);
      await audit(c, { actor: created.id, action: 'PRIVATE_CONTACT_REGISTERED', targetType: 'user', targetId: created.id, ip: req.ip });
      return { ...created, inviterId: relationship.contact_id, invitationId: relationship.invitation_id };
    });
    queuePushToUser(user.inviterId, {
      eventId: user.invitationId,
      kind: 'invite',
      targetType: 'contact',
      targetId: user.id,
    });
    res.status(201).json({
      status: 'ACTIVE',
      message: 'Conta criada. Já pode iniciar sessão e conversar com o contacto que o convidou.',
      user_id: user.id,
    });
  } catch (error) {
    if (error.code === '23505' && error.constraint === 'users_username_key') {
      throw new HttpError(409, 'Nome de utilizador indisponível');
    }
    throw error;
  }
});

r.post('/email/resend', requireAuth, async (req, res) => {
  if (!emailConfigured) throw new HttpError(503, 'O envio de email não está configurado. Contacte a administração.');
  const { rows: [profile] } = await query('SELECT email_enc, email_verified_at FROM user_profiles WHERE user_id = $1', [req.user.id]);
  const email = decryptProfileData(profile?.email_enc);
  if (!email) throw new HttpError(409, 'Adicione um email ao seu perfil antes de pedir a confirmação');
  if (profile.email_verified_at) throw new HttpError(409, 'Este endereço de email já está confirmado');
  const token = await createEmailVerification(req.user.id, email);
  if (!token) {
    res.json({ sent: false, message: 'Uma confirmação foi enviada recentemente. Aguarde antes de pedir outra.' });
    return;
  }
  try {
    await sendEmailVerification(email, token);
  } catch (error) {
    logger.error({ msg: 'verification email delivery failed', userId: req.user.id, errorCode: emailDeliveryErrorCode(error) });
    throw new HttpError(503, emailDeliveryFailureMessage(error));
  }
  res.json({ sent: true });
});

r.post('/email/verify', async (req, res) => {
  const { token } = z.object({ token: z.string().min(20).max(200) }).parse(req.body ?? {});
  const result = await tx(async (c) => {
    const { rows: [verification] } = await c.query(
      `UPDATE email_verification_tokens SET consumed_at = now()
        WHERE token_hash = $1 AND consumed_at IS NULL AND expires_at > now()
        RETURNING user_id, email_lookup_hash`,
      [sha256(token)]);
    if (!verification) throw new HttpError(400, 'A ligação de confirmação é inválida ou expirou');
    const { rowCount } = await c.query(
      `UPDATE user_profiles SET email_verified_at = now()
        WHERE user_id = $1 AND email_lookup_hash = $2 AND email_enc IS NOT NULL`,
      [verification.user_id, verification.email_lookup_hash]);
    if (!rowCount) throw new HttpError(409, 'O endereço foi alterado. Solicite uma nova ligação de confirmação.');
    await c.query('UPDATE email_verification_tokens SET consumed_at = now() WHERE user_id = $1 AND consumed_at IS NULL', [verification.user_id]);
    await audit(c, { actor: verification.user_id, action: 'EMAIL_VERIFIED', targetType: 'user', targetId: verification.user_id, ip: req.ip });
    return { user_id: verification.user_id };
  });
  res.json({ verified: true, user_id: result.user_id });
});

r.post('/password/forgot', async (req, res) => {
  const { email } = z.object({ email: z.string().trim().toLowerCase().email().max(254) }).parse(req.body ?? {});
  if (!emailConfigured) throw new HttpError(503, 'O envio de email não está configurado. Contacte a administração.');
  const emailLookupHash = profileLookupHash('email', email);
  const { rows: [profile] } = await query(
    `SELECT p.user_id FROM user_profiles p JOIN users u ON u.id = p.user_id
      WHERE p.email_lookup_hash = $1 AND p.email_verified_at IS NOT NULL AND u.deleted_at IS NULL`,
    [emailLookupHash]);
  if (profile) {
    const token = await createPasswordReset(profile.user_id);
    if (token) {
      try {
        await sendPasswordReset(email, token);
      } catch (error) {
        logger.error({ msg: 'password reset email delivery failed', userId: profile.user_id, errorCode: emailDeliveryErrorCode(error) });
      }
    }
  }
  res.json({ message: 'Se existir uma conta com este email confirmado, enviaremos as instruções de recuperação.' });
});

r.post('/password/reset', async (req, res) => {
  const { token, password } = z.object({
    token: z.string().min(20).max(200),
    password: z.string().min(12, 'Mínimo de 12 caracteres').max(128),
  }).parse(req.body ?? {});
  const hash = await argon2.hash(password, { type: argon2.argon2id });
  const sessionIds = await tx(async (c) => {
    const { rows: [reset] } = await c.query(
      `UPDATE password_reset_tokens SET consumed_at = now()
        WHERE token_hash = $1 AND consumed_at IS NULL AND expires_at > now()
        RETURNING user_id`,
      [sha256(token)]);
    if (!reset) throw new HttpError(400, 'A ligação de recuperação é inválida ou expirou');
    await c.query('UPDATE users SET password_hash = $2, failed_logins = 0, locked_until = NULL, updated_at = now() WHERE id = $1', [reset.user_id, hash]);
    await c.query('UPDATE password_reset_tokens SET consumed_at = now() WHERE user_id = $1 AND consumed_at IS NULL', [reset.user_id]);
    const { rows } = await c.query('UPDATE user_sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL RETURNING id', [reset.user_id]);
    await audit(c, { actor: reset.user_id, action: 'PASSWORD_RESET', targetType: 'user', targetId: reset.user_id, ip: req.ip });
    return rows.map((row) => row.id);
  });
  for (const id of sessionIds) events.emit('session.revoked', id);
  res.json({ reset: true });
});

r.post('/login', async (req, res) => {
  const b = Login.parse(req.body ?? {});
  const { rows: [u] } = await query('SELECT * FROM users WHERE username = $1 AND deleted_at IS NULL', [b.username]);
  if (u?.locked_until && u.locked_until > new Date()) throw new HttpError(429, 'Conta temporariamente bloqueada. Tente mais tarde.');
  let ok = (await argon2.verify(u?.password_hash ?? DUMMY_HASH, b.password).catch(() => false)) && !!u;
  if (ok && u.mfa_enabled) {
    if (!b.totp) throw new HttpError(401, 'Código MFA necessário', { mfa_required: true });
    ok = authenticator.check(b.totp, decrypt(u.mfa_secret_enc));
  }
  if (!ok) {
    if (u) {
      const lock = u.failed_logins + 1 >= MAX_FAILS;
      await query(`UPDATE users SET failed_logins = $2, locked_until = CASE WHEN $3 THEN now() + make_interval(mins => $4::int) END WHERE id = $1`,
        [u.id, lock ? 0 : u.failed_logins + 1, lock, LOCK_MINUTES]);
    }
    await audit(null, { actor: u?.id, action: 'LOGIN_FAILED', meta: { username: b.username }, ip: req.ip });
    throw new HttpError(401, 'Credenciais inválidas');
  }
  if (u.status === 'SUSPENDED') throw new HttpError(403, 'Conta suspensa');
  const token = randomToken(), csrf = randomToken(16);
  await query('UPDATE users SET failed_logins = 0, locked_until = NULL WHERE id = $1', [u.id]);
  const { rows: [session] } = await query(
    `INSERT INTO user_sessions(user_id, token_hash, csrf_token, ip, user_agent, expires_at)
     VALUES($1,$2,$3,$4,$5, now() + make_interval(hours => $6::int)) RETURNING id`,
    [u.id, sha256(token), csrf, req.ip, (req.get('user-agent') ?? '').slice(0, 200), config.sessionTtlHours]);
  const { rowCount: hasRegisteredDevices } = await query(
    `SELECT 1 FROM push_devices device
       JOIN user_sessions active_session ON active_session.id = device.session_id
      WHERE device.user_id = $1 AND device.revoked_at IS NULL
        AND active_session.revoked_at IS NULL AND active_session.expires_at > now()
      LIMIT 1`,
    [u.id],
  );
  await audit(null, { actor: u.id, action: 'LOGIN_OK', ip: req.ip });
  if (hasRegisteredDevices) {
    queuePushToUser(u.id, {
      eventId: session.id,
      kind: 'system',
      targetType: 'account',
      excludeSessionId: session.id,
    });
  }
  res.cookie(config.cookieName, token, { httpOnly: true, secure: config.cookieSecure, sameSite: 'strict', path: '/', maxAge: config.sessionTtlHours * 3600_000 });
  res.json({ csrf, user: { username: u.username, status: u.status, mfa_enabled: u.mfa_enabled } });
});

r.post('/lock', requireAuth, async (req, res) => {
  await query('UPDATE user_sessions SET reauth_required_at = now(), reauth_locked_until = NULL, reauth_failed_count = 0 WHERE id = $1', [req.session.id]);
  await audit(null, { actor: req.user.id, action: 'SESSION_LOCKED', ip: req.ip });
  res.json({ locked: true });
});

r.post('/activity/background', requireAuth, async (req, res) => {
  await query(
    'UPDATE user_sessions SET backgrounded_at = COALESCE(backgrounded_at, now()) WHERE id = $1',
    [req.session.id],
  );
  res.json({ backgrounded: true });
});

r.post('/activity/resume', async (req, res) => {
  if (!req.user) throw new HttpError(401, 'A sua sessão terminou. Volte a iniciar sessão.');
  if (req.session.reauthRequired) {
    return res.json({ locked: true, mfa_enabled: req.user.mfaEnabled });
  }
  await query('UPDATE user_sessions SET backgrounded_at = NULL WHERE id = $1', [req.session.id]);
  res.json({ locked: false });
});

r.get('/reauth/status', async (req, res) => {
  if (!req.user) throw new HttpError(401, 'A sua sessão terminou. Volte a iniciar sessão.');
  res.json({
    locked: req.session.reauthRequired,
    mfa_enabled: req.user.mfaEnabled,
    failed_count: req.session.reauthFailedCount,
    locked_until: req.session.reauthLockedUntil,
  });
});

r.post('/reauth/verify', async (req, res) => {
  if (!req.user) throw new HttpError(401, 'A sua sessão terminou. Volte a iniciar sessão.');
  const { code } = z.object({ code: z.string().trim().min(1).max(128) }).parse(req.body ?? {});
  const { rows: [session] } = await query(
    'SELECT reauth_required_at, reauth_verified_at, reauth_failed_count, reauth_locked_until FROM user_sessions WHERE id = $1',
    [req.session.id],
  );
  if (!session?.reauth_required_at) return res.json({ verified: true, mfa_enabled: req.user.mfaEnabled });
  if (session.reauth_locked_until && session.reauth_locked_until > new Date()) {
    throw new HttpError(429, 'A confirmação está temporariamente bloqueada. Tente mais tarde.', { code: 'REAUTH_LOCKED' });
  }

  let verified = false;
  if (req.user.mfaEnabled) {
    const { rows: [account] } = await query('SELECT mfa_secret_enc FROM users WHERE id = $1', [req.user.id]);
    if (account?.mfa_secret_enc && /^\d{6}$/.test(code)) {
      verified = authenticator.check(code, decrypt(account.mfa_secret_enc));
    }
  } else {
    const { rows: [account] } = await query('SELECT password_hash FROM users WHERE id = $1', [req.user.id]);
    verified = account ? await argon2.verify(account.password_hash, code).catch(() => false) : false;
  }

  if (!verified) {
    const failedCount = Number(session.reauth_failed_count || 0) + 1;
    const lock = failedCount >= 5;
    await query(
      `UPDATE user_sessions SET reauth_failed_count = $2,
         reauth_locked_until = CASE WHEN $3 THEN now() + interval '15 minutes' ELSE NULL END
       WHERE id = $1`,
      [req.session.id, failedCount, lock],
    );
    await audit(null, { actor: req.user.id, action: 'REAUTH_FAILED', ip: req.ip });
    throw new HttpError(401, lock ? 'Demasiadas tentativas. Aguarde 15 minutos.' : 'Código de segurança incorreto.', { code: lock ? 'REAUTH_LOCKED' : 'REAUTH_FAILED' });
  }

  await query('UPDATE user_sessions SET reauth_verified_at = now(), reauth_failed_count = 0, reauth_locked_until = NULL WHERE id = $1', [req.session.id]);
  await audit(null, { actor: req.user.id, action: 'REAUTH_OK', ip: req.ip });
  res.json({ verified: true, mfa_enabled: req.user.mfaEnabled, csrf: req.session.csrf });
});

r.post('/logout', requireAuth, async (req, res) => {
  await query('UPDATE user_sessions SET revoked_at = now() WHERE id = $1', [req.session.id]);
  await query(
    'UPDATE push_devices SET revoked_at = COALESCE(revoked_at, now()), updated_at = now() WHERE session_id = $1',
    [req.session.id],
  );
  await audit(null, { actor: req.user.id, action: 'LOGOUT', ip: req.ip });
  events.emit('session.revoked', req.session.id);
  res.clearCookie(config.cookieName, { path: '/' }).json({ ok: true });
});

r.get('/me', requireAuth, async (req, res) => {
  const { rows: [p] } = await query(
    `SELECT p.display_name, p.avatar_emoji, p.email_enc, p.email_verified_at, a.status AS application_status, a.decision_reason
       FROM user_profiles p LEFT JOIN applications a ON a.user_id = p.user_id WHERE p.user_id = $1`, [req.user.id]);
  const user = { ...p, email: decryptProfileData(p.email_enc) };
  delete user.email_enc;
  res.set('Cache-Control', 'no-store');
  res.json({
    csrf: req.session.csrf,
    reauth_required: req.session.reauthRequired,
    user: { id: req.user.id, username: req.user.username, status: req.user.status, roles: req.user.roles, mfa_enabled: req.user.mfaEnabled, ...user },
  });
});

r.post('/mfa/setup', requireAuth, async (req, res) => {
  if (req.user.mfaEnabled) throw new HttpError(409, 'MFA já está ativa');
  const secret = authenticator.generateSecret();
  await query('UPDATE users SET mfa_secret_enc = $2 WHERE id = $1', [req.user.id, encrypt(secret)]);
  res.json({ secret, otpauth: authenticator.keyuri(req.user.username, config.mfaIssuer, secret) });
});

r.post('/mfa/enable', requireAuth, async (req, res) => {
  const { code } = z.object({ code: z.string().regex(/^\d{6}$/) }).parse(req.body ?? {});
  const { rows: [u] } = await query('SELECT mfa_secret_enc, mfa_enabled FROM users WHERE id = $1', [req.user.id]);
  if (u.mfa_enabled || !u.mfa_secret_enc) throw new HttpError(409, 'Inicie a configuração de MFA primeiro');
  if (!authenticator.check(code, decrypt(u.mfa_secret_enc))) throw new HttpError(400, 'Código MFA inválido');
  await query('UPDATE users SET mfa_enabled = true WHERE id = $1', [req.user.id]);
  await audit(null, { actor: req.user.id, action: 'MFA_ENABLED', ip: req.ip });
  res.json({ mfa_enabled: true });
});

export default r;
