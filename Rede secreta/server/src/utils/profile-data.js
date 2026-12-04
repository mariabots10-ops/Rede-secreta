import crypto from 'node:crypto';
import config from '../config.js';

const normalize = (kind, value) => kind === 'email'
  ? String(value).trim().toLowerCase()
  : String(value).replace(/[\s()-]/g, '');

export function encryptProfileData(value) {
  if (value == null || value === '') return null;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', config.profileDataEncKey, iv);
  const ciphertext = Buffer.concat([cipher.update(String(value), 'utf8'), cipher.final()]);
  return ['v1', iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), ciphertext.toString('base64url')].join('.');
}

export function decryptProfileData(payload) {
  if (payload == null || payload === '') return null;
  const [version, ivText, tagText, ciphertextText, ...extra] = String(payload).split('.');
  if (version !== 'v1' || !ivText || !tagText || ciphertextText === undefined || extra.length) {
    throw new Error('Dado de perfil cifrado inválido');
  }
  const iv = Buffer.from(ivText, 'base64url');
  const tag = Buffer.from(tagText, 'base64url');
  const ciphertext = Buffer.from(ciphertextText, 'base64url');
  if (iv.length !== 12 || tag.length !== 16) throw new Error('Dado de perfil cifrado inválido');
  const decipher = crypto.createDecipheriv('aes-256-gcm', config.profileDataEncKey, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

export function profileLookupHash(kind, value) {
  if (value == null || value === '') return null;
  return crypto.createHmac('sha256', config.profileLookupHmacKey)
    .update(`${kind}:${normalize(kind, value)}`, 'utf8')
    .digest('hex');
}