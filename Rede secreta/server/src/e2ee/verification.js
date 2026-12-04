import { createPublicKey, verify } from 'node:crypto';
import { canonicalJson } from './protocol.js';

export function verifySignature(publicKeyJwk, payload, signed) {
  try {
    return verify(
      'sha256',
      Buffer.from(canonicalJson(payload)),
      { key: createPublicKey({ key: publicKeyJwk, format: 'jwk' }), dsaEncoding: 'ieee-p1363' },
      Buffer.from(signed, 'base64url'),
    );
  } catch {
    return false;
  }
}
