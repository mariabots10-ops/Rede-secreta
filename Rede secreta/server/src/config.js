const env = process.env;
const need = (k) => { if (!env[k]) throw new Error(`Variável em falta: ${k}`); return env[k]; };
const num = (k, d) => (env[k] ? Number(env[k]) : d);
const parseOrigins = () => {
  const raw = env.ALLOWED_ORIGINS || env.APP_ORIGIN;
  return [...new Set(String(raw).split(',').map((value) => value.trim()).filter(Boolean))];
};
const nodeEnv = env.NODE_ENV || 'development';
const hexKey = (name) => {
  const value = need(name);
  if (!/^[a-fA-F0-9]{64}$/.test(value)) throw new Error(`${name} tem de ter 64 caracteres hexadecimais`);
  return Buffer.from(value, 'hex');
};
const mfaKey = hexKey('MFA_ENC_KEY');
const profileDataEncKey = hexKey('PROFILE_DATA_ENC_KEY');
const profileLookupHmacKey = hexKey('PROFILE_LOOKUP_HMAC_KEY');
const appOrigin = need('APP_ORIGIN');
if (nodeEnv === 'production' && !appOrigin.startsWith('https://')) throw new Error('APP_ORIGIN tem de ser https em produção');
const allowedOrigins = parseOrigins();
const cookieSecure = env.SESSION_COOKIE_SECURE ? env.SESSION_COOKIE_SECURE === '1' : nodeEnv === 'production';
const contactInviteTtlHours = num('CONTACT_INVITE_TTL_HOURS', 72);
if (!Number.isInteger(contactInviteTtlHours) || contactInviteTtlHours < 1 || contactInviteTtlHours > 720) {
  throw new Error('CONTACT_INVITE_TTL_HOURS tem de ser um número inteiro entre 1 e 720');
}
const smtpHost = env.SMTP_HOST || '';
const smtpPort = num('SMTP_PORT', 587);
const smtpUser = env.SMTP_USER || '';
const smtpPass = env.SMTP_PASS || '';
const emailFrom = env.EMAIL_FROM || '';
const smtpSecure = env.SMTP_SECURE ? env.SMTP_SECURE === '1' : smtpPort === 465;
if (!Number.isInteger(smtpPort) || smtpPort < 1 || smtpPort > 65535) throw new Error('SMTP_PORT inválida');
if (env.SMTP_SECURE && !['0', '1'].includes(env.SMTP_SECURE)) throw new Error('SMTP_SECURE tem de ser 0 ou 1');
if ((smtpHost || smtpUser || smtpPass || emailFrom) && (!smtpHost || !emailFrom || Boolean(smtpUser) !== Boolean(smtpPass))) {
  throw new Error('Configure SMTP_HOST e EMAIL_FROM e, se necessário, SMTP_USER e SMTP_PASS em conjunto');
}
const pushyAppId = env.PUSHY_APP_ID?.trim() || '';
const pushySecretApiKey = env.PUSHY_SECRET_API_KEY?.trim() || '';
if (Boolean(pushyAppId) !== Boolean(pushySecretApiKey)) {
  throw new Error('Configure PUSHY_APP_ID e PUSHY_SECRET_API_KEY em conjunto');
}
if (pushyAppId && !/^[A-Za-z0-9_-]{16,128}$/.test(pushyAppId)) {
  throw new Error('PUSHY_APP_ID inválido');
}
const turboSmtpConsumerKey = env.TURBOSMTP_CONSUMER_KEY?.trim() || '';
const turboSmtpConsumerSecret = env.TURBOSMTP_CONSUMER_SECRET?.trim() || '';
const turboSmtpFromEmail = env.TURBOSMTP_FROM_EMAIL?.trim() || '';
const turboSmtpConfigured = Boolean(turboSmtpConsumerKey || turboSmtpConsumerSecret || turboSmtpFromEmail);
const turboSmtpApiUrl = env.TURBOSMTP_API_URL?.trim() || 'https://api.turbo-smtp.com/api/v2/mail/send';
if (turboSmtpConfigured && (!turboSmtpConsumerKey || !turboSmtpConsumerSecret || !turboSmtpFromEmail)) {
  throw new Error('Configure TURBOSMTP_CONSUMER_KEY, TURBOSMTP_CONSUMER_SECRET e TURBOSMTP_FROM_EMAIL em conjunto');
}
if (turboSmtpConfigured) {
  let endpoint;
  try {
    endpoint = new URL(turboSmtpApiUrl);
  } catch {
    throw new Error('TURBOSMTP_API_URL inválida');
  }
  const turboHosts = ['api.turbo-smtp.com', 'api.eu.turbo-smtp.com'];
  const localTestEndpoint = nodeEnv === 'test'
    && endpoint.protocol === 'http:'
    && ['localhost', '127.0.0.1'].includes(endpoint.hostname);
  if ((!localTestEndpoint && (endpoint.protocol !== 'https:' || !turboHosts.includes(endpoint.hostname)))
      || endpoint.pathname !== '/api/v2/mail/send'
      || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new Error('TURBOSMTP_API_URL tem de apontar para o endpoint HTTPS oficial do Turbo SMTP');
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(turboSmtpFromEmail) || turboSmtpFromEmail.length > 254) {
    throw new Error('TURBOSMTP_FROM_EMAIL inválido');
  }
}

export default Object.freeze({
  nodeEnv, isProd: nodeEnv === 'production',
  port: num('PORT', 3000), databaseUrl: need('DATABASE_URL'), appOrigin,
  allowedOrigins, cookieName: env.SESSION_COOKIE_NAME || 'sid', cookieSecure,
  trustProxy: env.TRUST_PROXY === '1',
  sessionTtlHours: num('SESSION_TTL_HOURS', 12), sessionIdleMinutes: num('SESSION_IDLE_MINUTES', 60),
  inviteTtlHours: num('INVITE_TTL_HOURS', 48), authRateMax: num('AUTH_RATE_MAX', 10),
  contactInviteTtlHours,
  smsProvider: env.SMS_PROVIDER || 'none', mfaKey, profileDataEncKey, profileLookupHmacKey, mfaIssuer: env.MFA_ISSUER || 'Classifield Network',
  smtpHost, smtpPort, smtpUser, smtpPass, smtpSecure, emailFrom,
  pushyConfigured: Boolean(pushyAppId && pushySecretApiKey), pushyAppId, pushySecretApiKey,
  turboSmtpConfigured, turboSmtpConsumerKey, turboSmtpConsumerSecret, turboSmtpFromEmail, turboSmtpApiUrl,
});
