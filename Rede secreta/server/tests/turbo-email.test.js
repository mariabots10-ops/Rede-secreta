import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const requests = [];
const stripAnsi = (value) => value.replace(/\x1b\[[0-9;]*m/g, '');
let apiMode = 'success';
const apiServer = createServer((req, res) => {
  const chunks = [];
  req.on('data', (chunk) => chunks.push(chunk));
  req.on('end', () => {
    requests.push({
      method: req.method,
      url: req.url,
      headers: req.headers,
      body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
    });
    if (apiMode === 'disconnect') {
      req.socket.destroy();
      return;
    }
    const responses = {
      success: [200, { message: 'OK', mid: 12345 }],
      sender: [400, { message: 'error', errors: ['missing or not valid sender email (from)'] }],
      credentials: [401, { message: 'error', errors: ['invalid consumer credentials'] }],
      failure: [500, { message: 'error', errors: ['temporary service error'] }],
    };
    const [status, payload] = responses[apiMode] || responses.failure;
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(payload));
  });
});

await new Promise((resolve, reject) => {
  apiServer.listen(0, '127.0.0.1', (error) => error ? reject(error) : resolve());
});

process.env.TURBOSMTP_CONSUMER_KEY = 'test-consumer-key';
process.env.TURBOSMTP_CONSUMER_SECRET = 'test-consumer-secret';
process.env.TURBOSMTP_FROM_EMAIL = 'no-reply@rede-secreta.example';
process.env.TURBOSMTP_API_URL = `http://127.0.0.1:${apiServer.address().port}/api/v2/mail/send`;
process.env.SMTP_HOST = '';
process.env.SMTP_USER = '';
process.env.SMTP_PASS = '';
process.env.EMAIL_FROM = '';

const { PASS, ctx, client, setup, teardown, query } = await import('./helpers.js');
const {
  createEmailVerification,
  createPasswordReset,
  emailDeliveryFailureMessage,
  sendEmail,
} = await import('../src/utils/email.js');
const post = (path, body) => client().call('POST', path, body);

const registrationData = (inviteCode, username, email) => ({
  invite_code: inviteCode,
  username,
  password: PASS,
  display_name: `Nome ${username}`,
  email,
  full_name: `Nome completo ${username}`,
  phone: '+244923000032',
  branch: 'Ramo',
  military_region: 'Região',
  grade_category: 'Categoria',
  rank: 'Posto',
  eligibility_confirmed: true,
});

function extractToken(content, name) {
  return content.match(new RegExp(`${name}=([A-Za-z0-9_-]+)`))?.[1];
}

function freshToken() {
  return randomBytes(32).toString('base64url');
}

function hashToken(token) {
  return createHash('sha256').update(token).digest('hex');
}

before(setup);

after(async () => {
  await teardown();
  await new Promise((resolve) => apiServer.close(resolve));
});

