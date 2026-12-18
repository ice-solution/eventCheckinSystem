const jwt = require('jsonwebtoken');
const Auth = require('../model/Auth');

const ADMIN_TOKEN_COOKIE = 'admin_token';
const JWT_EXPIRES_IN = '7d';
const JWT_MAX_AGE_MS = 60 * 60 * 24 * 7 * 1000;

function getJwtSecret() {
  return process.env.JWT_SECRET || 'events';
}

function authenticateJwt(req, res, next) {
  const authHeader = req.headers.authorization || '';
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  if (!match) {
    return res.status(401).json({ message: 'Unauthorized: missing Bearer token' });
  }

  const token = match[1];
  try {
    const payload = jwt.verify(token, getJwtSecret());
    req.jwt = payload;
    return next();
  } catch (err) {
    return res.status(401).json({ message: 'Unauthorized: invalid token' });
  }
}

function signAdminToken(user) {
  const payload = {
    authId: String(user._id),
    username: user.username,
    role: user.role || 'user',
  };
  return jwt.sign(payload, getJwtSecret(), { expiresIn: JWT_EXPIRES_IN });
}

function buildSessionUser(auth) {
  const u = auth.toObject ? auth.toObject() : auth;
  return {
    _id: u._id,
    username: u.username,
    role: u.role || 'user',
    allowedEvents: (u.allowedEvents || []).map((id) => id && id.toString()),
    eventPermissions: (u.eventPermissions || []).map((p) => ({
      eventId: p.eventId && p.eventId.toString(),
      functions: p.functions || [],
    })),
  };
}

function readCookie(req, name) {
  const raw = req.headers && req.headers.cookie;
  if (!raw) return null;
  const parts = String(raw).split(';');
  for (const part of parts) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const key = part.slice(0, idx).trim();
    if (key !== name) continue;
    return decodeURIComponent(part.slice(idx + 1).trim());
  }
  return null;
}

function extractBearerToken(req) {
  const authHeader = (req.headers && req.headers.authorization) || '';
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  return match ? match[1] : null;
}

function getAdminTokenFromRequest(req) {
  return readCookie(req, ADMIN_TOKEN_COOKIE) || extractBearerToken(req);
}

function cookieSecureFlag() {
  const domain = String(process.env.DOMAIN || '').toLowerCase();
  return domain.startsWith('https://');
}

function setAdminTokenCookie(res, token) {
  res.cookie(ADMIN_TOKEN_COOKIE, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: cookieSecureFlag(),
    maxAge: JWT_MAX_AGE_MS,
    path: '/',
  });
}

function clearAdminTokenCookie(res) {
  res.clearCookie(ADMIN_TOKEN_COOKIE, {
    httpOnly: true,
    sameSite: 'lax',
    secure: cookieSecureFlag(),
    path: '/',
  });
}

/**
 * 安全嘅登入後返回路徑：只接受站內相對路徑。
 */
function safeReturnTo(candidate, fallback = '/events/list') {
  if (candidate == null) return fallback;
  let value = String(candidate).trim();
  if (!value) return fallback;

  // 容許完整 URL（例如 Referer）→ 只取 pathname+search
  try {
    if (/^https?:\/\//i.test(value)) {
      const u = new URL(value);
      value = u.pathname + (u.search || '');
    }
  } catch (_) {
    return fallback;
  }

  if (!value.startsWith('/') || value.startsWith('//')) return fallback;
  if (value === '/login' || value.startsWith('/login?')) return fallback;
  if (value.startsWith('/logout')) return fallback;
  return value;
}

function loginRedirectUrl(returnTo) {
  const next = safeReturnTo(returnTo, '');
  if (!next) return '/login';
  return `/login?next=${encodeURIComponent(next)}`;
}

/**
 * Session 冇 user 但有有效 JWT cookie → 從 DB 還原 req.session.user（server restart 唔會踢）
 */
async function hydrateAdminSessionFromJwt(req, res, next) {
  try {
    if (req.session && req.session.user) {
      return next();
    }

    const token = getAdminTokenFromRequest(req);
    if (!token) return next();

    let payload;
    try {
      payload = jwt.verify(token, getJwtSecret());
    } catch (_) {
      clearAdminTokenCookie(res);
      return next();
    }

    const authId = payload.authId || payload._id;
    if (!authId) {
      clearAdminTokenCookie(res);
      return next();
    }

    const auth = await Auth.findById(authId);
    if (!auth) {
      clearAdminTokenCookie(res);
      return next();
    }

    req.session.user = buildSessionUser(auth);
    req.jwt = {
      authId: String(auth._id),
      username: auth.username,
      role: auth.role || 'user',
    };
    return next();
  } catch (err) {
    console.error('hydrateAdminSessionFromJwt error:', err);
    return next();
  }
}

module.exports = {
  authenticateJwt,
  getJwtSecret,
  signAdminToken,
  buildSessionUser,
  setAdminTokenCookie,
  clearAdminTokenCookie,
  getAdminTokenFromRequest,
  safeReturnTo,
  loginRedirectUrl,
  hydrateAdminSessionFromJwt,
  ADMIN_TOKEN_COOKIE,
  JWT_EXPIRES_IN,
  JWT_MAX_AGE_MS,
};
