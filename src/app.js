const fs = require('node:fs');
const path = require('node:path');
const {
  SESSION_TTL_MS,
  verifyPin,
  hashPin,
  formatSessionCookie,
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
  const { getDb, publicDir = path.join(__dirname, '..', 'public'), isServerless = false } = options;
  const sseClients = new Set();

  async function broadcastState(db, eventName = 'state') {
    if (isServerless) return;
    for (const client of sseClients) {
      if (client.res.writableEnded) {
        sseClients.delete(client);
        continue;
      }
      try {
        const session = await getSession(db, client.req);
        const payload = await buildStateFor(db, session);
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
    }, 15000);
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
      res.writeHead(200, {
        'Content-Type': MIME[ext] || 'application/octet-stream',
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'SAMEORIGIN',
        'Referrer-Policy': 'strict-origin-when-cross-origin',
        'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=300'
      });
      res.end(data);
    });
  }

  async function handleRequest(req, res) {
    const urlObj = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    let pathname = urlObj.pathname;
    if (urlObj.searchParams.has('__path')) {
      const sub = String(urlObj.searchParams.get('__path') || '').replace(/^\/+/, '');
      pathname = sub ? `/api/${sub}` : '/api';
    }
    const method = req.method || 'GET';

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

      if (method === 'POST' && !checkSameOrigin(req)) {
        return sendJson(res, 403, { error: 'Origin mismatch', code: 'CSRF_BLOCKED' });
      }

      const db = await getDb();
      const session = await getSession(db, req);

      if (method === 'GET' && pathname === '/api/health') {
        return sendJson(res, 200, {
          ok: true,
          mode: isServerless ? 'vercel' : 'node',
          storage: db.storageType,
          ephemeral: Boolean(db.ephemeral),
          serverTime: Date.now()
        });
      }

      if (method === 'GET' && pathname === '/api/teams') {
        return sendJson(res, 200, { teams: await listPublicTeams(db) });
      }

      if (method === 'GET' && pathname === '/api/auth/me') {
        if (!session) return sendJson(res, 200, { authenticated: false, role: 'public' });
        return sendJson(res, 200, {
          authenticated: true,
          role: session.role,
          teamId: session.team_id || null,
          teamName: session.team_name || null,
          teamShortCode: session.team_short_code || null,
          teamColorIndex: session.team_color_index != null ? Number(session.team_color_index) : null
        });
      }

      if (method === 'POST' && pathname === '/api/auth/team-signup') {
        const body = await readJsonBody(req);
        const ip = getClientIp(req);
        const scope = `signup:${ip}`;
        const rl = await checkRateLimit(db, scope, 10, 60_000, 60_000);
        if (!rl.allowed) {
          return sendJson(
            res,
            429,
            { error: `Too many signup attempts. Try again in ${rl.retryAfterSec}s.`, code: 'RATE_LIMITED', retryAfterSec: rl.retryAfterSec },
            { 'Retry-After': String(rl.retryAfterSec) }
          );
        }
        try {
          const created = await signupTeam(db, body);
          await clearAuthFailures(db, scope);
          await revokeSession(db, req);
          const { token } = await createSession(db, { role: 'team', teamId: created.teamId });
          const cookie = formatSessionCookie(token, req, Math.floor(SESSION_TTL_MS / 1000));
          await broadcastState(db, 'state');
          return sendJson(
            res,
            201,
            { ok: true, role: 'team', teamId: created.teamId, teamName: created.teamName },
            { 'Set-Cookie': cookie }
          );
        } catch (err) {
          if (err instanceof AuctionError && err.status === 400) {
            await recordAuthFailure(db, scope, 10, 60_000, 60_000);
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
        const rl = await checkRateLimit(db, scope);
        if (!rl.allowed) {
          return sendJson(
            res,
            429,
            { error: `Too many wrong PIN attempts. Try again in ${rl.retryAfterSec}s.`, code: 'RATE_LIMITED', retryAfterSec: rl.retryAfterSec },
            { 'Retry-After': String(rl.retryAfterSec) }
          );
        }

        const row = teamId
          ? await db.get(`
              SELECT t.id, t.name, tc.pin_hash
              FROM teams t
              JOIN team_credentials tc ON tc.team_id = t.id
              JOIN auctions a ON a.id = t.auction_id
              WHERE t.id = ? AND a.is_active = 1
            `, [teamId])
          : await db.get(`
              SELECT t.id, t.name, tc.pin_hash
              FROM teams t
              JOIN team_credentials tc ON tc.team_id = t.id
              JOIN auctions a ON a.id = t.auction_id
              WHERE LOWER(t.name) = LOWER(?) AND a.is_active = 1
            `, [teamName]);

        if (!row || !verifyPin(pin, row.pin_hash)) {
          await recordAuthFailure(db, scope);
          return sendJson(res, 401, { error: 'Invalid team PIN', code: 'INVALID_PIN' });
        }

        await clearAuthFailures(db, scope);
        await revokeSession(db, req);
        const { token } = await createSession(db, { role: 'team', teamId: row.id });
        const cookie = formatSessionCookie(token, req, Math.floor(SESSION_TTL_MS / 1000));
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
        const rl = await checkRateLimit(db, scope);
        if (!rl.allowed) {
          return sendJson(
            res,
            429,
            { error: `Too many failed admin login attempts. Try again in ${rl.retryAfterSec}s.`, code: 'RATE_LIMITED', retryAfterSec: rl.retryAfterSec },
            { 'Retry-After': String(rl.retryAfterSec) }
          );
        }

        const admin = await db.get("SELECT id, pin_hash FROM admin_accounts WHERE username = 'admin' LIMIT 1");
        if (!admin || !verifyPin(pin, admin.pin_hash)) {
          await recordAuthFailure(db, scope);
          return sendJson(res, 401, { error: 'Invalid admin PIN', code: 'INVALID_PIN' });
        }

        await clearAuthFailures(db, scope);
        await revokeSession(db, req);
        const { token } = await createSession(db, { role: 'admin', adminId: admin.id });
        const cookie = formatSessionCookie(token, req, Math.floor(SESSION_TTL_MS / 1000));
        return sendJson(res, 200, { ok: true, role: 'admin' }, { 'Set-Cookie': cookie });
      }

      if (method === 'POST' && pathname === '/api/auth/logout') {
        await revokeSession(db, req);
        const clearCookie = formatSessionCookie('', req, 0);
        return sendJson(res, 200, { ok: true }, { 'Set-Cookie': clearCookie });
      }

      if (method === 'GET' && pathname === '/api/state') {
        return sendJson(res, 200, await buildStateFor(db, session));
      }

      if (method === 'GET' && pathname === '/api/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          'Connection': 'keep-alive',
          'X-Content-Type-Options': 'nosniff'
        });

        const initial = await buildStateFor(db, session);
        res.write(`event: state\ndata: ${JSON.stringify(initial)}\n\n`);

        if (!isServerless) {
          const client = { req, res };
          sseClients.add(client);
          req.on('close', () => { sseClients.delete(client); });
          return;
        }

        // Serverless DB-backed SSE loop (~20s per connection before clean EventSource reconnect)
        let lastUpdatedAt = initial.updatedAt;
        let closed = false;
        req.on('close', () => { closed = true; });
        const deadline = Date.now() + 20000;
        while (!closed && !res.writableEnded && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 750));
          if (closed || res.writableEnded) break;
          const row = await db.get('SELECT updated_at FROM auctions WHERE is_active = 1 LIMIT 1');
          const curUpdated = row ? Number(row.updated_at) : 0;
          if (curUpdated !== lastUpdatedAt) {
            lastUpdatedAt = curUpdated;
            const curSession = await getSession(db, req);
            const nextState = await buildStateFor(db, curSession);
            res.write(`event: state\ndata: ${JSON.stringify(nextState)}\n\n`);
          } else {
            res.write(`: ping ${Date.now()}\n\n`);
          }
        }
        if (!res.writableEnded) res.end();
        return;
      }

      if (method === 'POST' && pathname === '/api/bids') {
        if (!session) {
          return sendJson(res, 401, { error: 'Authentication required', code: 'UNAUTHENTICATED' });
        }
        if (session.role !== 'team') {
          return sendJson(res, 403, { error: 'Only authenticated teams can place bids', code: 'FORBIDDEN' });
        }
        const body = await readJsonBody(req);
        try {
          const result = await placeBid(db, session.team_id, body.expectedBid);
          await broadcastState(db, 'state');
          return sendJson(res, 200, { ok: true, bid: result, state: await buildStateFor(db, session) });
        } catch (err) {
          if (err instanceof AuctionError && err.status === 409) {
            return sendJson(res, 409, {
              error: err.message,
              code: err.code,
              state: await buildStateFor(db, session)
            });
          }
          throw err;
        }
      }

      if (pathname.startsWith('/api/admin/')) {
        if (!session) {
          return sendJson(res, 401, { error: 'Admin authentication required', code: 'UNAUTHENTICATED' });
        }
        if (session.role !== 'admin') {
          return sendJson(res, 403, { error: 'Administrator privileges required', code: 'FORBIDDEN' });
        }

        const body = await readJsonBody(req);

        if (method === 'POST' && pathname === '/api/admin/lifecycle') {
          await adminLifecycle(db, body.action);
          await broadcastState(db, 'state');
          return sendJson(res, 200, { ok: true, state: await buildStateFor(db, session) });
        }

        if (method === 'POST' && pathname === '/api/admin/lot/select') {
          const resLot = await adminSelectPlayer(db, body.playerId || null, Boolean(body.autoOpen));
          await broadcastState(db, 'state');
          return sendJson(res, 200, { ok: true, lot: resLot, state: await buildStateFor(db, session) });
        }

        if (method === 'POST' && pathname === '/api/admin/lot/resolve') {
          await adminResolveLot(db, body.resolution);
          await broadcastState(db, 'state');
          return sendJson(res, 200, { ok: true, state: await buildStateFor(db, session) });
        }

        if (method === 'POST' && pathname === '/api/admin/timer') {
          await adminTimerAction(db, body.action, body.durationSec);
          await broadcastState(db, 'state');
          return sendJson(res, 200, { ok: true, state: await buildStateFor(db, session) });
        }

        if (method === 'POST' && pathname === '/api/admin/settings') {
          await adminUpdateSettings(db, body);
          await broadcastState(db, 'state');
          return sendJson(res, 200, { ok: true, state: await buildStateFor(db, session) });
        }

        if (method === 'POST' && pathname === '/api/admin/teams') {
          const out = await adminManageTeam(db, body.action, body);
          await broadcastState(db, 'state');
          return sendJson(res, 200, { ok: true, ...out, state: await buildStateFor(db, session) });
        }

        if (method === 'POST' && pathname === '/api/admin/players') {
          const out = await adminManagePlayers(db, body.action, body);
          await broadcastState(db, 'state');
          return sendJson(res, 200, { ok: true, ...out, state: await buildStateFor(db, session) });
        }

        if (method === 'POST' && pathname === '/api/admin/reset-auction') {
          const out = await adminResetAuction(db);
          await broadcastState(db, 'state');
          return sendJson(res, 200, { ok: true, ...out, state: await buildStateFor(db, session) });
        }

        if (method === 'POST' && pathname === '/api/admin/pin') {
          const newPin = String(body.newPin || '').trim();
          if (!/^\d{4,12}$/.test(newPin)) {
            return sendJson(res, 400, { error: 'Admin PIN must be 4–12 digits', code: 'INVALID_PIN' });
          }
          await db.run('UPDATE admin_accounts SET pin_hash = ? WHERE id = ?', [hashPin(newPin), session.admin_id]);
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
