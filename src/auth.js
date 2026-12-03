const crypto = require('node:crypto');

const SESSION_COOKIE = 'pad_session';
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

function uid(prefix = '') {
  return prefix + crypto.randomBytes(6).toString('hex');
}

function hashPin(pin) {
  const clean = String(pin || '').trim();
  if (!clean) throw new Error('PIN cannot be empty');
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(clean, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

function verifyPin(pin, stored) {
  if (!pin || !stored || typeof stored !== 'string') return false;
  const parts = stored.split(':');
  if (parts.length !== 2) return false;
  const [salt, hexHash] = parts;
  if (!salt || !hexHash) return false;
  const expected = Buffer.from(hexHash, 'hex');
  const derived = crypto.scryptSync(String(pin).trim(), salt, 64);
  if (expected.length !== derived.length) return false;
  return crypto.timingSafeEqual(expected, derived);
}

function generatePin(digits = 4) {
  const min = Math.pow(10, digits - 1);
  const max = Math.pow(10, digits);
  return String(crypto.randomInt(min, max));
}

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

function parseCookies(req) {
  const header = req.headers.cookie || '';
  const out = {};
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) out[key] = decodeURIComponent(val);
  }
  return out;
}

function formatSessionCookie(token, req, maxAgeSec) {
  const isHttps = req && (req.socket?.encrypted || req.headers['x-forwarded-proto'] === 'https');
  const parts = [
    `${SESSION_COOKIE}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAgeSec}`
  ];
  if (isHttps) parts.push('Secure');
  return parts.join('; ');
}

async function createSession(db, { role, teamId = null, adminId = null }) {
  const token = crypto.randomBytes(32).toString('hex');
  const tokenHash = hashToken(token);
  const now = Date.now();
  const expiresAt = now + SESSION_TTL_MS;
  await db.run(`
    INSERT INTO sessions (token_hash, role, team_id, admin_id, created_at, expires_at, revoked)
    VALUES (?, ?, ?, ?, ?, ?, 0)
  `, [tokenHash, role, teamId, adminId, now, expiresAt]);
  return { token, expiresAt };
}

async function getSession(db, req) {
  const cookies = parseCookies(req);
  const token = cookies[SESSION_COOKIE];
  if (!token) return null;
  const tokenHash = hashToken(token);
  const now = Date.now();
  const row = await db.get(`
    SELECT s.token_hash, s.role, s.team_id, s.admin_id, s.expires_at,
           t.name AS team_name, t.short_code AS team_short_code, t.color_index AS team_color_index
    FROM sessions s
    LEFT JOIN teams t ON t.id = s.team_id
    WHERE s.token_hash = ? AND s.revoked = 0 AND s.expires_at > ?
  `, [tokenHash, now]);
  if (!row) return null;
  if (row.role === 'team' && !row.team_id) return null;
  return row;
}

async function revokeSession(db, req) {
  const cookies = parseCookies(req);
  const token = cookies[SESSION_COOKIE];
  if (!token) return;
  await db.run('UPDATE sessions SET revoked = 1 WHERE token_hash = ?', [hashToken(token)]);
}

async function revokeTeamSessions(db, teamId) {
  await db.run('UPDATE sessions SET revoked = 1 WHERE team_id = ?', [teamId]);
}

function getClientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.trim()) {
    return fwd.split(',')[0].trim();
  }
  return req.socket?.remoteAddress || 'unknown';
}

async function checkRateLimit(db, scopeKey, maxFailures = 5, windowMs = 60_000, lockMs = 60_000) {
  const now = Date.now();
  const row = await db.get('SELECT failures, window_start, locked_until FROM auth_rate_limits WHERE scope_key = ?', [scopeKey]);
  if (!row) return { allowed: true, retryAfterSec: 0 };
  if (row.locked_until && row.locked_until > now) {
    return { allowed: false, retryAfterSec: Math.ceil((row.locked_until - now) / 1000) };
  }
  if (now - row.window_start > windowMs) {
    await db.run('DELETE FROM auth_rate_limits WHERE scope_key = ?', [scopeKey]);
    return { allowed: true, retryAfterSec: 0 };
  }
  if (row.failures >= maxFailures) {
    const lockedUntil = now + lockMs;
    await db.run('UPDATE auth_rate_limits SET locked_until = ? WHERE scope_key = ?', [lockedUntil, scopeKey]);
    return { allowed: false, retryAfterSec: Math.ceil(lockMs / 1000) };
  }
  return { allowed: true, retryAfterSec: 0 };
}

async function recordAuthFailure(db, scopeKey, maxFailures = 5, windowMs = 60_000, lockMs = 60_000) {
  const now = Date.now();
  const row = await db.get('SELECT failures, window_start FROM auth_rate_limits WHERE scope_key = ?', [scopeKey]);
  if (!row || (now - row.window_start > windowMs)) {
    await db.run(`
      INSERT INTO auth_rate_limits (scope_key, failures, window_start, locked_until)
      VALUES (?, 1, ?, NULL)
      ON CONFLICT(scope_key) DO UPDATE SET failures = 1, window_start = excluded.window_start, locked_until = NULL
    `, [scopeKey, now]);
    return;
  }
  const next = row.failures + 1;
  const lockedUntil = next >= maxFailures ? now + lockMs : null;
  await db.run('UPDATE auth_rate_limits SET failures = ?, locked_until = ? WHERE scope_key = ?', [next, lockedUntil, scopeKey]);
}

async function clearAuthFailures(db, scopeKey) {
  await db.run('DELETE FROM auth_rate_limits WHERE scope_key = ?', [scopeKey]);
}

module.exports = {
  SESSION_COOKIE,
  SESSION_TTL_MS,
  uid,
  hashPin,
  verifyPin,
  generatePin,
  formatSessionCookie,
  createSession,
  getSession,
  revokeSession,
  revokeTeamSessions,
  getClientIp,
  checkRateLimit,
  recordAuthFailure,
  clearAuthFailures
};
