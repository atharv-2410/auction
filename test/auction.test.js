const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.ADMIN_PIN = '654321';
process.env.SEED_TEAM_PINS = 'sequential';
process.env.SUPPRESS_SEED_LOG = '1';

const { createAppServer } = require('../server');
const { createAppHandler } = require('../src/app');
const { openDatabase } = require('../src/db');

class ClientSession {
  constructor(baseUrl) {
    this.baseUrl = baseUrl;
    this.cookie = '';
  }

  async req(pathname, opts = {}) {
    const headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
    if (this.cookie) headers.Cookie = this.cookie;
    const res = await fetch(this.baseUrl + pathname, {
      method: opts.method || 'GET',
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined
    });
    const setCookie = res.headers.get('set-cookie');
    if (setCookie) {
      const pair = setCookie.split(';')[0];
      if (pair.endsWith('=') || setCookie.includes('Max-Age=0')) {
        this.cookie = '';
      } else {
        this.cookie = pair;
      }
    }
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch (_) {}
    return { status: res.status, headers: res.headers, json, text };
  }
}

async function startTestServer(dbPath) {
  const ctx = await createAppServer({ dbPath });
  await new Promise((resolve) => ctx.server.listen(0, '127.0.0.1', resolve));
  const port = ctx.server.address().port;
  return { ...ctx, baseUrl: `http://127.0.0.1:${port}` };
}

function openSse(baseUrl) {
  return new Promise((resolve, reject) => {
    const events = [];
    const req = http.get(baseUrl + '/api/events', (res) => {
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buf += chunk;
        const parts = buf.split('\n\n');
        buf = parts.pop();
        for (const block of parts) {
          const lines = block.split('\n');
          const dataLine = lines.find((l) => l.startsWith('data: '));
          if (dataLine) {
            try { events.push(JSON.parse(dataLine.slice(6))); } catch (_) {}
          }
        }
      });
      resolve({
        events,
        close: () => { try { req.destroy(); } catch (_) {} }
      });
    });
    req.on('error', reject);
  });
}

