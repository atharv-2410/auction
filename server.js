const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { openDatabase } = require('./src/db');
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
} = require('./src/auth');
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
} = require('./src/auction');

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

function createAppServer(options = {}) {
  const db = options.db || openDatabase(options.dbPath);
  const publicDir = options.publicDir || path.join(__dirname, 'public');
  const sseClients = new Set();

  function broadcastState(eventName = 'state') {
    for (const client of sseClients) {
      if (client.res.writableEnded) {
        sseClients.delete(client);
        continue;
      }
      try {
        const session = getSession(db, client.req);
        const payload = buildStateFor(db, session);
        client.res.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
      } catch (_) {
        sseClients.delete(client);
      }
    }
  }

  const heartbeat = setInterval(() => {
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

  const server = http.createServer(async (req, res) => {
    const urlObj = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = urlObj.pathname;
    const method = req.method || 'GET';

    try {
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

      if (method === 'POST' && !checkSameOrigin(req)) {
        return sendJson(res, 403, { error: 'Origin mismatch', code: 'CSRF_BLOCKED' });
      }

      const session = getSession(db, req);

      if (method === 'GET' && pathname === '/api/health') {
        return sendJson(res, 200, { ok: true, serverTime: Date.now() });
      }

      if (method === 'GET' && pathname === '/api/teams') {
        return sendJson(res, 200, { teams: listPublicTeams(db) });
      }

      if (method === 'GET' && pathname === '/api/auth/me') {
        if (!session) return sendJson(res, 200, { authenticated: false, role: 'public' });
        return sendJson(res, 200, {
          authenticated: true,
          role: session.role,
          teamId: session.team_id || null,
          teamName: session.team_name || null,
          teamShortCode: session.team_short_code || null,
          teamColorIndex: session.team_color_index != null ? session.team_color_index : null
        });
      }

      if (method === 'POST' && pathname === '/api/auth/team-signup') {
        const body = await readJsonBody(req);
        const ip = getClientIp(req);
        const scope = `signup:${ip}`;
        const rl = checkRateLimit(db, scope, 10, 60_000, 60_000);
        if (!rl.allowed) {
          return sendJson(
            res,
            429,
            { error: `Too many signup attempts. Try again in ${rl.retryAfterSec}s.`, code: 'RATE_LIMITED', retryAfterSec: rl.retryAfterSec },
            { 'Retry-After': String(rl.retryAfterSec) }
          );
        }
        try {
          const created = signupTeam(db, body);
          clearAuthFailures(db, scope);
          revokeSession(db, req);
          const { token } = createSession(db, { role: 'team', teamId: created.teamId });
          const cookie = formatSessionCookie(token, req, Math.floor(SESSION_TTL_MS / 1000));
          broadcastState('state');
          return sendJson(
            res,
            201,
            { ok: true, role: 'team', teamId: created.teamId, teamName: created.teamName },
            { 'Set-Cookie': cookie }
          );
        } catch (err) {
          if (err instanceof AuctionError && err.status === 400) {
            recordAuthFailure(db, scope, 10, 60_000, 60_000);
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
        const rl = checkRateLimit(db, scope);
        if (!rl.allowed) {
          return sendJson(
            res,
            429,
            { error: `Too many wrong PIN attempts. Try again in ${rl.retryAfterSec}s.`, code: 'RATE_LIMITED', retryAfterSec: rl.retryAfterSec },
            { 'Retry-After': String(rl.retryAfterSec) }
          );
        }

        const row = teamId
          ? db.prepare(`
              SELECT t.id, t.name, tc.pin_hash
              FROM teams t
              JOIN team_credentials tc ON tc.team_id = t.id
              JOIN auctions a ON a.id = t.auction_id
              WHERE t.id = ? AND a.is_active = 1
            `).get(teamId)
          : db.prepare(`
              SELECT t.id, t.name, tc.pin_hash
              FROM teams t
              JOIN team_credentials tc ON tc.team_id = t.id
              JOIN auctions a ON a.id = t.auction_id
              WHERE LOWER(t.name) = LOWER(?) AND a.is_active = 1
            `).get(teamName);

        if (!row || !verifyPin(pin, row.pin_hash)) {
          recordAuthFailure(db, scope);
          return sendJson(res, 401, { error: 'Invalid team PIN', code: 'INVALID_PIN' });
        }

        clearAuthFailures(db, scope);
        revokeSession(db, req);
        const { token } = createSession(db, { role: 'team', teamId: row.id });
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
        const rl = checkRateLimit(db, scope);
        if (!rl.allowed) {
          return sendJson(
            res,
            429,
            { error: `Too many failed admin login attempts. Try again in ${rl.retryAfterSec}s.`, code: 'RATE_LIMITED', retryAfterSec: rl.retryAfterSec },
            { 'Retry-After': String(rl.retryAfterSec) }
          );
        }

        const admin = db.prepare("SELECT id, pin_hash FROM admin_accounts WHERE username = 'admin' LIMIT 1").get();
        if (!admin || !verifyPin(pin, admin.pin_hash)) {
          recordAuthFailure(db, scope);
          return sendJson(res, 401, { error: 'Invalid admin PIN', code: 'INVALID_PIN' });
        }

        clearAuthFailures(db, scope);
        revokeSession(db, req);
        const { token } = createSession(db, { role: 'admin', adminId: admin.id });
        const cookie = formatSessionCookie(token, req, Math.floor(SESSION_TTL_MS / 1000));
        return sendJson(res, 200, { ok: true, role: 'admin' }, { 'Set-Cookie': cookie });
      }

      if (method === 'POST' && pathname === '/api/auth/logout') {
        revokeSession(db, req);
        const clearCookie = formatSessionCookie('', req, 0);
        return sendJson(res, 200, { ok: true }, { 'Set-Cookie': clearCookie });
      }

      if (method === 'GET' && pathname === '/api/state') {
        return sendJson(res, 200, buildStateFor(db, session));
      }

      if (method === 'GET' && pathname === '/api/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          'Connection': 'keep-alive',
          'X-Content-Type-Options': 'nosniff'
        });
        const client = { req, res };
        sseClients.add(client);
        const initial = buildStateFor(db, session);
        res.write(`event: state\ndata: ${JSON.stringify(initial)}\n\n`);
        req.on('close', () => {
          sseClients.delete(client);
        });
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
          const result = placeBid(db, session.team_id, body.expectedBid);
          broadcastState('state');
          return sendJson(res, 200, { ok: true, bid: result, state: buildStateFor(db, session) });
        } catch (err) {
          if (err instanceof AuctionError && err.status === 409) {
            return sendJson(res, 409, {
              error: err.message,
              code: err.code,
              state: buildStateFor(db, session)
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
          adminLifecycle(db, body.action);
          broadcastState('state');
          return sendJson(res, 200, { ok: true, state: buildStateFor(db, session) });
        }

        if (method === 'POST' && pathname === '/api/admin/lot/select') {
          const resLot = adminSelectPlayer(db, body.playerId || null, Boolean(body.autoOpen));
          broadcastState('state');
          return sendJson(res, 200, { ok: true, lot: resLot, state: buildStateFor(db, session) });
        }

        if (method === 'POST' && pathname === '/api/admin/lot/resolve') {
          adminResolveLot(db, body.resolution);
          broadcastState('state');
          return sendJson(res, 200, { ok: true, state: buildStateFor(db, session) });
        }

        if (method === 'POST' && pathname === '/api/admin/timer') {
          adminTimerAction(db, body.action, body.durationSec);
          broadcastState('state');
          return sendJson(res, 200, { ok: true, state: buildStateFor(db, session) });
        }

        if (method === 'POST' && pathname === '/api/admin/settings') {
          adminUpdateSettings(db, body);
          broadcastState('state');
          return sendJson(res, 200, { ok: true, state: buildStateFor(db, session) });
        }

        if (method === 'POST' && pathname === '/api/admin/teams') {
          const out = adminManageTeam(db, body.action, body);
          broadcastState('state');
          return sendJson(res, 200, { ok: true, ...out, state: buildStateFor(db, session) });
        }

        if (method === 'POST' && pathname === '/api/admin/players') {
          const out = adminManagePlayers(db, body.action, body);
          broadcastState('state');
          return sendJson(res, 200, { ok: true, ...out, state: buildStateFor(db, session) });
        }

        if (method === 'POST' && pathname === '/api/admin/reset-auction') {
          const out = adminResetAuction(db);
          broadcastState('state');
          return sendJson(res, 200, { ok: true, ...out, state: buildStateFor(db, session) });
        }

        if (method === 'POST' && pathname === '/api/admin/pin') {
          const newPin = String(body.newPin || '').trim();
          if (!/^\d{4,12}$/.test(newPin)) {
            return sendJson(res, 400, { error: 'Admin PIN must be 4–12 digits', code: 'INVALID_PIN' });
          }
          db.prepare('UPDATE admin_accounts SET pin_hash = ? WHERE id = ?').run(hashPin(newPin), session.admin_id);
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
  });

  server.closeAll = () => {
    clearInterval(heartbeat);
    for (const client of sseClients) {
      try { client.res.end(); } catch (_) {}
    }
    sseClients.clear();
    server.close();
    try { db.close(); } catch (_) {}
  };

  return { server, db, broadcastState };
}

if (require.main === module) {
  const port = parseInt(process.env.PORT || '3000', 10);
  const host = process.env.HOST || '0.0.0.0';
  const { server } = createAppServer();
  server.listen(port, host, () => {
    console.log(`Player Auction Desk server listening at http://localhost:${port}`);
  });
}

module.exports = { createAppServer };
