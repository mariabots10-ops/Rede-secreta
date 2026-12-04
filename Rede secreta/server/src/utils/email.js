import config from '../config.js';
import { tx } from '../db.js';
import { randomToken, sha256 } from './crypto.js';
import { profileLookupHash } from './profile-data.js';
import nodemailer from 'nodemailer';

const EMAIL_TIMEOUT_MS = 10_000;
const smtpConfigured = Boolean(config.smtpHost && config.emailFrom);
export const emailConfigured = config.turboSmtpConfigured || smtpConfigured;

const transporter = smtpConfigured ? nodemailer.createTransport({
  host: config.smtpHost,
  port: config.smtpPort,
  secure: config.smtpSecure,
  ...(config.smtpUser ? { auth: { user: config.smtpUser, pass: config.smtpPass } } : {}),
  connectionTimeout: EMAIL_TIMEOUT_MS,
  greetingTimeout: EMAIL_TIMEOUT_MS,
  socketTimeout: EMAIL_TIMEOUT_MS,
}) : null;

class EmailDeliveryError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'EmailDeliveryError';
    this.code = code;
  }
}

export function emailDeliveryErrorCode(error) {
  return error instanceof EmailDeliveryError ? error.code : 'EMAIL_DELIVERY_FAILED';
}

export function emailDeliveryFailureMessage(error) {
  if (error?.code === 'TURBOSMTP_SENDER_REJECTED') {
    return 'O remetente de email não está autorizado no Turbo SMTP. Contacte a administração.';
  }
  if (error?.code === 'TURBOSMTP_AUTH_REJECTED') {
    return 'O serviço de email está com uma configuração inválida. Contacte a administração.';
  }
  return 'Não foi possível enviar o email agora. Tente novamente mais tarde.';
}

async function sendWithTurboSmtp({ to, subject, html, text }) {
  let response;
  try {
    response = await fetch(config.turboSmtpApiUrl, {
      method: 'POST',
      redirect: 'error',
      cache: 'no-store',
      headers: {
        consumerKey: config.turboSmtpConsumerKey,
        consumerSecret: config.turboSmtpConsumerSecret,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({
        from: config.turboSmtpFromEmail,
        to,
        subject,
        content: text,
        html_content: html,
      }),
      signal: AbortSignal.timeout(EMAIL_TIMEOUT_MS),
    });
  } catch (error) {
    const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError';
    throw new EmailDeliveryError(
      timedOut ? 'TURBOSMTP_TIMEOUT' : 'TURBOSMTP_CONNECTION_FAILED',
      timedOut ? 'O Turbo SMTP demorou demasiado a responder.' : 'Não foi possível contactar o Turbo SMTP.',
    );
  }

  let result;
  try {
    result = await response.json();
  } catch {
    result = null;
  }

  if (response.status === 401) {
    throw new EmailDeliveryError('TURBOSMTP_AUTH_REJECTED', 'O Turbo SMTP rejeitou as credenciais.');
  }
  if (response.status === 400) {
    const details = Array.isArray(result?.errors) ? result.errors.join(' ').toLowerCase() : '';
    if (/\b(sender|from)\b/.test(details)) {
      throw new EmailDeliveryError('TURBOSMTP_SENDER_REJECTED', 'O remetente foi rejeitado pelo Turbo SMTP.');
    }
    throw new EmailDeliveryError('TURBOSMTP_REQUEST_REJECTED', 'O Turbo SMTP rejeitou os dados do email.');
  }
  if (!response.ok) {
    throw new EmailDeliveryError('TURBOSMTP_SERVICE_ERROR', 'O Turbo SMTP não aceitou o envio.');
  }
  if (result?.message !== 'OK') {
    throw new EmailDeliveryError('TURBOSMTP_INVALID_RESPONSE', 'O Turbo SMTP devolveu uma resposta inválida.');
  }
  return result;
}

export async function sendEmail({ to, subject, html, text }) {
  if (config.turboSmtpConfigured) return sendWithTurboSmtp({ to, subject, html, text });
  if (!transporter) throw new EmailDeliveryError('EMAIL_NOT_CONFIGURED', 'O envio de email não está configurado.');
  try {
    return await transporter.sendMail({ from: config.emailFrom, to, subject, html, text });
  } catch {
    throw new EmailDeliveryError('SMTP_DELIVERY_FAILED', 'O servidor SMTP não aceitou o envio.');
  }
}

export async function createEmailVerification(userId, email) {
  const token = randomToken();
  const emailLookupHash = profileLookupHash('email', email);
  return tx(async (c) => {
    await c.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [userId]);
    const { rowCount } = await c.query(
      `SELECT id FROM email_verification_tokens
        WHERE user_id = $1 AND email_lookup_hash = $2 AND consumed_at IS NULL
          AND expires_at > now() AND created_at > now() - interval '1 minute'
        LIMIT 1`,
      [userId, emailLookupHash],
    );
    if (rowCount) return null;
    await c.query('UPDATE email_verification_tokens SET consumed_at = now() WHERE user_id = $1 AND consumed_at IS NULL', [userId]);
    await c.query(
      `INSERT INTO email_verification_tokens(user_id, email_lookup_hash, token_hash, expires_at)
       VALUES($1, $2, $3, now() + interval '30 minutes')`,
      [userId, emailLookupHash, sha256(token)]);
    return token;
  });
}

