import crypto from 'node:crypto';
import config from '../config.js';

export const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
export const randomToken = (n = 32) => crypto.randomBytes(n).toString('base64url');
export const safeEqual = (a, b) => {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

// 30 símbolos sem caracteres ambíguos; 16 símbolos ≈ 78 bits de entropia
const ALPHA = 'ABCDEFGHJKMNPQRSTVWXYZ23456789';
export function newInviteCode() {
  let c = '';
  for (let i = 0; i < 16; i++) c += ALPHA[crypto.randomInt(ALPHA.length)];
  return c.match(/.{4}/g).join('-');
}
export const normalizeCode = (s) => String(s).toUpperCase().replace(/[^A-Z0-9]/g, '');

export function encrypt(text) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', config.mfaKey, iv);
  const enc = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), enc].map((b) => b.toString('base64')).join('.');
}
export function decrypt(payload) {
  const [iv, tag, enc] = payload.split('.').map((x) => Buffer.from(x, 'base64'));
  const d = crypto.createDecipheriv('aes-256-gcm', config.mfaKey, iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(enc), d.final()]).toString('utf8');
}
