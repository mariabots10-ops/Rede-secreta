import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import express from 'express';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import rateLimit from 'express-rate-limit';
import { ZodError } from 'zod';
import config from './config.js';
import { HttpError } from './utils/errors.js';
import { logger } from './utils/logger.js';
import { originCheck, csrfCheck } from './middleware/security.js';
import { loadSession, requireCommunityMember } from './middleware/auth.js';
import { query } from './db.js';
import authRoutes from './modules/auth/routes.js';
import inviteRoutes from './modules/invites/routes.js';
import appAdminRoutes from './modules/applications/admin.js';
import adminDashboardRoutes from './modules/applications/dashboard.js';
import appMeRoutes from './modules/applications/me.js';
import communityRoutes from './modules/community/routes.js';
import chatRoutes from './modules/chats/routes.js';
import { members, profile } from './modules/members/routes.js';
import { blocks, reports } from './modules/safety/routes.js';
import groupsRoutes from './modules/groups/routes.js';
import notificationsRoutes from './modules/notifications/routes.js';
import pushyRoutes from './modules/pushy/routes.js';
import adminUserRoutes from './modules/admin/users.js';
import accountRoutes from './modules/accounts/routes.js';
import contactsRoutes from './modules/contacts/routes.js';
import e2eeRoutes from './modules/e2ee/routes.js';

const webDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../web');

const app = express();
app.disable('x-powered-by');
if (config.trustProxy) app.set('trust proxy', 1);
app.use((req, _res, next) => {
  req.id = req.get('x-request-id') || randomUUID();
  next();
});
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      imgSrc: ["'self'", 'data:', 'blob:'],
      mediaSrc: ["'self'", 'blob:'],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      connectSrc: ["'self'", ...config.allowedOrigins],
      objectSrc: ["'none'"],
      ...(config.isProd ? { upgradeInsecureRequests: [] } : {}),
    },
  },
}));
// Permite o microfone só a esta origem (necessário para gravar mensagens de áudio).
app.use((_req, res, next) => {
  res.set('Permissions-Policy', 'microphone=(self)');
  next();
});
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true, limit: '100kb' }));
app.use(cookieParser());
app.use(originCheck);
app.use(loadSession);
app.use(csrfCheck);

const authLimiter = rateLimit({ windowMs: 15 * 60_000, limit: config.authRateMax, standardHeaders: true, legacyHeaders: false, message: { error: 'Demasiadas tentativas. Tente mais tarde.' } });
app.use(['/api/auth/login', '/api/auth/register', '/api/auth/contact/register', '/api/auth/email/resend', '/api/auth/password/forgot', '/api/auth/password/reset'], authLimiter);
const emailRequestLimiter = rateLimit({
  windowMs: 60 * 60_000,
  limit: 3,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Demasiados pedidos de email. Aguarde antes de tentar novamente.' },
});
const pushyLimiter = rateLimit({
  windowMs: 15 * 60_000,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Demasiadas tentativas de registo de notificações. Tente mais tarde.' },
});
app.use(['/api/auth/email/resend', '/api/auth/password/forgot', '/api/profile/email'], emailRequestLimiter);

app.get('/api/health', async (_req, res) => {
  try {
    await query('SELECT 1');
    res.set('Cache-Control', 'no-store');
    res.json({ ok: true, status: 'ok', env: config.nodeEnv, uptime: process.uptime(), timestamp: new Date().toISOString() });
  } catch (error) {
    logger.error({ msg: 'healthcheck failed', error: error.message });
    res.status(503).json({ ok: false, status: 'db_unavailable', env: config.nodeEnv });
  }
});
app.use('/api/auth', authRoutes);
app.use('/api/admin', adminDashboardRoutes);
app.use('/api/admin/invites', inviteRoutes);
app.use('/api/admin/applications', appAdminRoutes);
app.use('/api/admin/users', adminUserRoutes);
app.use('/api/account', accountRoutes);
app.use('/api/contacts', contactsRoutes);
app.use('/api/e2ee', e2eeRoutes);
app.use('/api/applications', appMeRoutes);
app.use('/api/community', communityRoutes);
app.use('/api/chats', chatRoutes);
app.use('/api/members', members);
app.use('/api/profile', profile);
app.use('/api/blocks', blocks);
app.use('/api/reports', reports);
app.use('/api/groups', groupsRoutes);
app.use('/api/notifications', notificationsRoutes);
app.use('/api/pushy', pushyLimiter, pushyRoutes);
// Rota-teste do portão de acesso; será substituída pela comunidade na Fase 5.
app.get('/api/private/ping', requireCommunityMember, (_req, res) => res.json({ ok: true }));

app.use(express.static(webDir, { index: false }));
app.get(/^(?!\/api\/).*$/, (_req, res) => res.sendFile(path.join(webDir, 'index.html')));

app.use((_req, _res, next) => next(new HttpError(404, 'Não encontrado')));
app.use((err, req, res, _next) => {
  if (err instanceof ZodError) return res.status(400).json({ error: 'Verifique os dados introduzidos.', details: err.issues.map((i) => ({ campo: i.path.join('.'), mensagem: i.message })) });
  if (err instanceof HttpError) return res.status(err.status).json({ error: err.message, ...err.extra });
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Verifique os dados enviados.' });
  if (err.type === 'entity.too.large') return res.status(413).json({ error: 'O conteúdo enviado é demasiado grande.' });
  logger.error({ msg: err.message, path: req.path, requestId: req.id, stack: err.stack });
  res.status(500).json({ error: 'Não foi possível concluir a operação.' });
});

export default app;
