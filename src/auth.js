const crypto = require('node:crypto');
const { throwIfSupabaseError } = require('./supabase');

const SESSION_COOKIE = 'pad_session';
const TEAM_SESSION_COOKIE = 'pad_team_session';
const ADMIN_SESSION_COOKIE = 'pad_admin_session';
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
  const header = (req && req.headers && req.headers.cookie) || '';
  const out = {};
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      try { out[key] = decodeURIComponent(val); } catch (_) { out[key] = val; }
    }
  }
  return out;
}

function cookieNameForRole(role) {
  if (role === 'admin') return ADMIN_SESSION_COOKIE;
  if (role === 'team') return TEAM_SESSION_COOKIE;
  return SESSION_COOKIE;
}

function extractSessionToken(req, scope = '') {
  if (scope === 'public') return { token: null, tokenHash: null, cookieName: null };
  const cookies = parseCookies(req);

  let ordered;
  if (scope === 'admin') {
    ordered = [ADMIN_SESSION_COOKIE, SESSION_COOKIE];
  } else if (scope === 'team') {
    ordered = [TEAM_SESSION_COOKIE, SESSION_COOKIE];
  } else {
    const referer = String((req && req.headers && req.headers.referer) || '');
    if (/\/admin(\b|$)/i.test(referer)) {
      ordered = [ADMIN_SESSION_COOKIE, TEAM_SESSION_COOKIE, SESSION_COOKIE];
    } else {
      ordered = [TEAM_SESSION_COOKIE, ADMIN_SESSION_COOKIE, SESSION_COOKIE];
    }
  }

  for (const name of ordered) {
    if (cookies[name]) {
      return { token: cookies[name], tokenHash: hashToken(cookies[name]), cookieName: name };
    }
  }
  return { token: null, tokenHash: null, cookieName: null };
}

function formatSessionCookie(token, req, maxAgeSec, cookieName = SESSION_COOKIE) {
  const isHttps = req && (req.socket?.encrypted || req.headers['x-forwarded-proto'] === 'https');
  const parts = [
    `${cookieName}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAgeSec}`
  ];
  if (isHttps) parts.push('Secure');
  return parts.join('; ');
}

function formatClearAllCookies(req, scope = '') {
  if (scope === 'admin') {
    return [
      formatSessionCookie('', req, 0, ADMIN_SESSION_COOKIE),
      formatSessionCookie('', req, 0, SESSION_COOKIE)
    ];
  }
  if (scope === 'team') {
    return [
      formatSessionCookie('', req, 0, TEAM_SESSION_COOKIE),
      formatSessionCookie('', req, 0, SESSION_COOKIE)
    ];
  }
  return [
    formatSessionCookie('', req, 0, TEAM_SESSION_COOKIE),
    formatSessionCookie('', req, 0, ADMIN_SESSION_COOKIE),
    formatSessionCookie('', req, 0, SESSION_COOKIE)
  ];
}

async function createSession(supabase, { role, teamId = null, adminId = null, profileId = null }) {
  const token = crypto.randomBytes(32).toString('hex');
  const tokenHash = hashToken(token);
  const now = Date.now();
  const expiresAt = now + SESSION_TTL_MS;
  const { error } = await supabase
    .from('auth_sessions')
    .insert({
      token_hash: tokenHash,
      role,
      team_id: teamId,
      admin_id: adminId,
      profile_id: profileId,
      created_at: now,
      expires_at: expiresAt,
      revoked: false
    });
  throwIfSupabaseError(error);
  return { token, expiresAt, cookieName: cookieNameForRole(role) };
}

async function getSession(supabase, req, scope = '') {
  const { tokenHash } = extractSessionToken(req, scope);
  if (!tokenHash) return null;
  const now = Date.now();

  const { data: row, error } = await supabase
    .from('auth_sessions')
    .select('token_hash, role, team_id, admin_id, profile_id, expires_at')
    .eq('token_hash', tokenHash)
    .eq('revoked', false)
    .gt('expires_at', now)
    .maybeSingle();
  throwIfSupabaseError(error);

  if (!row) return null;
  if (scope && scope !== 'public' && row.role !== scope) return null;
  if (row.role === 'team' && !row.team_id) return null;

  // Transparent sliding refresh when < 50% TTL left
  let expiresAt = Number(row.expires_at);
  let refreshed = false;
  if (expiresAt - now < SESSION_TTL_MS / 2) {
    expiresAt = now + SESSION_TTL_MS;
    await supabase
      .from('auth_sessions')
      .update({ expires_at: expiresAt })
      .eq('token_hash', tokenHash);
    refreshed = true;
  }

  let teamName = null;
  let teamShortCode = null;
  let teamColorIndex = null;
  if (row.team_id) {
    const { data: team, error: teamErr } = await supabase
      .from('teams')
      .select('name, short_code, color_index')
      .eq('id', row.team_id)
      .maybeSingle();
    throwIfSupabaseError(teamErr);
    if (team) {
      teamName = team.name;
      teamShortCode = team.short_code;
      teamColorIndex = team.color_index;
    }
  }

  return {
    token_hash: row.token_hash,
    role: row.role,
    team_id: row.team_id,
    admin_id: row.admin_id,
    profile_id: row.profile_id,
    expires_at: expiresAt,
    refreshed,
    team_name: teamName,
    team_short_code: teamShortCode,
    team_color_index: teamColorIndex
  };
}

