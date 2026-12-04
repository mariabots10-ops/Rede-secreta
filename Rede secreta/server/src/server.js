import app from './app.js';
import config from './config.js';
import { migrate } from './migrate.js';
import { logger } from './utils/logger.js';
import { attachWs } from './ws/hub.js';
import { cleanupExpiredAttachments } from './modules/chats/attachments-cleanup.js';

await migrate();
const server = app.listen(config.port, () => logger.info({ msg: 'servidor iniciado', port: config.port }));
attachWs(server);
const attachmentCleanup = setInterval(() => {
  cleanupExpiredAttachments().catch((error) => logger.error({ msg: 'limpeza de anexos falhou', error: error.message }));
}, 60_000);
attachmentCleanup.unref();
cleanupExpiredAttachments().catch((error) => logger.error({ msg: 'limpeza inicial de anexos falhou', error: error.message }));

const shutdown = () => {
  logger.info({ msg: 'encerrando servidor' });
  clearInterval(attachmentCleanup);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 5000);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
