const fs = require('node:fs');
const path = require('node:path');
const {
  SESSION_TTL_MS,
  TEAM_SESSION_COOKIE,
  ADMIN_SESSION_COOKIE,
  verifyPin,
  hashPin,
  cookieNameForRole,
  extractSessionToken,
  formatSessionCookie,
  formatClearAllCookies,
  createSession,
  getSession,
  revokeSession,
  getClientIp,
  checkRateLimit,
  recordAuthFailure,
  clearAuthFailures
} = require('./auth');
const {
  AuctionError,
  buildStateFromRpc,
  buildStateFor,
  listPublicTeams,
  placeBid,
  adminLifecycle,
  adminSelectPlayer,
  adminResolveLot,
  adminTimerAction,
  adminUpdateSettings,
  adminManageTeam,
  signupTeam,
  adminManagePlayers,
  adminResetAuction
} = require('./auction');
const {
  getSupabaseConfig,
  getSupabaseClient,
  throwIfSupabaseError
} = require('./supabase');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp'
};

function sendJson(res, status, data, extraHeaders = {}) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = 1024 * 1024) {
  if (req.body && typeof req.body === 'object') {
    return Promise.resolve(req.body);
  }
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new AuctionError(413, 'PAYLOAD_TOO_LARGE', 'Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (_) {
        reject(new AuctionError(400, 'INVALID_JSON', 'Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function checkSameOrigin(req) {
  const origin = req.headers.origin;
  const host = req.headers.host;
  if (!origin || !host) return true;
  try {
    const u = new URL(origin);
    return u.host === host;
  } catch (_) {
    return false;
  }
}

function createAppHandler(options = {}) {
  const {
    getSupabase = async () => getSupabaseClient(),
    publicDir = path.join(__dirname, '..', 'public'),
    isServerless = false
  } = options;
  const sseClients = new Set();

  async function resolveState(supabase, req, scope = '', reqOptions = {}) {
    const extracted = extractSessionToken(req, scope);
    if (typeof supabase.rpc === 'function') {
      try {
        const result = await buildStateFromRpc(supabase, extracted.tokenHash, scope, reqOptions);
        return { ...result, extracted };
      } catch (err) {
        // Fallback if mock Supabase does not implement get_state_snapshot RPC
        if (err && err.code !== 'UNKNOWN_RPC') throw err;
      }
    }
    const session = await getSession(supabase, req, scope);
    const payload = await buildStateFor(supabase, session, reqOptions);
    return {
      payload,
      sessionMeta: session ? { refreshed: session.refreshed, role: session.role } : null,
      extracted
    };
  }

  function refreshHeaderIfNeeded(req, sessionMeta, extracted) {
    if (!sessionMeta || !sessionMeta.refreshed || !extracted || !extracted.token) return {};
    const name = extracted.cookieName || cookieNameForRole(sessionMeta.role);
    return { 'Set-Cookie': formatSessionCookie(extracted.token, req, Math.floor(SESSION_TTL_MS / 1000), name) };
  }

  async function broadcastState(supabase, eventName = 'state') {
    if (isServerless || !sseClients.size) return;
    for (const client of sseClients) {
      if (client.res.writableEnded) {
        sseClients.delete(client);
        continue;
      }
      try {
        const { payload } = await resolveState(supabase, client.req, client.scope);
        client.res.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
      } catch (_) {
        sseClients.delete(client);
      }
    }
  }

  let heartbeat = null;
  if (!isServerless) {
    heartbeat = setInterval(() => {
      for (const client of sseClients) {
        if (client.res.writableEnded) {
          sseClients.delete(client);
          continue;
        }
        try {
          client.res.write(`: ping ${Date.now()}\n\n`);
        } catch (_) {
          sseClients.delete(client);
        }
      }
    }, 20000);
    heartbeat.unref();
  }

  function serveStatic(res, fileRel) {
    const filePath = path.resolve(publicDir, fileRel);
    if (!filePath.startsWith(path.resolve(publicDir))) {
      res.writeHead(403);
      return res.end('Forbidden');
    }
    fs.readFile(filePath, (err, data) => {
      if (err) {
        res.writeHead(404);
        return res.end('Not found');
      }
      const ext = path.extname(filePath);
      const isVendor = fileRel.replace(/\\/g, '/').startsWith('vendor/');
      const cacheControl = ext === '.html'
        ? 'no-cache'
        : (isVendor ? 'public, max-age=31536000, immutable' : 'public, max-age=300, stale-while-revalidate=86400');
      res.writeHead(200, {
        'Content-Type': MIME[ext] || 'application/octet-stream',
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'SAMEORIGIN',
        'Referrer-Policy': 'strict-origin-when-cross-origin',
        'Cache-Control': cacheControl
      });
      res.end(data);
    });
  }

  async function handleBidPlacement(supabase, req, res, teamId, expectedBid, scope) {
    try {
      const result = await placeBid(supabase, teamId, expectedBid);
      await broadcastState(supabase, 'state');
      const { payload } = await resolveState(supabase, req, scope);
      return sendJson(res, 200, { ok: true, bid: result, state: payload });
    } catch (err) {
      if (err instanceof AuctionError && err.status === 409) {
        const { payload } = await resolveState(supabase, req, scope);
        return sendJson(res, 409, {
          error: err.message,
          code: err.code,
          state: payload
        });
      }
      throw err;
    }
  }

  async function handleRequest(req, res) {
    const urlObj = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    let pathname = urlObj.pathname;
    if (urlObj.searchParams.has('__path')) {
      const sub = String(urlObj.searchParams.get('__path') || '').replace(/^\/+/, '');
      pathname = sub ? `/api/${sub}` : '/api';
    }
    const method = req.method || 'GET';
    const scopeParam = String(urlObj.searchParams.get('scope') || '').trim();

    try {
      if (!isServerless) {
        if (method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
          return serveStatic(res, 'index.html');
        }
        if (method === 'GET' && (pathname === '/display' || pathname === '/display.html')) {
          return serveStatic(res, 'display.html');
        }
        if (method === 'GET' && (pathname === '/admin' || pathname === '/admin.html')) {
          return serveStatic(res, 'admin.html');
        }
        if (method === 'GET' && !pathname.startsWith('/api/')) {
          return serveStatic(res, pathname.replace(/^\/+/, ''));
        }
      }

      if (method === 'GET' && pathname === '/api/config') {
        const cfg = getSupabaseConfig();
        return sendJson(res, 200, {
          supabaseUrl: cfg.supabaseUrl,
          supabasePublishableKey: cfg.supabasePublishableKey
        });
      }

      if (method === 'POST' && !checkSameOrigin(req)) {
        return sendJson(res, 403, { error: 'Origin mismatch', code: 'CSRF_BLOCKED' });
      }

      const supabase = await getSupabase();

      if (method === 'GET' && pathname === '/api/health') {
        const { data: activeRow, error: healthErr } = await supabase
          .from('auctions')
          .select('id')
          .eq('is_active', true)
          .limit(1)
          .maybeSingle();
        if (healthErr) {
          return sendJson(res, 503, {
            ok: false,
            mode: isServerless ? 'vercel' : 'node',
            storage: 'supabase',
            ephemeral: false,
            error: healthErr.message,
            serverTime: Date.now()
          });
        }
        return sendJson(res, 200, {
          ok: true,
          mode: isServerless ? 'vercel' : 'node',
          storage: 'supabase',
          ephemeral: false,
          hasActiveAuction: Boolean(activeRow),
          serverTime: Date.now()
        });
      }

      if (method === 'GET' && pathname === '/api/teams') {
        return sendJson(res, 200, { teams: await listPublicTeams(supabase) });
      }

      if (method === 'GET' && pathname === '/api/state') {
        const bidsLimit = parseInt(urlObj.searchParams.get('bidsLimit') || '50', 10);
        const { payload, sessionMeta, extracted } = await resolveState(supabase, req, scopeParam, {
          bidsLimit: Number.isFinite(bidsLimit) ? bidsLimit : 50
        });
        const extra = refreshHeaderIfNeeded(req, sessionMeta, extracted);
        return sendJson(res, 200, payload, extra);
      }

      if (method === 'GET' && pathname === '/api/auth/me') {
        const session = await getSession(supabase, req, scopeParam);
        if (!session) return sendJson(res, 200, { authenticated: false, role: 'public' });
        const cookieName = cookieNameForRole(session.role);
        const extracted = extractSessionToken(req, scopeParam || session.role);
        const extra = session.refreshed && extracted.token
          ? { 'Set-Cookie': formatSessionCookie(extracted.token, req, Math.floor(SESSION_TTL_MS / 1000), cookieName) }
          : {};
        return sendJson(res, 200, {
          authenticated: true,
          role: session.role,
          teamId: session.team_id || null,
          teamName: session.team_name || null,
          teamShortCode: session.team_short_code || null,
          teamColorIndex: session.team_color_index != null ? Number(session.team_color_index) : null
        }, extra);
      }

      if (method === 'POST' && pathname === '/api/auth/team-signup') {
        const body = await readJsonBody(req);
        const ip = getClientIp(req);
        const scope = `signup:${ip}`;
        const rl = await checkRateLimit(supabase, scope, 10, 60_000, 60_000);
        if (!rl.allowed) {
          return sendJson(
            res,
            429,
            { error: `Too many signup attempts. Try again in ${rl.retryAfterSec}s.`, code: 'RATE_LIMITED', retryAfterSec: rl.retryAfterSec },
            { 'Retry-After': String(rl.retryAfterSec) }
          );
        }
        try {
          const created = await signupTeam(supabase, body);
          await clearAuthFailures(supabase, scope);
          await revokeSession(supabase, req, 'team');
          const { token } = await createSession(supabase, {
            role: 'team',
            teamId: created.teamId,
            profileId: `prof_${created.teamId}`
          });
          const cookie = formatSessionCookie(token, req, Math.floor(SESSION_TTL_MS / 1000), TEAM_SESSION_COOKIE);
          await broadcastState(supabase, 'state');
          return sendJson(
            res,
            201,
            { ok: true, role: 'team', teamId: created.teamId, teamName: created.teamName },
            { 'Set-Cookie': cookie }
          );
        } catch (err) {
          if (err instanceof AuctionError && err.status === 400) {
            await recordAuthFailure(supabase, scope, 10, 60_000, 60_000);
          }
          throw err;
        }
      }

      if (method === 'POST' && pathname === '/api/auth/team-login') {
        const body = await readJsonBody(req);
        const teamId = String(body.teamId || '').trim();
        const teamName = String(body.teamName || '').trim();
        const pin = String(body.pin || '').trim();
        if ((!teamId && !teamName) || !pin) {
          return sendJson(res, 400, { error: 'Team and PIN are required', code: 'MISSING_FIELDS' });
        }

        const ip = getClientIp(req);
        const scopeKey = teamId || teamName.toLowerCase();
        const scope = `team:${ip}:${scopeKey}`;
        const rl = await checkRateLimit(supabase, scope);
        if (!rl.allowed) {
          return sendJson(
            res,
            429,
            { error: `Too many wrong PIN attempts. Try again in ${rl.retryAfterSec}s.`, code: 'RATE_LIMITED', retryAfterSec: rl.retryAfterSec },
            { 'Retry-After': String(rl.retryAfterSec) }
          );
        }

        let query = supabase
          .from('teams')
          .select('id, name, profile_id, auctions!inner(is_active), team_credentials!inner(pin_hash)')
          .eq('auctions.is_active', true);
        if (teamId) {
          query = query.eq('id', teamId);
        }
        const { data: teamRows, error: teamErr } = await query;
        throwIfSupabaseError(teamErr, AuctionError);

        const row = teamId
          ? (teamRows && teamRows[0]) || null
          : (teamRows || []).find((r) => String(r.name || '').toLowerCase() === teamName.toLowerCase()) || null;
        const cred = row ? (Array.isArray(row.team_credentials) ? row.team_credentials[0] : row.team_credentials) : null;

        if (!row || !cred || !verifyPin(pin, cred.pin_hash)) {
          await recordAuthFailure(supabase, scope);
          return sendJson(res, 401, { error: 'Invalid team PIN', code: 'INVALID_PIN' });
        }

        await clearAuthFailures(supabase, scope);
        await revokeSession(supabase, req, 'team');
        const { token } = await createSession(supabase, {
          role: 'team',
          teamId: row.id,
          profileId: row.profile_id || null
        });
        const cookie = formatSessionCookie(token, req, Math.floor(SESSION_TTL_MS / 1000), TEAM_SESSION_COOKIE);
        return sendJson(res, 200, { ok: true, role: 'team', teamId: row.id, teamName: row.name }, { 'Set-Cookie': cookie });
      }

      if (method === 'POST' && pathname === '/api/auth/admin-login') {
        const body = await readJsonBody(req);
        const pin = String(body.pin || '').trim();
        if (!pin) {
          return sendJson(res, 400, { error: 'Admin PIN is required', code: 'MISSING_PIN' });
        }

        const ip = getClientIp(req);
        const scope = `admin:${ip}`;
        const rl = await checkRateLimit(supabase, scope);
        if (!rl.allowed) {
          return sendJson(
            res,
            429,
            { error: `Too many failed admin login attempts. Try again in ${rl.retryAfterSec}s.`, code: 'RATE_LIMITED', retryAfterSec: rl.retryAfterSec },
            { 'Retry-After': String(rl.retryAfterSec) }
          );
        }

        const { data: admin, error: admErr } = await supabase
          .from('admin_accounts')
          .select('id, pin_hash, profile_id')
          .eq('username', 'admin')
          .limit(1)
          .maybeSingle();
        throwIfSupabaseError(admErr, AuctionError);

        if (!admin || !verifyPin(pin, admin.pin_hash)) {
          await recordAuthFailure(supabase, scope);
          return sendJson(res, 401, { error: 'Invalid admin PIN', code: 'INVALID_PIN' });
        }

        await clearAuthFailures(supabase, scope);
        await revokeSession(supabase, req, 'admin');
        const { token } = await createSession(supabase, {
          role: 'admin',
          adminId: admin.id,
          profileId: admin.profile_id || null
        });
        const cookie = formatSessionCookie(token, req, Math.floor(SESSION_TTL_MS / 1000), ADMIN_SESSION_COOKIE);
        return sendJson(res, 200, { ok: true, role: 'admin' }, { 'Set-Cookie': cookie });
      }

      if (method === 'POST' && pathname === '/api/auth/logout') {
        const body = await readJsonBody(req).catch(() => ({}));
        const logoutScope = String(body.scope || scopeParam || '').trim();
        await revokeSession(supabase, req, logoutScope);
        const clearCookies = formatClearAllCookies(req, logoutScope);
        return sendJson(res, 200, { ok: true }, { 'Set-Cookie': clearCookies });
      }

      if (method === 'GET' && pathname === '/api/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          'Connection': 'keep-alive',
          'X-Content-Type-Options': 'nosniff'
        });

        const { payload: initial } = await resolveState(supabase, req, scopeParam);
        res.write(`event: state\ndata: ${JSON.stringify(initial)}\n\n`);

        if (!isServerless) {
          const client = { req, res, scope: scopeParam };
          sseClients.add(client);
          req.on('close', () => { sseClients.delete(client); });
          return;
        }

        // Serverless SSE fallback (2500ms interval, 20s max window)
        let lastUpdatedAt = initial.updatedAt;
        let closed = false;
        req.on('close', () => { closed = true; });
        const deadline = Date.now() + 20000;
        while (!closed && !res.writableEnded && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 2500));
          if (closed || res.writableEnded) break;
          const { data: row } = await supabase
            .from('auctions')
            .select('updated_at')
            .eq('is_active', true)
            .limit(1)
            .maybeSingle();
          const curUpdated = row ? Number(row.updated_at) : 0;
          if (curUpdated !== lastUpdatedAt) {
            lastUpdatedAt = curUpdated;
            const { payload: nextState } = await resolveState(supabase, req, scopeParam);
            res.write(`event: state\ndata: ${JSON.stringify(nextState)}\n\n`);
          } else {
            res.write(`: ping ${Date.now()}\n\n`);
          }
        }
        if (!res.writableEnded) res.end();
        return;
      }

      if (method === 'POST' && pathname === '/api/bids') {
        const session = (await getSession(supabase, req, 'team')) || (await getSession(supabase, req, 'admin'));
        if (!session) {
          return sendJson(res, 401, { error: 'Authentication required', code: 'UNAUTHENTICATED' });
        }
        if (session.role !== 'team') {
          return sendJson(res, 403, { error: 'Only authenticated teams can place bids', code: 'FORBIDDEN' });
        }
        const body = await readJsonBody(req);
        return handleBidPlacement(supabase, req, res, session.team_id, body.expectedBid, 'team');
      }

      if (pathname.startsWith('/api/admin/')) {
        const session = (await getSession(supabase, req, 'admin')) || (await getSession(supabase, req, 'team'));
        if (!session) {
          return sendJson(res, 401, { error: 'Admin authentication required', code: 'UNAUTHENTICATED' });
        }
        if (session.role !== 'admin') {
          return sendJson(res, 403, { error: 'Administrator privileges required', code: 'FORBIDDEN' });
        }

        const body = await readJsonBody(req);

        if (method === 'POST' && pathname === '/api/admin/lifecycle') {
          await adminLifecycle(supabase, body.action);
          await broadcastState(supabase, 'state');
          const { payload } = await resolveState(supabase, req, 'admin');
          return sendJson(res, 200, { ok: true, state: payload });
        }

        if (method === 'POST' && pathname === '/api/admin/lot/select') {
          const resLot = await adminSelectPlayer(supabase, body.playerId || null, Boolean(body.autoOpen));
          await broadcastState(supabase, 'state');
          const { payload } = await resolveState(supabase, req, 'admin');
          return sendJson(res, 200, { ok: true, lot: resLot, state: payload });
        }

        if (method === 'POST' && pathname === '/api/admin/lot/resolve') {
          await adminResolveLot(supabase, body.resolution);
          await broadcastState(supabase, 'state');
          const { payload } = await resolveState(supabase, req, 'admin');
          return sendJson(res, 200, { ok: true, state: payload });
        }

        if (method === 'POST' && pathname === '/api/admin/bid') {
          const teamId = String(body.teamId || '').trim();
          if (!teamId) {
            return sendJson(res, 400, { error: 'Team selection is required', code: 'MISSING_TEAM' });
          }
          return handleBidPlacement(supabase, req, res, teamId, body.expectedBid, 'admin');
        }

        if (method === 'POST' && pathname === '/api/admin/timer') {
          await adminTimerAction(supabase, body.action, body.durationSec);
          await broadcastState(supabase, 'state');
          const { payload } = await resolveState(supabase, req, 'admin');
          return sendJson(res, 200, { ok: true, state: payload });
        }

        if (method === 'POST' && pathname === '/api/admin/settings') {
          await adminUpdateSettings(supabase, body);
          await broadcastState(supabase, 'state');
          const { payload } = await resolveState(supabase, req, 'admin');
          return sendJson(res, 200, { ok: true, state: payload });
        }

        if (method === 'POST' && pathname === '/api/admin/teams') {
          const out = await adminManageTeam(supabase, body.action, body);
          await broadcastState(supabase, 'state');
          const { payload } = await resolveState(supabase, req, 'admin');
          return sendJson(res, 200, { ok: true, ...out, state: payload });
        }

        if (method === 'POST' && pathname === '/api/admin/players') {
          const out = await adminManagePlayers(supabase, body.action, body);
          await broadcastState(supabase, 'state');
          const { payload } = await resolveState(supabase, req, 'admin');
          return sendJson(res, 200, { ok: true, ...out, state: payload });
        }

        if (method === 'POST' && pathname === '/api/admin/reset-auction') {
          const out = await adminResetAuction(supabase);
          await broadcastState(supabase, 'state');
          const { payload } = await resolveState(supabase, req, 'admin');
          return sendJson(res, 200, { ok: true, ...out, state: payload });
        }

        if (method === 'POST' && pathname === '/api/admin/pin') {
          const newPin = String(body.newPin || '').trim();
          if (!/^\d{4,12}$/.test(newPin)) {
            return sendJson(res, 400, { error: 'Admin PIN must be 4–12 digits', code: 'INVALID_PIN' });
          }
          const { error: pinErr } = await supabase
            .from('admin_accounts')
            .update({ pin_hash: hashPin(newPin) })
            .eq('id', session.admin_id);
          throwIfSupabaseError(pinErr, AuctionError);
          return sendJson(res, 200, { ok: true });
        }
      }

      return sendJson(res, 404, { error: 'Endpoint not found', code: 'NOT_FOUND' });
    } catch (err) {
      if (err instanceof AuctionError) {
        return sendJson(res, err.status, { error: err.message, code: err.code });
      }
      console.error('[server error]', err);
      return sendJson(res, 500, { error: 'Internal server error', code: 'INTERNAL_ERROR' });
    }
  }

  function closeAll() {
    if (heartbeat) clearInterval(heartbeat);
    for (const client of sseClients) {
      try { client.res.end(); } catch (_) {}
    }
    sseClients.clear();
  }

  return { handleRequest, closeAll };
}

module.exports = { createAppHandler };
