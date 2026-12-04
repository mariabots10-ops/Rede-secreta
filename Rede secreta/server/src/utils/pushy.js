import config from '../config.js';
import { query } from '../db.js';
import { events } from './events.js';
import { logger } from './logger.js';

const API_BASE = 'https://api.pushy.me';
const BATCH_SIZE = 1000;
const MESSAGE_TITLE = 'Rede Secreta';
const MESSAGE_BODY = 'Tens uma nova notificação.';
let missingConfigWarningLogged = false;

export class PushyApiError extends Error {
  constructor(status, code) {
    super('Pushy API request failed');
    this.name = 'PushyApiError';
    this.status = status;
    this.code = code;
  }
}

async function requestPushy(url, options = {}) {
  let response;
  try {
    response = await fetch(url, {
      ...options,
      signal: AbortSignal.timeout(8000),
    });
  } catch {
    throw new PushyApiError(0, 'NETWORK_ERROR');
  }

  const body = await response.json().catch(() => null);
  if (!response.ok) {
    const code = typeof body?.code === 'string' && /^[A-Z0-9_]{1,64}$/.test(body.code)
      ? body.code
      : 'UPSTREAM_ERROR';
    throw new PushyApiError(response.status, code);
  }
  return body;
}

export async function verifyPushyDeviceToken(token) {
  if (!config.pushyConfigured) throw new PushyApiError(0, 'NOT_CONFIGURED');
  const url = `${API_BASE}/devices/${encodeURIComponent(token)}?api_key=${encodeURIComponent(config.pushySecretApiKey)}`;
  const body = await requestPushy(url, { method: 'GET' });
  if (body?.device?.platform !== 'android') throw new PushyApiError(400, 'INVALID_PLATFORM');
  return true;
}

export async function sendPushToUser(userId, {
  eventId,
  kind = 'system',
  targetType = 'notifications',
  targetId = '',
  excludeSessionId = null,
  chatId = null,
} = {}) {
  if (!config.pushyConfigured) {
    if (!missingConfigWarningLogged) {
      logger.warn({ msg: 'Pushy notifications disabled: required server configuration is missing' });
      missingConfigWarningLogged = true;
    }
    return false;
  }
  if (!eventId) throw new TypeError('Push event ID is required');

  const { rows: [preferences] } = await query(
    'SELECT muted_kinds FROM notification_preferences WHERE user_id = $1',
    [userId],
  );
  if ((preferences?.muted_kinds ?? []).includes(kind)) return false;

  if (chatId) {
    const { rowCount } = await query(
      'SELECT 1 FROM private_chat_members WHERE chat_id = $1 AND user_id = $2 AND muted = true',
      [chatId, userId],
    );
    if (rowCount) return false;
  }

  const { rows } = await query(
    `SELECT device.device_token
       FROM push_devices device
       JOIN user_sessions session ON session.id = device.session_id
       JOIN users account ON account.id = device.user_id
      WHERE device.user_id = $1 AND device.revoked_at IS NULL
        AND session.revoked_at IS NULL AND session.expires_at > now()
        AND account.status = 'ACTIVE' AND account.deleted_at IS NULL
        AND ($2::uuid IS NULL OR device.session_id <> $2)`,
    [userId, excludeSessionId],
  );
  const tokens = rows.map((row) => row.device_token);
  if (!tokens.length) return false;

  for (let offset = 0; offset < tokens.length; offset += BATCH_SIZE) {
    const url = `${API_BASE}/push?api_key=${encodeURIComponent(config.pushySecretApiKey)}`;
    const body = await requestPushy(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        to: tokens.slice(offset, offset + BATCH_SIZE),
        data: {
          title: MESSAGE_TITLE,
          message: MESSAGE_BODY,
          app_id: config.pushyAppId,
          event_id: String(eventId),
          target_type: targetType,
          target_id: targetId ? String(targetId) : '',
        },
        time_to_live: 86400,
      }),
    });
    if (body?.success !== true) throw new PushyApiError(502, 'INVALID_RESPONSE');
  }
  return true;
}

export function queuePushToUser(userId, options) {
  void sendPushToUser(userId, options).catch((error) => {
    logger.error({
      msg: 'Pushy notification delivery failed',
      status: error instanceof PushyApiError ? error.status : 0,
      code: error instanceof PushyApiError ? error.code : 'INTERNAL_ERROR',
    });
  });
}

events.on('session.revoked', (sessionId) => {
  void query(
    'UPDATE push_devices SET revoked_at = COALESCE(revoked_at, now()), updated_at = now() WHERE session_id = $1',
    [sessionId],
  ).catch(() => {
    logger.error({ msg: 'Pushy device session revocation failed' });
  });
});

events.on('user.revoked', (userId) => {
  void query(
    'UPDATE push_devices SET revoked_at = COALESCE(revoked_at, now()), updated_at = now() WHERE user_id = $1',
    [userId],
  ).catch(() => {
    logger.error({ msg: 'Pushy device user revocation failed' });
  });
});