test('Full multi-team online auction: auth, isolation, 5-team concurrency, timer, SOLD/UNSOLD, persistence', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pad-test-'));
  const dbPath = path.join(tmpDir, 'auction.db');
  let srv = await startTestServer(dbPath);

  try {
    const pub = new ClientSession(srv.baseUrl);
    const admin = new ClientSession(srv.baseUrl);
    const sse = await openSse(srv.baseUrl);

    // 1. Public teams list exposes no PINs or hashes
    const teamsRes = await pub.req('/api/teams');
    assert.equal(teamsRes.status, 200);
    assert.equal(teamsRes.json.teams.length, 10);
    assert.equal(JSON.stringify(teamsRes.json).includes('pin_hash'), false);
    assert.equal(JSON.stringify(teamsRes.json).includes('1001'), false);

    const teams = teamsRes.json.teams;

    // 2. Wrong PIN rejection & rate limiting after 5 failures
    for (let i = 0; i < 5; i++) {
      const bad = await pub.req('/api/auth/team-login', {
        method: 'POST',
        body: { teamId: teams[0].id, pin: '9999' }
      });
      assert.equal(bad.status, 401);
    }
    const locked = await pub.req('/api/auth/team-login', {
      method: 'POST',
      body: { teamId: teams[0].id, pin: '1001' }
    });
    assert.equal(locked.status, 429);
    assert.equal(locked.json.code, 'RATE_LIMITED');

    // 3. Five teams authenticate simultaneously (teams 2..6 with sequential PINs 1002..1006)
    const bidders = [];
    for (let i = 1; i <= 5; i++) {
      const c = new ClientSession(srv.baseUrl);
      const login = await c.req('/api/auth/team-login', {
        method: 'POST',
        body: { teamId: teams[i].id, pin: String(1001 + i) }
      });
      assert.equal(login.status, 200);
      assert.equal(login.json.teamId, teams[i].id);
      bidders.push({ client: c, team: teams[i] });
    }

    // 4. Unauthenticated and team users are blocked from admin endpoints & unauth cannot bid
    const unauthBid = await pub.req('/api/bids', { method: 'POST', body: {} });
    assert.equal(unauthBid.status, 401);

    const teamAdminTry = await bidders[0].client.req('/api/admin/lifecycle', {
      method: 'POST',
      body: { action: 'start_auction' }
    });
    assert.equal(teamAdminTry.status, 403);

    // 5. Admin logs in, starts auction, selects first player, opens bidding, starts timer
    const adminBad = await admin.req('/api/auth/admin-login', { method: 'POST', body: { pin: '000000' } });
    assert.equal(adminBad.status, 401);
    const adminOk = await admin.req('/api/auth/admin-login', { method: 'POST', body: { pin: '654321' } });
    assert.equal(adminOk.status, 200);

    await admin.req('/api/admin/settings', { method: 'POST', body: { timerDurationSec: 20 } });
    await admin.req('/api/admin/lifecycle', { method: 'POST', body: { action: 'start_auction' } });
    const sel = await admin.req('/api/admin/lot/select', { method: 'POST', body: { autoOpen: true } });
    assert.equal(sel.status, 200);
    assert.ok(sel.json.state.currentLot);
    const basePrice = sel.json.state.currentLot.player.basePrice;

    const tStart = await admin.req('/api/admin/timer', { method: 'POST', body: { action: 'start' } });
    assert.equal(tStart.json.state.timer.status, 'running');
    await new Promise((r) => setTimeout(r, 120));
    const tPause = await admin.req('/api/admin/timer', { method: 'POST', body: { action: 'pause' } });
    assert.equal(tPause.json.state.timer.status, 'paused');
    assert.ok(tPause.json.state.timer.remainingMs < 20000);
    const tResume = await admin.req('/api/admin/timer', { method: 'POST', body: { action: 'resume' } });
    assert.equal(tResume.json.state.timer.status, 'running');

    // 6. Simultaneous bid handling across 5 teams: only 1 succeeds, 4 get 409 STALE_BID!
    const results = await Promise.all(
      bidders.map((b) =>
        b.client.req('/api/bids', {
          method: 'POST',
          body: {
            expectedBid: 0,
            // Spoofed fields must be ignored by server
            teamId: teams[9].id,
            amount: 1
          }
        })
      )
    );
    const wins = results.filter((r) => r.status === 200);
    const conflicts = results.filter((r) => r.status === 409 && r.json.code === 'STALE_BID');
    assert.equal(wins.length, 1);
    assert.equal(conflicts.length, 4);
    assert.equal(wins[0].json.bid.amount, basePrice);

    const winnerIdx = results.findIndex((r) => r.status === 200);
    const winner = bidders[winnerIdx];
    const challenger = bidders[(winnerIdx + 1) % bidders.length];

    // Winner cannot outbid itself
    const selfBid = await winner.client.req('/api/bids', {
      method: 'POST',
      body: { expectedBid: basePrice }
    });
    assert.equal(selfBid.status, 409);
    assert.equal(selfBid.json.code, 'ALREADY_HIGHEST');

    // Challenger places next valid increment bid
    const nextRes = await challenger.client.req('/api/bids', {
      method: 'POST',
      body: { expectedBid: basePrice }
    });
    assert.equal(nextRes.status, 200);
    assert.equal(nextRes.json.bid.amount, basePrice + 25);
    assert.equal(nextRes.json.bid.teamId, challenger.team.id);

    // 7. Team isolation: challenger sees its own myBids; winner sees its own myBids only
    const chalState = await challenger.client.req('/api/state');
    const winState = await winner.client.req('/api/state');
    assert.equal(chalState.json.myTeam.id, challenger.team.id);
    assert.equal(chalState.json.myTeam.myBids.length, 1);
    assert.equal(winState.json.myTeam.myBids.length, 1);
    assert.notEqual(chalState.json.myTeam.id, winState.json.myTeam.id);

    // 8. Admin declares SOLD and updates purse + analysis + SSE broadcast
    const soldRes = await admin.req('/api/admin/lot/resolve', {
      method: 'POST',
      body: { resolution: 'sold' }
    });
    assert.equal(soldRes.status, 200);
    assert.equal(soldRes.json.state.auction.counts.sold, 1);
    assert.ok(soldRes.json.state.analysis.highlights.leader);

    const chalAfterSold = await challenger.client.req('/api/state');
    assert.equal(chalAfterSold.json.myTeam.squadCount, 1);
    assert.equal(chalAfterSold.json.myTeam.spent, basePrice + 25);
    assert.equal(chalAfterSold.json.myTeam.remainingPurse, 10000 - (basePrice + 25));

    // Wait briefly for SSE delivery and verify live broadcast received SOLD state
    await new Promise((r) => setTimeout(r, 100));
    assert.ok(sse.events.length >= 3);
    const latestSse = sse.events[sse.events.length - 1];
    assert.equal(latestSse.role, 'public');
    assert.equal(latestSse.myTeam, undefined);
    assert.equal(latestSse.auction.counts.sold, 1);

    // 9. UNSOLD flow & Skip flow
    await admin.req('/api/admin/lot/select', { method: 'POST', body: { autoOpen: true } });
    const unsoldRes = await admin.req('/api/admin/lot/resolve', { method: 'POST', body: { resolution: 'unsold' } });
    assert.equal(unsoldRes.status, 200);
    assert.equal(unsoldRes.json.state.auction.counts.unsold, 1);

    // 10. Insufficient purse & squad limit enforcement
    await admin.req('/api/admin/settings', { method: 'POST', body: { maxSquad: 1 } });
    await admin.req('/api/admin/lot/select', { method: 'POST', body: { autoOpen: true } });
    const fullBid = await challenger.client.req('/api/bids', {
      method: 'POST',
      body: { expectedBid: 0 }
    });
    assert.equal(fullBid.status, 409);
    assert.equal(fullBid.json.code, 'SQUAD_FULL');

    // Set Team 8 purse lower than player's base price and verify rejection
    await admin.req('/api/admin/teams', {
      method: 'POST',
      body: { action: 'update', teamId: teams[7].id, initialPurse: 10 }
    });
    const poorTeam = new ClientSession(srv.baseUrl);
    await poorTeam.req('/api/auth/team-login', {
      method: 'POST',
      body: { teamId: teams[7].id, pin: '1008' }
    });
    const poorBid = await poorTeam.req('/api/bids', {
      method: 'POST',
      body: { expectedBid: 0 }
    });
    assert.equal(poorBid.status, 409);
    assert.equal(poorBid.json.code, 'INSUFFICIENT_PURSE');

    // 11. Shared device switching on a single browser session
    const sharedDevice = new ClientSession(srv.baseUrl);
    await sharedDevice.req('/api/auth/team-login', {
      method: 'POST',
      body: { teamId: teams[8].id, pin: '1009' }
    });
    const sharedBid1 = await sharedDevice.req('/api/bids', { method: 'POST', body: { expectedBid: 0 } });
    assert.equal(sharedBid1.status, 200);
    assert.equal(sharedBid1.json.bid.teamId, teams[8].id);

    await sharedDevice.req('/api/auth/logout', { method: 'POST', body: {} });
    const afterLogout = await sharedDevice.req('/api/auth/me');
    assert.equal(afterLogout.json.authenticated, false);

    await sharedDevice.req('/api/auth/team-login', {
      method: 'POST',
      body: { teamId: teams[9].id, pin: '1010' }
    });
    const sharedBid2 = await sharedDevice.req('/api/bids', {
      method: 'POST',
      body: { expectedBid: sharedBid1.json.bid.amount }
    });
    assert.equal(sharedBid2.status, 200);
    assert.equal(sharedBid2.json.bid.teamId, teams[9].id);

    // 12. Immutability trigger on bids table
    await assert.rejects(async () => {
      await srv.db.run('DELETE FROM bids');
    }, /immutable|cannot be deleted/i);

    // 13. Data persistence across server restart
    sse.close();
    await srv.server.closeAll();
    srv = await startTestServer(dbPath);

    challenger.client.baseUrl = srv.baseUrl;
    const reconnectedState = await challenger.client.req('/api/state');
    assert.equal(reconnectedState.status, 200);
    assert.equal(reconnectedState.json.role, 'team');
    assert.equal(reconnectedState.json.myTeam.id, challenger.team.id);
    assert.equal(reconnectedState.json.myTeam.squadCount, 1);
    assert.equal(reconnectedState.json.auction.counts.sold, 1);
    assert.equal(reconnectedState.json.auction.counts.unsold, 1);

    // 14. Pause/Resume bidding & timer expiration does not auto-declare winner
    admin.baseUrl = srv.baseUrl;
    const t3 = new ClientSession(srv.baseUrl);
    await t3.req('/api/auth/team-login', { method: 'POST', body: { teamId: teams[2].id, pin: '1003' } });

    await admin.req('/api/admin/lifecycle', { method: 'POST', body: { action: 'pause_bidding' } });
    const pausedBid = await t3.req('/api/bids', { method: 'POST', body: { expectedBid: 0 } });
    assert.equal(pausedBid.status, 409);

    await admin.req('/api/admin/lifecycle', { method: 'POST', body: { action: 'resume_bidding' } });
    await admin.req('/api/admin/settings', { method: 'POST', body: { timerDurationSec: 1 } });
    await admin.req('/api/admin/timer', { method: 'POST', body: { action: 'reset' } });
    await admin.req('/api/admin/timer', { method: 'POST', body: { action: 'start' } });
    await new Promise((r) => setTimeout(r, 1100));

    const expiredState = await t3.req('/api/state');
    assert.equal(expiredState.json.timer.status, 'expired');
    assert.equal(expiredState.json.timer.remainingMs, 0);
    // Lot remains unresolved until admin decides
    assert.ok(expiredState.json.currentLot);
    assert.equal(expiredState.json.currentLot.status, 'open');

    // 15. Pin rotation revokes existing team session
    const pinRot = await admin.req('/api/admin/teams', {
      method: 'POST',
      body: { action: 'set_pin', teamId: teams[2].id, pin: '7777' }
    });
    assert.equal(pinRot.status, 200);
    assert.equal(pinRot.json.generatedPin, null); // custom pin never echoed back
    const revokedCheck = await t3.req('/api/auth/me');
    assert.equal(revokedCheck.json.authenticated, false);

    // 16. Team Sign Up flow, duplicate rejection, and login by new team name
    const signupClient = new ClientSession(srv.baseUrl);
    const badSignup = await signupClient.req('/api/auth/team-signup', {
      method: 'POST',
      body: { name: 'Team 1', pin: '2468', confirmPin: '2468' }
    });
    assert.equal(badSignup.status, 409);
    assert.equal(badSignup.json.code, 'DUPLICATE_TEAM');

    const mismatchSignup = await signupClient.req('/api/auth/team-signup', {
      method: 'POST',
      body: { name: 'Mumbai Mavericks', pin: '2468', confirmPin: '1111' }
    });
    assert.equal(mismatchSignup.status, 400);
    assert.equal(mismatchSignup.json.code, 'PIN_MISMATCH');

    const goodSignup = await signupClient.req('/api/auth/team-signup', {
      method: 'POST',
      body: { name: 'Mumbai Mavericks', shortCode: 'MM', pin: '2468', confirmPin: '2468', colorIndex: 3 }
    });
    assert.equal(goodSignup.status, 201);
    assert.equal(goodSignup.json.teamName, 'Mumbai Mavericks');

    const suState = await signupClient.req('/api/state');
    assert.equal(suState.json.role, 'team');
    assert.equal(suState.json.myTeam.name, 'Mumbai Mavericks');

    await signupClient.req('/api/auth/logout', { method: 'POST', body: {} });
    const reLogin = await signupClient.req('/api/auth/team-login', {
      method: 'POST',
      body: { teamName: 'mumbai mavericks', pin: '2468' }
    });
    assert.equal(reLogin.status, 200);
    assert.equal(reLogin.json.teamName, 'Mumbai Mavericks');

    // 17. Reset auction creates fresh round while preserving historical bids in DB
    const totalBidsBefore = Number((await srv.db.get('SELECT COUNT(*) AS cnt FROM bids')).cnt);
    assert.ok(totalBidsBefore >= 4);
    const resetRes = await admin.req('/api/admin/reset-auction', { method: 'POST', body: {} });
    assert.equal(resetRes.status, 200);
    assert.equal(resetRes.json.state.auction.counts.sold, 0);
    const totalBidsAfter = Number((await srv.db.get('SELECT COUNT(*) AS cnt FROM bids')).cnt);
    assert.equal(totalBidsAfter, totalBidsBefore);
  } finally {
    await srv.server.closeAll();
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  }
});