export async function createPasswordReset(userId) {
  const token = randomToken();
  return tx(async (c) => {
    await c.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [userId]);
    const { rowCount } = await c.query(
      `SELECT id FROM password_reset_tokens
        WHERE user_id = $1 AND consumed_at IS NULL
          AND expires_at > now() AND created_at > now() - interval '1 minute'
        LIMIT 1`,
      [userId],
    );
    if (rowCount) return null;
    await c.query('UPDATE password_reset_tokens SET consumed_at = now() WHERE user_id = $1 AND consumed_at IS NULL', [userId]);
    await c.query(
      `INSERT INTO password_reset_tokens(user_id, token_hash, expires_at)
       VALUES($1, $2, now() + interval '30 minutes')`,
      [userId, sha256(token)]);
    return token;
  });
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character]);
}

function renderEmail({ preheader, title, intro, button, url, expiry, warning }) {
  const safeUrl = escapeHtml(url);
  return `<!doctype html>
<html lang="pt">
  <head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title)}</title></head>
  <body style="margin:0;padding:0;background:#f1f5f9;font-family:Arial,Helvetica,sans-serif;color:#172033;">
    <div style="display:none;max-height:0;overflow:hidden;opacity:0;">${escapeHtml(preheader)}</div>
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f1f5f9;padding:28px 12px;">
      <tr><td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;background:#ffffff;border:1px solid #e2e8f0;border-radius:14px;overflow:hidden;">
          <tr><td style="padding:24px 28px;background:#102a43;color:#ffffff;font-size:20px;font-weight:700;letter-spacing:.3px;">Rede Secreta</td></tr>
          <tr><td style="padding:32px 28px 12px;">
            <h1 style="margin:0 0 16px;font-size:24px;line-height:1.3;color:#102a43;">${escapeHtml(title)}</h1>
            <p style="margin:0 0 24px;font-size:16px;line-height:1.6;color:#334155;">${escapeHtml(intro)}</p>
            <p style="margin:0 0 24px;">
              <a href="${safeUrl}" style="display:inline-block;padding:13px 22px;border-radius:8px;background:#146c94;color:#ffffff;text-decoration:none;font-weight:700;">${escapeHtml(button)}</a>
            </p>
            <p style="margin:0 0 8px;font-size:14px;line-height:1.6;color:#475569;">${escapeHtml(expiry)}</p>
            <p style="margin:0 0 10px;font-size:14px;line-height:1.6;color:#475569;">Se o botão não funcionar, copie esta ligação para o navegador:</p>
            <p style="margin:0 0 24px;overflow-wrap:anywhere;font-size:13px;line-height:1.6;"><a href="${safeUrl}" style="color:#146c94;">${safeUrl}</a></p>
            <p style="margin:0;font-size:13px;line-height:1.6;color:#64748b;">${escapeHtml(warning)}</p>
          </td></tr>
          <tr><td style="padding:18px 28px;border-top:1px solid #e2e8f0;font-size:12px;line-height:1.5;color:#64748b;">Mensagem automática da Rede Secreta. Nunca partilhe a sua senha nem códigos de segurança.</td></tr>
        </table>
      </td></tr>
    </table>
  </body>
</html>`;
}

export function sendEmailVerification(email, token) {
  const url = `${config.appOrigin}/#verify_email=${encodeURIComponent(token)}`;
  const expiry = 'Esta ligação expira em 30 minutos.';
  const warning = 'Se não criou uma conta na Rede Secreta, pode ignorar esta mensagem.';
  return sendEmail({
    to: email,
    subject: 'Confirme o seu endereço de email — Rede Secreta',
    text: `Confirme o seu endereço de email na Rede Secreta.\n\n${url}\n\n${expiry}\n${warning}`,
    html: renderEmail({
      preheader: 'Confirme o seu email para concluir o registo.',
      title: 'Confirme o seu email',
      intro: 'Recebemos um pedido para associar este endereço à sua conta na Rede Secreta.',
      button: 'Confirmar endereço',
      url,
      expiry,
      warning,
    }),
  });
}

export function sendPasswordReset(email, token) {
  const url = `${config.appOrigin}/#reset_password=${encodeURIComponent(token)}`;
  const expiry = 'Esta ligação expira em 30 minutos e só pode ser utilizada uma vez.';
  const warning = 'Se não pediu para alterar a senha, ignore esta mensagem. A sua senha atual continuará válida.';
  return sendEmail({
    to: email,
    subject: 'Redefinição da senha — Rede Secreta',
    text: `Recebemos um pedido para redefinir a senha da sua conta na Rede Secreta.\n\n${url}\n\n${expiry}\n${warning}`,
    html: renderEmail({
      preheader: 'Use a ligação temporária para escolher uma nova senha.',
      title: 'Redefina a sua senha',
      intro: 'Recebemos um pedido para alterar a senha da sua conta na Rede Secreta.',
      button: 'Criar nova senha',
      url,
      expiry,
      warning,
    }),
  });
}
