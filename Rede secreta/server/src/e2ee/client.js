import { Aes128Gcm, CipherSuite, DhkemP256HkdfSha256, HkdfSha256 } from '@hpke/core';
import {
  backupSigningPayload,
  canonicalJson,
  messageContext,
  messageSigningPayload,
} from './protocol.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const databaseName = 'rede-secreta-e2ee';
const databaseVersion = 1;
const suite = new CipherSuite({
  kem: new DhkemP256HkdfSha256(),
  kdf: new HkdfSha256(),
  aead: new Aes128Gcm(),
});

export function toBase64Url(value) {
  const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function fromBase64Url(value) {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(normalized + '='.repeat((4 - normalized.length % 4) % 4));
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

export async function generateIdentityKeyPair() {
  const keyPair = await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify'],
  );
  return {
    publicJwk: await crypto.subtle.exportKey('jwk', keyPair.publicKey),
    privateKey: keyPair.privateKey,
    privatePkcs8: toBase64Url(await crypto.subtle.exportKey('pkcs8', keyPair.privateKey)),
  };
}

export async function generateDeviceKeyPair() {
  const keyPair = await suite.kem.generateKeyPair();
  return {
    publicJwk: await crypto.subtle.exportKey('jwk', keyPair.publicKey),
    privateKey: keyPair.privateKey,
    privatePkcs8: toBase64Url(await crypto.subtle.exportKey('pkcs8', keyPair.privateKey)),
  };
}

export async function importIdentityPrivateKey(privatePkcs8) {
  return crypto.subtle.importKey(
    'pkcs8',
    fromBase64Url(privatePkcs8),
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign'],
  );
}

// A chave privada fica não-extraível. A biblioteca HPKE precisa da chave pública do destinatário para
// decifrar e, se só receber a privada, tenta exportá-la (falha com "key is not extractable" nos
// navegadores). Por isso devolvemos um par com a chave pública guardada do dispositivo.
export async function importDevicePrivateKey(privatePkcs8, publicJwk) {
  const privateKey = await crypto.subtle.importKey(
    'pkcs8',
    fromBase64Url(privatePkcs8),
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    ['deriveBits'],
  );
  if (!publicJwk) return privateKey;
  const publicKey = await crypto.subtle.importKey(
    'jwk',
    publicJwk,
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    [],
  );
  return { privateKey, publicKey };
}

export async function signValue(privateKey, value) {
  const signature = await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    privateKey,
    encoder.encode(typeof value === 'string' ? value : canonicalJson(value)),
  );
  return toBase64Url(signature);
}

export async function verifyValue(publicJwk, value, signature) {
  const publicKey = await crypto.subtle.importKey(
    'jwk',
    publicJwk,
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['verify'],
  );
  return crypto.subtle.verify(
    { name: 'ECDSA', hash: 'SHA-256' },
    publicKey,
    fromBase64Url(signature),
    encoder.encode(typeof value === 'string' ? value : canonicalJson(value)),
  );
}

export async function fingerprint(publicJwk) {
  const publicBytes = encoder.encode(canonicalJson(publicJwk));
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', publicBytes));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('').match(/.{1,4}/g).join(' ');
}

export async function encryptMessage({ chatId, clientId, senderId, senderDeviceId, senderPrivateKey, plaintext, recipients }) {
  const envelopes = {};
  const encodedPlaintext = encoder.encode(JSON.stringify(plaintext));
  for (const recipient of recipients) {
    const context = messageContext({
      chatId,
      clientId,
      senderId,
      senderDeviceId,
      recipientUserId: recipient.user_id,
      recipientDeviceId: recipient.device_id,
    });
    const recipientPublicKey = await crypto.subtle.importKey(
      'jwk',
      recipient.public_key_jwk,
      { name: 'ECDH', namedCurve: 'P-256' },
      true,
      [],
    );
    const aad = encoder.encode(canonicalJson(context));
    const { ct, enc } = await suite.seal({ recipientPublicKey }, encodedPlaintext, aad);
    const envelope = {
      recipient_user_id: recipient.user_id,
      version: 1,
      enc: toBase64Url(enc),
      ct: toBase64Url(ct),
    };
    envelope.signature = await signValue(senderPrivateKey, messageSigningPayload(context, envelope.enc, envelope.ct));
    envelopes[recipient.device_id] = envelope;
  }
  return { version: 1, sender_device_id: senderDeviceId, envelopes };
}

export async function decryptEnvelope({ chatId, clientId, senderId, senderDeviceId, recipientUserId, recipientDeviceId, senderPublicJwk, recipientPrivateKey, envelope }) {
  const context = messageContext({ chatId, clientId, senderId, senderDeviceId, recipientUserId, recipientDeviceId });
  const signedValue = messageSigningPayload(context, envelope.enc, envelope.ct);
  if (!await verifyValue(senderPublicJwk, signedValue, envelope.signature)) {
    throw new Error('A assinatura da mensagem não é válida.');
  }
  const plaintext = await suite.open(
    { recipientKey: recipientPrivateKey, enc: fromBase64Url(envelope.enc) },
    fromBase64Url(envelope.ct),
    encoder.encode(canonicalJson(context)),
  );
  return JSON.parse(decoder.decode(plaintext));
}