async function revokeSession(supabase, req, scope = '') {
  const cookies = parseCookies(req);
  const targets = [];
  if (scope === 'admin') {
    if (cookies[ADMIN_SESSION_COOKIE]) targets.push(cookies[ADMIN_SESSION_COOKIE]);
  } else if (scope === 'team') {
    if (cookies[TEAM_SESSION_COOKIE]) targets.push(cookies[TEAM_SESSION_COOKIE]);
  } else {
    for (const key of [TEAM_SESSION_COOKIE, ADMIN_SESSION_COOKIE, SESSION_COOKIE]) {
      if (cookies[key]) targets.push(cookies[key]);
    }
  }
  if (targets.length) {
    const hashes = [...new Set(targets.map(hashToken))];
    const { error } = await supabase
      .from('auth_sessions')
      .update({ revoked: true })
      .in('token_hash', hashes);
    throwIfSupabaseError(error);
  }
  if ((scope === 'admin' || scope === 'team') && cookies[SESSION_COOKIE]) {
    const { error: legErr } = await supabase
      .from('auth_sessions')
      .update({ revoked: true })
      .eq('token_hash', hashToken(cookies[SESSION_COOKIE]))
      .eq('role', scope);
    throwIfSupabaseError(legErr);
  }
}

async function revokeTeamSessions(supabase, teamId) {
  const { error } = await supabase
    .from('auth_sessions')
    .update({ revoked: true })
    .eq('team_id', teamId);
  throwIfSupabaseError(error);
}

function getClientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.trim()) {
    return fwd.split(',')[0].trim();
  }
  return req.socket?.remoteAddress || 'unknown';
}

async function checkRateLimit(supabase, scopeKey, maxFailures = 5, windowMs = 60_000, lockMs = 60_000) {
  const now = Date.now();
  const { data: row, error } = await supabase
    .from('auth_rate_limits')
    .select('failures, window_start, locked_until')
    .eq('scope_key', scopeKey)
    .maybeSingle();
  throwIfSupabaseError(error);

  if (!row) return { allowed: true, retryAfterSec: 0 };
  if (row.locked_until && Number(row.locked_until) > now) {
    return { allowed: false, retryAfterSec: Math.ceil((Number(row.locked_until) - now) / 1000) };
  }
  if (now - Number(row.window_start) > windowMs) {
    const { error: delErr } = await supabase.from('auth_rate_limits').delete().eq('scope_key', scopeKey);
    throwIfSupabaseError(delErr);
    return { allowed: true, retryAfterSec: 0 };
  }
  if (Number(row.failures) >= maxFailures) {
    const lockedUntil = now + lockMs;
    const { error: updErr } = await supabase
      .from('auth_rate_limits')
      .update({ locked_until: lockedUntil })
      .eq('scope_key', scopeKey);
    throwIfSupabaseError(updErr);
    return { allowed: false, retryAfterSec: Math.ceil(lockMs / 1000) };
  }
  return { allowed: true, retryAfterSec: 0 };
}

async function recordAuthFailure(supabase, scopeKey, maxFailures = 5, windowMs = 60_000, lockMs = 60_000) {
  const now = Date.now();
  const { data: row, error } = await supabase
    .from('auth_rate_limits')
    .select('failures, window_start')
    .eq('scope_key', scopeKey)
    .maybeSingle();
  throwIfSupabaseError(error);

  if (!row || (now - Number(row.window_start) > windowMs)) {
    const { error: upErr } = await supabase
      .from('auth_rate_limits')
      .upsert({ scope_key: scopeKey, failures: 1, window_start: now, locked_until: null }, { onConflict: 'scope_key' });
    throwIfSupabaseError(upErr);
    return;
  }

  const next = Number(row.failures) + 1;
  const lockedUntil = next >= maxFailures ? now + lockMs : null;
  const { error: updErr } = await supabase
    .from('auth_rate_limits')
    .update({ failures: next, locked_until: lockedUntil })
    .eq('scope_key', scopeKey);
  throwIfSupabaseError(updErr);
}

async function clearAuthFailures(supabase, scopeKey) {
  const { error } = await supabase.from('auth_rate_limits').delete().eq('scope_key', scopeKey);
  throwIfSupabaseError(error);
}

module.exports = {
  SESSION_COOKIE,
  TEAM_SESSION_COOKIE,
  ADMIN_SESSION_COOKIE,
  SESSION_TTL_MS,
  uid,
  hashPin,
  verifyPin,
  generatePin,
  hashToken,
  cookieNameForRole,
  extractSessionToken,
  formatSessionCookie,
  formatClearAllCookies,
  createSession,
  getSession,
  revokeSession,
  revokeTeamSessions,
  getClientIp,
  checkRateLimit,
  recordAuthFailure,
  clearAuthFailures
};