test('Turbo SMTP envia confirmação e recuperação com tokens temporários e sem duplicados', async () => {
  const invitation = (await ctx.admin.call('POST', '/api/admin/invites', { kind: 'CODE' })).body;
  const registrationClient = client();
  const email = 'turbo.member@example.test';
  const invalidRegistration = await registrationClient.call(
    'POST',
    '/api/auth/register',
    registrationData(invitation.code, 'turbo_member', 'not-an-email'),
  );
  assert.equal(invalidRegistration.status, 400);
  const registration = await registrationClient.call(
    'POST',
    '/api/auth/register',
    registrationData(invitation.code, 'turbo_member', email),
  );
  assert.equal(registration.status, 201);
  assert.equal(registration.body.verification_sent, true);
  assert.equal(requests.length, 1);

  const firstMail = requests[0];
  assert.equal(firstMail.method, 'POST');
  assert.equal(firstMail.url, '/api/v2/mail/send');
  assert.equal(firstMail.headers.consumerkey, 'test-consumer-key');
  assert.equal(firstMail.headers.consumersecret, 'test-consumer-secret');
  assert.equal(firstMail.headers['content-type'], 'application/json');
  assert.equal(firstMail.body.from, 'no-reply@rede-secreta.example');
  assert.equal(firstMail.body.to, email);
  assert.match(firstMail.body.subject, /Confirme/);
  assert.match(firstMail.body.content, /http:\/\/localhost:3000\/#verify_email=/);
  assert.match(firstMail.body.html_content, /Rede Secreta/);
  assert.match(firstMail.body.html_content, /Confirmar endereço/);
  assert.ok(!JSON.stringify(firstMail.body).includes('test-consumer-secret'));
  const verificationToken = extractToken(firstMail.body.content, 'verify_email');
  assert.ok(verificationToken);

  assert.equal((await registrationClient.call('POST', '/api/auth/email/verify', {
    token: verificationToken,
  })).status, 200);
  assert.equal((await registrationClient.call('POST', '/api/auth/email/verify', {
    token: verificationToken,
  })).status, 400);

  const knownResponse = await post('/api/auth/password/forgot', { email });
  assert.equal(knownResponse.status, 200);
  assert.equal(requests.length, 2);
  const resetToken = extractToken(requests[1].body.content, 'reset_password');
  assert.ok(resetToken);
  assert.match(requests[1].body.html_content, /Criar nova senha/);

  const repeatedResponse = await post('/api/auth/password/forgot', { email });
  assert.equal(repeatedResponse.body.message, knownResponse.body.message);
  assert.equal(requests.length, 2);

  const unknownResponse = await post('/api/auth/password/forgot', { email: 'unknown@example.test' });
  assert.deepEqual(unknownResponse.body, knownResponse.body);
  assert.equal(requests.length, 2);
  assert.equal((await post('/api/auth/password/forgot', { email })).status, 429);

  const invalidToken = freshToken();
  assert.equal((await post('/api/auth/password/reset', {
    token: invalidToken,
    password: 'Senha-Nova-Invalida-123',
  })).status, 400);

  const userId = (await query('SELECT id FROM users WHERE username = $1', ['turbo_member'])).rows[0].id;
  const expiredToken = freshToken();
  await query(
    `INSERT INTO password_reset_tokens(user_id, token_hash, expires_at)
     VALUES($1, $2, now() - interval '1 minute')`,
    [userId, hashToken(expiredToken)],
  );
  assert.equal((await post('/api/auth/password/reset', {
    token: expiredToken,
    password: 'Senha-Nova-Expirada-123',
  })).status, 400);

  assert.equal((await post('/api/auth/password/reset', {
    token: resetToken,
    password: 'Senha-Nova-Valida-123',
  })).status, 200);
  assert.equal((await post('/api/auth/password/reset', {
    token: resetToken,
    password: 'Senha-Nova-Reutilizada-123',
  })).status, 400);
  const concurrentTokens = await Promise.all([
    createPasswordReset(userId),
    createPasswordReset(userId),
  ]);
  assert.equal(concurrentTokens.filter(Boolean).length, 1);

  const expiredVerification = await createEmailVerification(userId, email);
  assert.ok(expiredVerification);
  await query(
    `UPDATE email_verification_tokens SET expires_at = now() - interval '1 minute'
      WHERE token_hash = $1`,
    [hashToken(expiredVerification)],
  );
  assert.equal((await post('/api/auth/email/verify', {
    token: expiredVerification,
  })).status, 400);
});

test('Turbo SMTP distingue remetente não autorizado e credenciais inválidas sem expor respostas', async () => {
  const initialRequestCount = requests.length;
  apiMode = 'sender';
  await assert.rejects(sendEmail({
    to: 'recipient@example.test',
    subject: 'Teste',
    text: 'Texto',
    html: '<p>Texto</p>',
  }), (error) => {
    assert.equal(error.code, 'TURBOSMTP_SENDER_REJECTED');
    assert.match(emailDeliveryFailureMessage(error), /remetente.*não está autorizado/i);
    assert.ok(!error.message.includes('test-consumer-secret'));
    return true;
  });
  assert.equal(requests.length, initialRequestCount + 1);

  apiMode = 'credentials';
  await assert.rejects(sendEmail({
    to: 'recipient@example.test',
    subject: 'Teste',
    text: 'Texto',
    html: '<p>Texto</p>',
  }), (error) => {
    assert.equal(error.code, 'TURBOSMTP_AUTH_REJECTED');
    assert.ok(!error.message.includes('test-consumer-secret'));
    return true;
  });

  apiMode = 'failure';
  const beforeFailure = requests.length;
  await assert.rejects(sendEmail({
    to: 'recipient@example.test',
    subject: 'Teste',
    text: 'Texto',
    html: '<p>Texto</p>',
  }), (error) => error.code === 'TURBOSMTP_SERVICE_ERROR');
  assert.equal(requests.length, beforeFailure + 1);
});

test('Turbo SMTP trata timeout e falha de ligação sem devolver detalhes sensíveis', async () => {
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (_url, options) => {
      assert.ok(options.signal instanceof AbortSignal);
      const error = new Error('test-consumer-secret');
      error.name = 'TimeoutError';
      throw error;
    };
    await assert.rejects(sendEmail({
      to: 'recipient@example.test',
      subject: 'Teste',
      text: 'Texto',
      html: '<p>Texto</p>',
    }), (error) => error.code === 'TURBOSMTP_TIMEOUT' && !error.message.includes('test-consumer-secret'));
  } finally {
    globalThis.fetch = originalFetch;
  }

  apiMode = 'disconnect';
  await assert.rejects(sendEmail({
    to: 'recipient@example.test',
    subject: 'Teste',
    text: 'Texto',
    html: '<p>Texto</p>',
  }), (error) => error.code === 'TURBOSMTP_CONNECTION_FAILED'
    && !error.message.includes('test-consumer-secret'));
  apiMode = 'success';
});

