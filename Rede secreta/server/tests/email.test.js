import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import smtpServerPackage from 'smtp-server';

const mailbox = [];
const decodeQuotedPrintable = (message) => message
  .replace(/=(?:\r\n|\n)/g, '')
  .replace(/=([a-f\d]{2})/gi, (_match, byte) => String.fromCharCode(Number.parseInt(byte, 16)));
const extractToken = (message, name) => decodeQuotedPrintable(message)
  .match(new RegExp(`${name}=([A-Za-z0-9_-]+)`))?.[1];
const smtp = new smtpServerPackage.SMTPServer({
  authOptional: true,
  disabledCommands: ['STARTTLS'],
  onData(stream, _session, callback) {
    const chunks = [];
    stream.on('data', (chunk) => chunks.push(chunk));
    stream.on('end', () => {
      mailbox.push(Buffer.concat(chunks).toString('utf8'));
      callback();
    });
  },
});

await new Promise((resolve, reject) => {
  smtp.listen(0, '127.0.0.1', (error) => error ? reject(error) : resolve());
});
process.env.SMTP_HOST = '127.0.0.1';
process.env.SMTP_PORT = String(smtp.server.address().port);
process.env.SMTP_SECURE = '0';
process.env.SMTP_USER = '';
process.env.SMTP_PASS = '';
process.env.EMAIL_FROM = 'Classifield Test <no-reply@example.test>';

const { approvedMember, client: createClient, setup, teardown } = await import('./helpers.js');
let member;

before(async () => {
  await setup();
  member = await approvedMember('email_member');
});

after(async () => {
  await teardown();
  await new Promise((resolve) => smtp.close(resolve));
});

test('SMTP entrega confirmação e recuperação com tokens de uso único', async () => {
  const email = 'email_member@example.test';
  const saved = await member.call('PUT', '/api/profile/email', { email });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.verification_sent, true);
  assert.equal(mailbox.length, 1);
  const verificationToken = extractToken(mailbox[0], 'verify_email');
  assert.ok(verificationToken);

  assert.equal((await member.call('POST', '/api/auth/email/verify', { token: verificationToken })).status, 200);
  assert.equal((await member.call('POST', '/api/auth/password/forgot', { email })).status, 200);
  assert.equal(mailbox.length, 2);
  const resetToken = extractToken(mailbox[1], 'reset_password');
  assert.ok(resetToken);

  assert.equal((await member.call('POST', '/api/auth/password/reset', {
    token: resetToken,
    password: 'Nova-Senha-Email-456',
  })).status, 200);
  assert.equal((await member.call('POST', '/api/auth/password/reset', {
    token: resetToken,
    password: 'Outra-Senha-Email-789',
  })).status, 400);
  assert.equal((await createClient().call('POST', '/api/auth/login', {
    username: 'email_member',
    password: 'Nova-Senha-Email-456',
  })).status, 200);
});
