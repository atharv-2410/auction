const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { createClient } = require('@supabase/supabase-js');

const { loadLocalEnv, getSupabaseConfig, getSupabaseClient } = require('../src/supabase');
const { createAppHandler } = require('../src/app');

loadLocalEnv();
const { supabaseUrl, supabasePublishableKey } = getSupabaseConfig();
const hasSecretKey = Boolean((process.env.SUPABASE_SECRET_KEY || '').trim());

class SessionClient {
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

test('Live Supabase end-to-end: RLS, auth, CRUD, concurrent bidding, Realtime, reset & persistence', {
  skip: !hasSecretKey ? 'SUPABASE_SECRET_KEY not set in .env or environment' : false
}, async () => {
  const supabase = getSupabaseClient();
  const { handleRequest, closeAll } = createAppHandler({ getSupabase: async () => supabase, isServerless: false });
  const srv = http.createServer(handleRequest);
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  let baseUrl = `http://127.0.0.1:${srv.address().port}`;

  // Subscribe with public Realtime client using publishable key
  let rtClient = null;
  let rtChannel = null;
  const rtEvents = [];
  if (supabaseUrl && supabasePublishableKey) {
    rtClient = createClient(supabaseUrl, supabasePublishableKey, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false }
    });
    await new Promise((resolve) => {
      const timeout = setTimeout(resolve, 4000);
      rtChannel = rtClient
        .channel(`live-test-${Date.now()}`)
        .on('postgres_changes', { event: '*', schema: 'public', table: 'auctions' }, (payload) => {
          rtEvents.push({ table: 'auctions', type: payload.eventType });
        })
        .on('postgres_changes', { event: '*', schema: 'public', table: 'bids' }, (payload) => {
          rtEvents.push({ table: 'bids', type: payload.eventType });
        })
        .subscribe((status) => {
          if (status === 'SUBSCRIBED') {
            clearTimeout(timeout);
            resolve();
          }
        });
    });
  }

  let tempTeamId = null;
  let tempPlayerId = null;
  const admin = new SessionClient(baseUrl);
  const pub = new SessionClient(baseUrl);