// Chave de recuperação derivada da palavra-passe da conta (PBKDF2, 600 000 iterações). Permite repor as
// chaves em qualquer dispositivo sem pedir nada ao utilizador. A palavra-passe nunca é guardada.
export async function deriveRecoveryKey(password, userId) {
  const material = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', iterations: 600000, salt: encoder.encode(`rede-secreta-e2ee-recovery-v1:${userId}`) },
    material,
    256,
  );
  return toBase64Url(new Uint8Array(bits));
}

export function newRecoveryKey() {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
}

async function recoveryAesKey(recoveryKey, salt, userId) {
  const material = await crypto.subtle.importKey('raw', fromBase64Url(recoveryKey), 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt, info: encoder.encode(`rede-secreta-e2ee-backup-v1:${userId}`) },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

export async function encryptKeyBackup({ userId, recoveryKey, keyBundle }) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await recoveryAesKey(recoveryKey, salt, userId);
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: encoder.encode(`rede-secreta-e2ee-backup-v1:${userId}`) },
    key,
    encoder.encode(JSON.stringify(keyBundle)),
  );
  return { version: 1, salt: toBase64Url(salt), iv: toBase64Url(iv), ciphertext: toBase64Url(ciphertext) };
}

export async function decryptKeyBackup({ userId, recoveryKey, backup, signature, signingPublicJwk }) {
  if (backup.version !== 1 || !await verifyValue(signingPublicJwk, backupSigningPayload(userId, backup), signature)) {
    throw new Error('A cópia de recuperação não é válida.');
  }
  const key = await recoveryAesKey(recoveryKey, fromBase64Url(backup.salt), userId);
  const plaintext = await crypto.subtle.decrypt(
    {
      name: 'AES-GCM',
      iv: fromBase64Url(backup.iv),
      additionalData: encoder.encode(`rede-secreta-e2ee-backup-v1:${userId}`),
    },
    key,
    fromBase64Url(backup.ciphertext),
  );
  return JSON.parse(decoder.decode(plaintext));
}

export async function encryptAttachment({ bytes, uploadId }) {
  const rawKey = crypto.getRandomValues(new Uint8Array(32));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await crypto.subtle.importKey('raw', rawKey, { name: 'AES-GCM' }, false, ['encrypt']);
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: encoder.encode(`rede-secreta-attachment-v1:${uploadId}`) },
    key,
    bytes,
  );
  return { ciphertext, key: toBase64Url(rawKey), iv: toBase64Url(iv) };
}

export async function decryptAttachment({ ciphertext, uploadId, key: rawKey, iv }) {
  const key = await crypto.subtle.importKey('raw', fromBase64Url(rawKey), { name: 'AES-GCM' }, false, ['decrypt']);
  return crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: fromBase64Url(iv), additionalData: encoder.encode(`rede-secreta-attachment-v1:${uploadId}`) },
    key,
    ciphertext,
  );
}

function openKeyDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(databaseName, databaseVersion);
    request.onupgradeneeded = () => request.result.createObjectStore('accounts', { keyPath: 'userId' });
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('Não foi possível abrir o armazenamento de chaves.'));
  });
}

export async function loadLocalKeyBundle(userId) {
  const database = await openKeyDatabase();
  try {
    return await new Promise((resolve, reject) => {
      const request = database.transaction('accounts', 'readonly').objectStore('accounts').get(userId);
      request.onsuccess = () => resolve(request.result ?? null);
      request.onerror = () => reject(request.error ?? new Error('Não foi possível ler as chaves deste dispositivo.'));
    });
  } finally {
    database.close();
  }
}

export async function saveLocalKeyBundle(bundle) {
  const database = await openKeyDatabase();
  try {
    await new Promise((resolve, reject) => {
      const request = database.transaction('accounts', 'readwrite').objectStore('accounts').put(bundle);
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error ?? new Error('Não foi possível guardar as chaves neste dispositivo.'));
    });
  } finally {
    database.close();
  }
}

export async function pinIdentityKey(userId, publicJwk) {
  const database = await openKeyDatabase();
  try {
    return await new Promise((resolve, reject) => {
      const transaction = database.transaction('accounts', 'readwrite');
      const store = transaction.objectStore('accounts');
      const request = store.get(userId);
      request.onsuccess = () => {
        const account = request.result ?? { userId };
        if (account.pinnedIdentityJwk && canonicalJson(account.pinnedIdentityJwk) !== canonicalJson(publicJwk)) {
          reject(new Error('A chave de identidade deste contacto mudou. Verifique a impressão digital antes de continuar.'));
          transaction.abort();
          return;
        }
        account.pinnedIdentityJwk = publicJwk;
        store.put(account);
      };
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error ?? new Error('Não foi possível validar a identidade do contacto.'));
    });
  } finally {
    database.close();
  }
}
