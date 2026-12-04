export function log(level, data) {
  const payload = { level, ts: new Date().toISOString(), ...data };
  const line = JSON.stringify(payload);
  if (level === 'error') console.error(line);
  else console.log(line);
}

export const logger = {
  info: (data) => log('info', data),
  warn: (data) => log('warn', data),
  error: (data) => log('error', data),
};
