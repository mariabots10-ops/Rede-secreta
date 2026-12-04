import { query } from '../db.js';
import { sendToUser } from '../ws/hub.js';

// Ativa a E2EE de forma automática nas conversas em que os dois participantes já têm pelo menos um
// dispositivo registado e pronto. Não exige passos manuais: a aprovação é implícita para ambos.
export async function enableReadyChats({ userId = null, chatId = null } = {}) {
  const { rows } = await query(
    `WITH ready AS (
       UPDATE private_chats c SET e2ee_enabled_at = now()
        WHERE c.e2ee_enabled_at IS NULL
          AND ($1::uuid IS NULL OR c.id IN (SELECT chat_id FROM private_chat_members WHERE user_id = $1))
          AND ($2::uuid IS NULL OR c.id = $2)
          AND (SELECT count(*) FROM private_chat_members m WHERE m.chat_id = c.id) = 2
          AND NOT EXISTS (
            SELECT 1 FROM private_chat_members m
             WHERE m.chat_id = c.id AND NOT EXISTS (
               SELECT 1 FROM e2ee_devices d
                WHERE d.user_id = m.user_id AND d.revoked_at IS NULL AND d.signing_public_jwk IS NOT NULL))
        RETURNING c.id
     )
     UPDATE private_chat_members m SET e2ee_approved_at = COALESCE(m.e2ee_approved_at, now())
      WHERE m.chat_id IN (SELECT id FROM ready)
      RETURNING m.chat_id, m.user_id`,
    [userId, chatId],
  );
  for (const row of rows) sendToUser(row.user_id, 'private.e2ee.enabled', { chat_id: row.chat_id });
  return [...new Set(rows.map((row) => row.chat_id))];
}
