import { query } from '../../db.js';

export async function cleanupExpiredAttachments() {
  const { rowCount } = await query(
    `DELETE FROM private_attachments attachment
      WHERE attachment.expires_at IS NOT NULL AND attachment.expires_at <= now()`,
  );
  return rowCount;
}