test('configuração ausente fica desativada e configuração parcial falha sem revelar segredos', () => {
  const serverRoot = fileURLToPath(new URL('../', import.meta.url));
  const baseEnv = {
    ...process.env,
    NODE_ENV: 'test',
    APP_ORIGIN: 'https://rede-secreta.onrender.com',
    DATABASE_URL: 'postgres://test:test@127.0.0.1/bastiao_test',
    MFA_ENC_KEY: 'ab'.repeat(32),
    PROFILE_DATA_ENC_KEY: 'cd'.repeat(32),
    PROFILE_LOOKUP_HMAC_KEY: 'ef'.repeat(32),
    SMTP_HOST: '',
    SMTP_USER: '',
    SMTP_PASS: '',
    EMAIL_FROM: '',
    TURBOSMTP_CONSUMER_KEY: '',
    TURBOSMTP_CONSUMER_SECRET: '',
    TURBOSMTP_FROM_EMAIL: '',
  };
  const missing = spawnSync(process.execPath, [
    '--input-type=module',
    '-e',
    "const { emailConfigured } = await import('./src/utils/email.js'); console.log(emailConfigured)",
  ], { cwd: serverRoot, env: baseEnv, encoding: 'utf8' });
  assert.equal(missing.status, 0, missing.stderr);
  assert.equal(stripAnsi(missing.stdout).trim(), 'false');

  const partial = spawnSync(process.execPath, [
    '--input-type=module',
    '-e',
    "await import('./src/config.js')",
  ], {
    cwd: serverRoot,
    env: { ...baseEnv, TURBOSMTP_CONSUMER_KEY: 'not-a-real-secret' },
    encoding: 'utf8',
  });
  assert.notEqual(partial.status, 0);
  assert.match(partial.stderr, /TURBOSMTP_CONSUMER_KEY.*em conjunto/);
  assert.ok(!partial.stderr.includes('not-a-real-secret'));
});
