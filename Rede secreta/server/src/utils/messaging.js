import { z } from 'zod';
import { query } from '../db.js';
import { HttpError } from './errors.js';

export const RATE_PER_MIN = 20, EDIT_WINDOW_MIN = 15, REPEAT_SECONDS = 30;

// sem caracteres de controlo (exceto \n e \t); nunca interpretamos o texto como HTML
export const Body = z.string().transform((s) => s.replace(/\r\n?/g, '\n').trim())
  .pipe(z.string().min(1, 'Mensagem vazia').max(4000, 'Máximo de 4000 caracteres'))
  .refine((s) => !/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(s), 'Caracteres inválidos');

// O limite por minuto conta comunidade + privadas, para não se contornar alternando destinos.
export async function checkSendLimits(uid, body, { chatId } = {}) {
  const { rows: [r] } = await query(
    `SELECT (SELECT count(*) FROM messages WHERE author_id = $1 AND created_at > now() - interval '60 seconds')
          + (SELECT count(*) FROM private_messages WHERE author_id = $1 AND created_at > now() - interval '60 seconds') AS n`, [uid]);
  if (Number(r.n) >= RATE_PER_MIN) throw new HttpError(429, 'Está a enviar demasiado depressa. Aguarde um momento.');
  const same = chatId
    ? await query('SELECT 1 FROM private_messages WHERE author_id = $1 AND chat_id = $2 AND body = $3 AND created_at > now() - make_interval(secs => $4::int)', [uid, chatId, body, REPEAT_SECONDS])
    : await query('SELECT 1 FROM messages WHERE author_id = $1 AND body = $2 AND created_at > now() - make_interval(secs => $3::int)', [uid, body, REPEAT_SECONDS]);
  if (same.rowCount) throw new HttpError(429, 'Mensagem repetida. Aguarde antes de a enviar de novo.');
}
