import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

process.env.PUSHY_APP_ID = '1234567890abcdef12345678';
process.env.PUSHY_SECRET_API_KEY = 'test-pushy-secret-api-key';

const realFetch = globalThis.fetch;
const pushyRequests = [];
let deviceResponse = { status: 200, body: { device: { platform: 'android' } } };
globalThis.fetch = async (input, options = {}) => {
  const url = new URL(typeof input === 'string' ? input : input.url);
  if (url.hostname !== 'api.pushy.me') return realFetch(input, options);
  const method = options.method || 'GET';
  const request = { method, url, body: options.body ? JSON.parse(options.body) : null };
  pushyRequests.push(request);
  if (url.pathname.startsWith('/devices/')) {
    return Response.json(deviceResponse.body, { status: deviceResponse.status });
  }
  return Response.json({ success: true }, { status: 200 });
};

const { client, setup, teardown, approvedMember, PASS, query } = await import('./helpers.js');
const { sendPushToUser } = await import('../src/utils/pushy.js');

before(setup);

after(async () => {
  await teardown();
  globalThis.fetch = realFetch;
});

function token(char) {
  return char.repeat(24);
}

async function registerDevice(account, deviceToken, deviceName) {
  return account.call('POST', '/api/pushy/devices', {
    token: deviceToken,
    device_name: deviceName,
  });
}

async function userId(username) {
  return (await query('SELECT id FROM users WHERE username = $1', [username])).rows[0].id;
}

test('Pushy expõe apenas o App ID e exige sessão autenticada para associar dispositivos', async () => {
  const config = await client().call('GET', '/api/pushy/config');
  assert.equal(config.status, 200);
  assert.deepEqual(config.body, { app_id: process.env.PUSHY_APP_ID });
  assert.ok(!JSON.stringify(config.body).includes(process.env.PUSHY_SECRET_API_KEY));

  const anonymous = await client().call('POST', '/api/pushy/devices', {
    token: token('a'),
    device_name: 'Dispositivo de teste',
  });
  assert.equal(anonymous.status, 401);
});

test('o backend valida tokens Pushy, suporta vários dispositivos e não os devolve ao frontend', async () => {
  const firstSession = await approvedMember('pushy_multi_device');
  const memberId = await userId('pushy_multi_device');
  const secondSession = client();
  assert.equal((await secondSession.call('POST', '/api/auth/login', {
    username: 'pushy_multi_device',
    password: PASS,
  })).status, 200);

  const firstToken = token('b');
  const secondToken = token('c');
  const first = await registerDevice(firstSession, firstToken, 'Android principal');
  assert.equal(first.status, 200);
  const second = await registerDevice(secondSession, secondToken, 'Android secundário');
  assert.equal(second.status, 200);
  assert.ok(!JSON.stringify(first.body).includes(firstToken));
  assert.ok(!JSON.stringify(second.body).includes(secondToken));

  const validationRequests = pushyRequests.filter((request) => request.url.pathname.startsWith('/devices/'));
  assert.equal(validationRequests.at(-1).url.searchParams.get('api_key'), process.env.PUSHY_SECRET_API_KEY);
  assert.equal(validationRequests.at(-1).method, 'GET');

  const listed = await firstSession.call('GET', '/api/pushy/devices');
  assert.equal(listed.status, 200);
  assert.equal(listed.body.devices.length, 2);
  assert.ok(listed.body.devices.every((device) => !('device_token' in device)));

  const firstDeviceId = listed.body.devices.find((device) => device.device_name === 'Android principal').id;
  assert.equal((await firstSession.call('DELETE', `/api/pushy/devices/${firstDeviceId}`)).status, 200);
  assert.equal((await sendPushToUser(memberId, {
    eventId: 'message-event-1',
    kind: 'private_message',
    targetType: 'chat',
    targetId: '123e4567-e89b-12d3-a456-426614174000',
  })), true);
  const sent = pushyRequests.filter((request) => request.url.pathname === '/push').at(-1);
  assert.equal(sent.url.searchParams.get('api_key'), process.env.PUSHY_SECRET_API_KEY);
  assert.deepEqual(sent.body.to, [secondToken]);
  assert.deepEqual(sent.body.data, {
    title: 'Rede Secreta',
    message: 'Tens uma nova notificação.',
    app_id: process.env.PUSHY_APP_ID,
    event_id: 'message-event-1',
    target_type: 'chat',
    target_id: '123e4567-e89b-12d3-a456-426614174000',
  });
  assert.equal(sent.body.time_to_live, 86400);
  assert.ok(!JSON.stringify(sent.body).includes('conteúdo privado'));

  assert.equal((await firstSession.call('POST', '/api/auth/logout', {})).status, 200);
  const activeDevices = await query(
    'SELECT count(*)::int AS count FROM push_devices WHERE user_id = $1 AND revoked_at IS NULL',
    [memberId],
  );
  assert.equal(activeDevices.rows[0].count, 1);
});

test('tokens inválidos ou de outra plataforma são recusados sem guardar o valor', async () => {
  const account = await approvedMember('pushy_invalid_device');
  deviceResponse = { status: 400, body: { code: 'APP_MISMATCH', error: 'not exposed' } };
  const mismatch = await registerDevice(account, token('d'), 'Android');
  assert.equal(mismatch.status, 422);
  assert.ok(!JSON.stringify(mismatch.body).includes('APP_MISMATCH'));

  deviceResponse = { status: 200, body: { device: { platform: 'ios' } } };
  const wrongPlatform = await registerDevice(account, token('e'), 'iPhone');
  assert.equal(wrongPlatform.status, 422);
  const count = await query(
    'SELECT count(*)::int AS count FROM push_devices WHERE user_id = $1',
    [account.id],
  );
  assert.equal(count.rows[0].count, 0);

  deviceResponse = { status: 200, body: { device: { platform: 'android' } } };
});

test('preferências de notificações e logout impedem novos envios', async () => {
  const account = await approvedMember('pushy_muted_device');
  const memberId = await userId('pushy_muted_device');
  const deviceToken = token('f');
  assert.equal((await registerDevice(account, deviceToken, 'Android')).status, 200);
  await query(
    `INSERT INTO notification_preferences(user_id, muted_kinds)
     VALUES($1, ARRAY['private_message']::text[])
     ON CONFLICT (user_id) DO UPDATE SET muted_kinds = EXCLUDED.muted_kinds`,
    [memberId],
  );
  const beforeMuted = pushyRequests.filter((request) => request.url.pathname === '/push').length;
  assert.equal(await sendPushToUser(memberId, {
    eventId: 'muted-message-event',
    kind: 'private_message',
    targetType: 'chat',
  }), false);
  assert.equal(pushyRequests.filter((request) => request.url.pathname === '/push').length, beforeMuted);

  await account.call('POST', '/api/auth/logout', {});
  assert.equal(await sendPushToUser(memberId, {
    eventId: 'after-logout-event',
    kind: 'system',
  }), false);
  assert.equal(pushyRequests.filter((request) => request.url.pathname === '/push').length, beforeMuted);
});
