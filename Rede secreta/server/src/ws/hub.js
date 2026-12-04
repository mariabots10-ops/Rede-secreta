import { WebSocketServer } from 'ws';
import { parseCookie } from 'cookie';
import config from '../config.js';
import { query } from '../db.js';
import { sessionFromToken } from '../middleware/auth.js';
import { events } from '../utils/events.js';

const clients = new Set();

export function broadcast(type, data) {
  const msg = JSON.stringify({ type, data });
  for (const c of clients) if (c.roles.includes('MEMBER') && c.ws.readyState === 1) c.ws.send(msg);
}
export function sendToUser(userId, type, data) {
  const msg = JSON.stringify({ type, data });
  let n = 0;
  for (const c of clients) if (c.userId === userId && c.ws.readyState === 1) { c.ws.send(msg); n++; }
  return n;
}
const closeWhere = (pred) => { for (const c of clients) if (pred(c)) c.ws.close(4401, 'sessão terminada'); };
events.on('user.revoked', (id) => closeWhere((c) => c.userId === id));
events.on('session.revoked', (id) => closeWhere((c) => c.sessionId === id));

// O WebSocket só empurra eventos. O envio de mensagens passa pela API REST (mesmas validações, idempotente).
export function attachWs(server) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 });
  server.on('upgrade', async (req, socket, head) => {
    const reject = (code, msg) => { socket.write(`HTTP/1.1 ${code} ${msg}\r\nConnection: close\r\n\r\n`); socket.destroy(); };
    try {
      if (new URL(req.url, 'http://x').pathname !== '/api/ws') return reject(404, 'Not Found');
      if (req.headers.origin !== config.appOrigin) return reject(403, 'Forbidden');
      const sid = parseCookie(req.headers.cookie ?? '')[config.cookieName];
      const s = sid && await sessionFromToken(sid);
      if (!s) return reject(401, 'Unauthorized');
      if (s.user.status !== 'ACTIVE') return reject(403, 'Forbidden');
      wss.handleUpgrade(req, socket, head, (ws) => {
        const c = { ws, sid, userId: s.user.id, sessionId: s.session.id, roles: s.user.roles, alive: true };
        clients.add(c);
        ws.on('pong', async () => {
          c.alive = true;
          await query('UPDATE user_sessions SET last_seen_at = now() WHERE id = $1 AND revoked_at IS NULL', [c.sessionId]).catch(() => {});
        });
        ws.on('close', () => clients.delete(c));
        ws.on('error', () => {});
        ws.send(JSON.stringify({ type: 'ready', data: {} }));
      });
    } catch { reject(500, 'Internal Server Error'); }
  });

  const beat = setInterval(() => {
    for (const c of clients) { if (!c.alive) { c.ws.terminate(); continue; } c.alive = false; c.ws.ping(); }
  }, 30_000);
  // Reavalia sessões: conta suspensa, sessão revogada ou expirada fecham a ligação.
  const recheck = setInterval(async () => {
    for (const c of [...clients]) {
      const s = await sessionFromToken(c.sid).catch(() => undefined);
      if (s === null || (s && s.user.status !== 'ACTIVE')) c.ws.close(4401, 'sessão terminada');
      else if (s) c.roles = s.user.roles;
    }
  }, 60_000);
  beat.unref(); recheck.unref();
  server.on('close', () => { clearInterval(beat); clearInterval(recheck); for (const c of clients) c.ws.terminate(); });
}
