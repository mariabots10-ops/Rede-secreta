import config from '../config.js';
import { query } from '../db.js';
import { audit } from '../utils/audit.js';
import { sha256 } from '../utils/crypto.js';
import { HttpError } from '../utils/errors.js';

const STAFF = ['SUPER_ADMIN', 'ADMIN', 'MODERATOR'];
export const isStaff = (user) => user.roles.some((r) => STAFF.includes(r));

// Usado pelo HTTP e pelo WebSocket: o mesmo cookie, as mesmas regras.
export async function sessionFromToken(sid) {
  const { rows: [row] } = await query(
    `WITH expired_background AS (
       UPDATE user_sessions
          SET reauth_required_at = COALESCE(reauth_required_at, backgrounded_at + interval '1 minute'),
              backgrounded_at = NULL
        WHERE token_hash = $1 AND revoked_at IS NULL AND expires_at > now()
          AND backgrounded_at <= now() - interval '1 minute'
        RETURNING id
     )
     SELECT s.id AS sid, s.csrf_token, s.last_seen_at, s.reauth_required_at, s.reauth_verified_at,
            s.reauth_failed_count, s.reauth_locked_until,
            EXISTS(SELECT 1 FROM expired_background e WHERE e.id = s.id) AS background_expired,
            u.id, u.username, u.status, u.mfa_enabled,
            COALESCE(array_agg(r.name) FILTER (WHERE r.name IS NOT NULL), '{}') AS roles
       FROM user_sessions s
       JOIN users u ON u.id = s.user_id AND u.deleted_at IS NULL AND u.status <> 'SUSPENDED'
       LEFT JOIN user_roles ur ON ur.user_id = u.id
       LEFT JOIN roles r ON r.id = ur.role_id
      WHERE s.token_hash = $1 AND s.revoked_at IS NULL AND s.expires_at > now()
        AND s.last_seen_at > now() - make_interval(mins => $2::int)
      GROUP BY s.id, u.id`, [sha256(sid), config.sessionIdleMinutes]);
  if (!row) return null;
  return {
    session: {
      id: row.sid,
      csrf: row.csrf_token,
      lastSeen: new Date(row.last_seen_at).getTime(),
      reauthRequired: Boolean(row.background_expired || (row.reauth_required_at && (!row.reauth_verified_at || row.reauth_verified_at < row.reauth_required_at))),
      reauthFailedCount: Number(row.reauth_failed_count || 0),
      reauthLockedUntil: row.reauth_locked_until,
      backgroundExpired: row.background_expired,
    },
    user: { id: row.id, username: row.username, status: row.status, mfaEnabled: row.mfa_enabled, roles: row.roles },
  };
}

export async function loadSession(req, _res, next) {
  const sid = req.cookies?.[config.cookieName];
  if (!sid) return next();
  const s = await sessionFromToken(sid);
  if (!s) return next();
  req.session = s.session;
  req.user = s.user;
  if (s.session.backgroundExpired) {
    await audit(null, { actor: s.user.id, action: 'SESSION_LOCKED_INACTIVE', ip: req.ip });
  }
  if (Date.now() - s.session.lastSeen > 60_000) await query('UPDATE user_sessions SET last_seen_at = now() WHERE id = $1', [s.session.id]);
  next();
}

export function requireAuth(req, _res, next) {
  if (!req.user) return next(new HttpError(401, 'A sua sessão terminou. Volte a confirmar a sua identidade.'));
  if (req.session.reauthRequired && req.path !== '/me') return next(new HttpError(423, 'Confirme novamente a sua identidade.', { code: 'REAUTH_REQUIRED' }));
  next();
}

// Só contas aprovadas e ativas acedem à comunidade.
export function requireApproved(req, _res, next) {
  if (!req.user) return next(new HttpError(401, 'A sua sessão terminou. Volte a confirmar a sua identidade.'));
  if (req.session.reauthRequired) return next(new HttpError(423, 'Confirme novamente a sua identidade.', { code: 'REAUTH_REQUIRED' }));
  if (req.user.status !== 'ACTIVE') return next(new HttpError(403, 'Conta ainda não aprovada'));
  next();
}

export function requireCommunityMember(req, _res, next) {
  if (!req.user) return next(new HttpError(401, 'A sua sessão terminou. Volte a confirmar a sua identidade.'));
  if (req.session.reauthRequired) return next(new HttpError(423, 'Confirme novamente a sua identidade.', { code: 'REAUTH_REQUIRED' }));
  if (req.user.status !== 'ACTIVE') return next(new HttpError(403, 'Conta ainda não aprovada'));
  if (!req.user.roles.includes('MEMBER')) return next(new HttpError(403, 'Acesso reservado a membros oficiais'));
  next();
}

export async function userHasPermission(user, code) {
  const { rowCount } = await query(
    `SELECT 1 FROM user_roles ur JOIN role_permissions rp ON rp.role_id = ur.role_id
       JOIN permissions p ON p.id = rp.permission_id WHERE ur.user_id = $1 AND p.code = $2`, [user.id, code]);
  return rowCount > 0;
}

// Permissão verificada no servidor; funções de staff exigem MFA ativa.
export const requirePermission = (code) => async (req, _res, next) => {
  if (!req.user) return next(new HttpError(401, 'A sua sessão terminou. Volte a confirmar a sua identidade.'));
  if (req.session.reauthRequired) return next(new HttpError(423, 'Confirme novamente a sua identidade.', { code: 'REAUTH_REQUIRED' }));
  if (req.user.status !== 'ACTIVE') return next(new HttpError(403, 'Conta ainda não aprovada'));
  if (isStaff(req.user) && !req.user.mfaEnabled) return next(new HttpError(403, 'Confirme a sua identidade antes de usar ferramentas administrativas.', { code: 'MFA_REQUIRED' }));
  if (!(await userHasPermission(req.user, code))) return next(new HttpError(403, 'Sem permissão'));
  next();
};