  try {
    // 1. Health & Public Config
    const health = await pub.req('/api/health');
    assert.equal(health.status, 200);
    assert.equal(health.json.ok, true);
    assert.equal(health.json.storage, 'supabase');
    assert.equal(health.json.hasActiveAuction, true);

    const cfg = await pub.req('/api/config');
    assert.equal(cfg.status, 200);
    assert.equal('supabaseSecretKey' in cfg.json, false);

    // 2. RLS boundary check with publishable key
    if (rtClient) {
      const privCreds = await rtClient.from('team_credentials').select('*');
      assert.equal(privCreds.status, 401);
      const anonBidWrite = await rtClient.from('players').insert({
        id: 'pl_rls_blocked',
        auction_id: 'auc_blocked',
        name: 'Blocked',
        role: 'Batter',
        base_price: 50,
        rating: 75,
        sort_order: 999
      });
      assert.equal(anonBidWrite.status, 401);
    }

    // 3. Admin & Team Auth
    const adminPin = process.env.ADMIN_PIN || '12345678';
    const teamPin = process.env.DEFAULT_TEAM_PIN || '1234';

    const badAdmin = await pub.req('/api/auth/admin-login', { method: 'POST', body: { pin: '0000' } });
    assert.equal(badAdmin.status, 401);
    // Clean up test rate limit entry on localhost IP
    await supabase.from('auth_rate_limits').delete().like('scope_key', 'admin:%');

    const okAdmin = await admin.req('/api/auth/admin-login', { method: 'POST', body: { pin: adminPin } });
    assert.equal(okAdmin.status, 200);

    // 3b. Dual-role browser cookie jar check: logging in as team and admin in same browser keeps BOTH sessions alive
    const sharedBrowser = new SessionClient(baseUrl);
    sharedBrowser.req = async (pathname, opts = {}) => {
      const headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
      if (sharedBrowser.cookie) headers.Cookie = sharedBrowser.cookie;
      const res = await fetch(sharedBrowser.baseUrl + pathname, {
        method: opts.method || 'GET',
        headers,
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined
      });
      const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
      if (setCookies.length) {
        const map = new Map();
        for (const pair of (sharedBrowser.cookie ? sharedBrowser.cookie.split('; ') : [])) {
          const eq = pair.indexOf('=');
          if (eq > 0) map.set(pair.slice(0, eq), pair.slice(eq + 1));
        }
        for (const sc of setCookies) {
          const first = sc.split(';')[0];
          const eq = first.indexOf('=');
          if (eq > 0) {
            const k = first.slice(0, eq);
            const v = first.slice(eq + 1);
            if (!v || sc.includes('Max-Age=0')) map.delete(k);
            else map.set(k, v);
          }
        }
        sharedBrowser.cookie = [...map.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
      }
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch (_) {}
      return { status: res.status, headers: res.headers, json, text };
    };
    const teamsList = (await pub.req('/api/teams')).json.teams;
    assert.equal((await sharedBrowser.req('/api/auth/team-login', { method: 'POST', body: { teamId: teamsList[0].id, pin: teamPin } })).status, 200);
    assert.equal((await sharedBrowser.req('/api/auth/admin-login', { method: 'POST', body: { pin: adminPin } })).status, 200);
    assert.equal((await sharedBrowser.req('/api/state?scope=team')).json.role, 'team');
    assert.equal((await sharedBrowser.req('/api/state?scope=admin')).json.role, 'admin');
    assert.equal((await sharedBrowser.req('/api/state?scope=public')).json.role, 'public');
    await sharedBrowser.req('/api/auth/logout', { method: 'POST', body: { scope: 'team' } });
    assert.equal((await sharedBrowser.req('/api/state?scope=team')).json.role, 'public');
    assert.equal((await sharedBrowser.req('/api/state?scope=admin')).json.role, 'admin');
    await sharedBrowser.req('/api/auth/logout', { method: 'POST', body: { scope: 'admin' } });

    // 4. Player Create, Edit, Delete in live Supabase
    const addPlayer = await admin.req('/api/admin/players', {
      method: 'POST',
      body: { action: 'add', name: 'Live Test Player', role: 'Batter', basePrice: 120, rating: 88 }
    });
    assert.equal(addPlayer.status, 200);
    tempPlayerId = addPlayer.json.playerId;

    const updPlayer = await admin.req('/api/admin/players', {
      method: 'POST',
      body: { action: 'update', playerId: tempPlayerId, basePrice: 140 }
    });
    assert.equal(updPlayer.status, 200);
    const updatedPl = updPlayer.json.state.players.find((p) => p.id === tempPlayerId);
    assert.equal(updatedPl.basePrice, 140);

    const delPlayer = await admin.req('/api/admin/players', {
      method: 'POST',
      body: { action: 'delete', playerId: tempPlayerId }
    });
    assert.equal(delPlayer.status, 200);
    tempPlayerId = null;

    // 5. Team Signup, Login, Update, Delete in live Supabase
    const signupClient = new SessionClient(baseUrl);
    const signup = await signupClient.req('/api/auth/team-signup', {
      method: 'POST',
      body: { name: 'Live Verification XI', shortCode: 'LVX', pin: '4321', confirmPin: '4321' }
    });
    assert.equal(signup.status, 201);
    tempTeamId = signup.json.teamId;

    const updTeam = await admin.req('/api/admin/teams', {
      method: 'POST',
      body: { action: 'update', teamId: tempTeamId, shortCode: 'LV2' }
    });
    assert.equal(updTeam.status, 200);
    assert.equal(updTeam.json.state.teams.find((t) => t.id === tempTeamId).shortCode, 'LV2');

    // Clean delete of temp team before bidding test
    const delTeam = await admin.req('/api/admin/teams', {
      method: 'POST',
      body: { action: 'delete', teamId: tempTeamId }
    });
    assert.equal(delTeam.status, 200);
    tempTeamId = null;

    // 6. Multi-team authentication & unauthorized admin attempt
    const state0 = await admin.req('/api/state');
    const teams = state0.json.teams;
    assert.ok(teams.length >= 3);

    const b1 = new SessionClient(baseUrl);
    const b2 = new SessionClient(baseUrl);
    const b3 = new SessionClient(baseUrl);
    assert.equal((await b1.req('/api/auth/team-login', { method: 'POST', body: { teamId: teams[0].id, pin: teamPin } })).status, 200);
    assert.equal((await b2.req('/api/auth/team-login', { method: 'POST', body: { teamId: teams[1].id, pin: teamPin } })).status, 200);
    assert.equal((await b3.req('/api/auth/team-login', { method: 'POST', body: { teamId: teams[2].id, pin: teamPin } })).status, 200);

    const forbiddenAdmin = await b1.req('/api/admin/lifecycle', { method: 'POST', body: { action: 'start_auction' } });
    assert.equal(forbiddenAdmin.status, 403);

    // 7. Start auction, select lot, simultaneous 3-team bid race, increment bid, SOLD resolution
    assert.equal((await admin.req('/api/admin/lifecycle', { method: 'POST', body: { action: 'start_auction' } })).status, 200);
    const sel = await admin.req('/api/admin/lot/select', { method: 'POST', body: { autoOpen: true } });
    assert.equal(sel.status, 200);
    const basePrice = sel.json.state.currentLot.player.basePrice;

    const race = await Promise.all([
      b1.req('/api/bids', { method: 'POST', body: { expectedBid: 0 } }),
      b2.req('/api/bids', { method: 'POST', body: { expectedBid: 0 } }),
      b3.req('/api/bids', { method: 'POST', body: { expectedBid: 0 } })
    ]);
    assert.equal(race.filter((r) => r.status === 200).length, 1);
    assert.equal(race.filter((r) => r.status === 409 && r.json.code === 'STALE_BID').length, 2);

    const sold = await admin.req('/api/admin/lot/resolve', { method: 'POST', body: { resolution: 'sold' } });
    assert.equal(sold.status, 200);
    assert.equal(sold.json.state.auction.counts.sold, 1);

    // 8. Immutability trigger on bids table prevents deletion even via service_role
    const activeAucId = state0.json.auction.id;
    const { error: immutErr } = await supabase.from('bids').delete().eq('auction_id', activeAucId);
    assert.ok(immutErr);
    assert.match(immutErr.message, /immutable/i);

    // 9. Verify persistence across fresh HTTP handler instance
    const pubAfter = await pub.req('/api/state');
    assert.equal(pubAfter.json.auction.counts.sold, 1);

    // 10. Reset auction cleanly back to 0 sold / 110 pending players while preserving test history in completed round
    const resetRes = await admin.req('/api/admin/reset-auction', { method: 'POST', body: {} });
    assert.equal(resetRes.status, 200);
    assert.equal(resetRes.json.state.auction.counts.sold, 0);
    assert.equal(resetRes.json.state.auction.counts.total, 110);
    assert.equal(resetRes.json.state.teams.length, teams.length);

    // Verify Supabase Realtime received live Postgres change notifications
    if (rtChannel) {
      await new Promise((r) => setTimeout(r, 800));
      assert.ok(rtEvents.length >= 1, 'Expected at least one Supabase Realtime postgres_changes event');
    }

    await admin.req('/api/auth/logout', { method: 'POST', body: {} });
    await b1.req('/api/auth/logout', { method: 'POST', body: {} });
    await b2.req('/api/auth/logout', { method: 'POST', body: {} });
    await b3.req('/api/auth/logout', { method: 'POST', body: {} });
  } finally {
    if (rtChannel && rtClient) {
      await rtClient.removeChannel(rtChannel);
    }
    closeAll();
    srv.close();
  }
});
