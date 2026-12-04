export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export const deviceSigningPayload = ({ userId, deviceId, encryptionPublicJwk, signingPublicJwk }) => ({
  purpose: 'rede-secreta-device-v1',
  user_id: userId,
  device_id: deviceId,
  encryption_public_jwk: encryptionPublicJwk,
  device_signing_public_jwk: signingPublicJwk,
});

export const backupSigningPayload = (userId, backup) => ({
  purpose: 'rede-secreta-backup-v1',
  user_id: userId,
  backup,
});

export const legacyBackupRemovalPayload = (userId) => ({
  purpose: 'rede-secreta-legacy-backup-removal-v1',
  user_id: userId,
});

export const messageContext = ({ chatId, clientId, senderId, senderDeviceId, recipientUserId, recipientDeviceId }) => ({
  version: 1,
  chat_id: chatId,
  client_id: clientId,
  sender_id: senderId,
  sender_device_id: senderDeviceId,
  recipient_user_id: recipientUserId,
  recipient_device_id: recipientDeviceId,
});

export const messageSigningPayload = (context, enc, ct) => ({ ...context, enc, ct });
