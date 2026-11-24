/**
 * Dashboard login and admin tokens for back-office routes.
 *
 * The dashboard's own login is browser-only (its passwords ship in the page's JavaScript),
 * so the backend cannot trust it. Instead the backend checks the password itself and issues
 * a short-lived signed token; admin routes require that token as "Authorization: Bearer ...".
 *
 * Env:
 *   DASHBOARD_USERS     JSON: {"<username>": {"password": "<new password>", "role": "admin"|"cro"|"marketing"}}
 *                       Use NEW passwords: the old dashboard passwords are public in its JavaScript.
 *   ADMIN_TOKEN_SECRET  long random string (32+ characters) used to sign tokens.
 *
 * Fails closed: if either is missing, logins and admin requests are refused.
 */

const crypto = require('crypto');

const TOKEN_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours
const MAX_FAILED_LOGINS = 10;
const FAILED_LOGIN_WINDOW_MS = 15 * 60 * 1000;

const failedLogins = new Map(); // ip -> { count, resetAt }

const b64url = (buf) => Buffer.from(buf).toString('base64url');
const sha256 = (value) => crypto.createHash('sha256').update(String(value)).digest();
// Compare digests so the comparison is constant-time and length-independent.
const safeEqual = (a, b) => crypto.timingSafeEqual(sha256(a), sha256(b));

function tokenSecret() {
  const secret = process.env.ADMIN_TOKEN_SECRET || '';
  return secret.length >= 32 ? secret : '';
}

function loadUsers() {
  try {
    const parsed = JSON.parse(process.env.DASHBOARD_USERS || '{}');
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function isConfigured() {
  return Boolean(tokenSecret()) && Object.keys(loadUsers()).length > 0;
}

function sign(payloadB64) {
  return b64url(crypto.createHmac('sha256', tokenSecret()).update(payloadB64).digest());
}

function issueToken(username, role) {
  const exp = Date.now() + TOKEN_TTL_MS;
  const payloadB64 = b64url(JSON.stringify({ u: username, r: role, exp }));
  return { token: `${payloadB64}.${sign(payloadB64)}`, expiresAt: new Date(exp).toISOString() };
}

/** Returns { u, r, exp } for a valid, unexpired token, else null. */
function verifyToken(token) {
  if (!tokenSecret() || typeof token !== 'string') return null;
  const [payloadB64, sig] = token.split('.');
  if (!payloadB64 || !sig || !safeEqual(sig, sign(payloadB64))) return null;
  try {
    const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    if (!payload || typeof payload.exp !== 'number' || payload.exp < Date.now()) return null;
    // The user must still exist with the same role (removing a user revokes their tokens).
    const user = loadUsers()[payload.u];
    if (!user || user.role !== payload.r) return null;
    return payload;
  } catch {
    return null;
  }
}

function tooManyFailures(ip) {
  const entry = failedLogins.get(ip);
  if (!entry) return false;
  if (entry.resetAt < Date.now()) {
    failedLogins.delete(ip);
    return false;
  }
  return entry.count >= MAX_FAILED_LOGINS;
}

function recordFailure(ip) {
  const now = Date.now();
  const entry = failedLogins.get(ip);
  if (!entry || entry.resetAt < now) failedLogins.set(ip, { count: 1, resetAt: now + FAILED_LOGIN_WINDOW_MS });
  else entry.count += 1;
}

/**
 * Check a dashboard login. Returns { ok: true, token, expiresAt, role, username }
 * or { ok: false, status, error }.
 */
function login(username, password, ip = 'unknown') {
  if (!isConfigured()) return { ok: false, status: 503, error: 'Dashboard login is not configured' };
  if (tooManyFailures(ip)) return { ok: false, status: 429, error: 'Too many failed attempts. Try again in 15 minutes.' };

  const name = String(username || '').trim();
  const user = loadUsers()[name];
  // Always run a comparison so response time does not reveal whether the username exists.
  const matches = safeEqual(String(password || ''), String(user?.password || crypto.randomUUID()));
  if (!user || !user.password || !user.role || !matches) {
    recordFailure(ip);
    return { ok: false, status: 401, error: 'Invalid credentials' };
  }
  failedLogins.delete(ip);
  const { token, expiresAt } = issueToken(name, user.role);
  return { ok: true, token, expiresAt, role: user.role, username: name };
}

/** Fastify hook factory: require a valid token whose role is in `roles`. */
function requireDashboardRole(roles) {
  return async function requireRole(request, reply) {
    if (!isConfigured()) {
      request.log.error('DASHBOARD_USERS / ADMIN_TOKEN_SECRET not set; refusing admin request');
      return reply.code(503).send({ error: 'Admin API is not configured' });
    }
    const header = request.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    if (!token) return reply.code(401).send({ error: 'Sign in required' });
    const payload = verifyToken(token);
    if (!payload) return reply.code(401).send({ error: 'Session expired. Sign in again.' });
    if (!roles.includes(payload.r)) return reply.code(403).send({ error: 'Your role cannot access this' });
    request.adminUser = { username: payload.u, role: payload.r };
  };
}

module.exports = { login, verifyToken, requireDashboardRole, isConfigured };