test('Vercel serverless handler mode works cleanly for health, teams, signup, and login', async () => {
  const db = await openDatabase(':memory:');
  const { handleRequest } = createAppHandler({ getDb: async () => db, isServerless: true });
  const srv = http.createServer(handleRequest);
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${srv.address().port}`;
  try {
    const client = new ClientSession(baseUrl);
    const health = await client.req('/api/health');
    assert.equal(health.status, 200);
    assert.equal(health.json.mode, 'vercel');
    assert.equal(health.json.ok, true);

    const su = await client.req('/api/auth/team-signup', {
      method: 'POST',
      body: { name: 'Vercel Strikers', pin: '4321', confirmPin: '4321' }
    });
    assert.equal(su.status, 201);
    const st = await client.req('/api/state');
    assert.equal(st.status, 200);
    assert.equal(st.json.myTeam.name, 'Vercel Strikers');

    // Also verify Vercel rewrite path resolution (?__path=...)
    const rwHealth = await client.req('/api/server?__path=health');
    assert.equal(rwHealth.status, 200);
    assert.equal(rwHealth.json.ok, true);
    const rwState = await client.req('/api/server?__path=state');
    assert.equal(rwState.status, 200);
    assert.equal(rwState.json.myTeam.name, 'Vercel Strikers');
  } finally {
    srv.close();
    await db.close();
  }
});

test('Default seeded team PIN is 1234 and default admin PIN is 12345678 when env overrides are unset', async () => {
  const prevSeq = process.env.SEED_TEAM_PINS;
  const prevAdmin = process.env.ADMIN_PIN;
  delete process.env.SEED_TEAM_PINS;
  delete process.env.ADMIN_PIN;
  const db = await openDatabase(':memory:');
  const { handleRequest } = createAppHandler({ getDb: async () => db, isServerless: true });
  const srv = http.createServer(handleRequest);
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${srv.address().port}`;
  try {
    const client = new ClientSession(baseUrl);
    const adminLogin = await client.req('/api/auth/admin-login', {
      method: 'POST',
      body: { pin: '12345678' }
    });
    assert.equal(adminLogin.status, 200);
    assert.equal(adminLogin.json.role, 'admin');

    const teamsRes = await client.req('/api/teams');
    assert.equal(teamsRes.status, 200);
    for (const t of teamsRes.json.teams) {
      const login = await client.req('/api/auth/team-login', {
        method: 'POST',
        body: { teamId: t.id, pin: '1234' }
      });
      assert.equal(login.status, 200);
      assert.equal(login.json.teamId, t.id);
    }
  } finally {
    if (prevSeq !== undefined) process.env.SEED_TEAM_PINS = prevSeq;
    if (prevAdmin !== undefined) process.env.ADMIN_PIN = prevAdmin;
    srv.close();
    await db.close();
  }
});
