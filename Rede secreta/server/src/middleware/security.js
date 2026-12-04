import config from '../config.js';
import { HttpError } from '../utils/errors.js';
import { safeEqual } from '../utils/crypto.js';

const UNSAFE = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

// Pedidos que alteram estado têm de vir de uma origem permitida.
export function originCheck(req, _res, next) {
  if (!UNSAFE.has(req.method)) return next();
  const origin = req.get('origin');
  if (!origin || !config.allowedOrigins.includes(origin)) return next(new HttpError(403, 'Origem não permitida'));
  next();
}

// Com sessão ativa, exige também o token CSRF (cabeçalho x-csrf-token).
export function csrfCheck(req, _res, next) {
  if (req.path === '/api/auth/email/verify' || req.path === '/api/auth/password/reset') return next();
  if (!UNSAFE.has(req.method) || !req.session) return next();
  if (!safeEqual(req.get('x-csrf-token') ?? '', req.session.csrf)) return next(new HttpError(403, 'Token CSRF inválido'));
  next();
}
