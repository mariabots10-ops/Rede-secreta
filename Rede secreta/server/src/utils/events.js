import { EventEmitter } from 'node:events';
// 'user.revoked' (id do utilizador) e 'session.revoked' (id da sessão) fecham WebSockets.
export const events = new EventEmitter();
