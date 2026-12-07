const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const { createAppServer } = require('../server');
const { createAppHandler } = require('../src/app');
const { DEFAULT_PLAYERS } = require('../src/default-pool');
const { uid, hashPin } = require('../src/auth');

function createMockSupabase(options = {}) {
  const adminPin = options.adminPin || '12345678';
  const teamPin = options.teamPin || '1234';
  const now = Date.now();
  const auctionId = uid('auc_');

  const tables = {
    profiles: [{ id: 'prof_adm_1', role: 'admin', display_name: 'admin', team_id: null, avatar_url: '', created_at: now, updated_at: now }],
    auctions: [{
      id: auctionId,
      title: 'Player Auction Desk',
      is_active: true,
      status: 'setup',
      bidding_status: 'idle',
      timer_remaining_ms: 30000,
      timer_started_at: null,
      timer_status: 'idle',
      current_lot_id: null,
      created_at: now,
      updated_at: now
    }],
    auction_settings: [{
      auction_id: auctionId,
      cur: '₹',
      unit: 'Lakh',
      purse: 10000,
      max_squad: 6,
      increment: 25,
      default_base: 50,
      default_rating: 75,
      order_mode: 'listed',
      formation_json: null,
      timer_duration_sec: 30,
      updated_at: now
    }],
    admin_accounts: [{ id: 'adm_1', username: 'admin', pin_hash: hashPin(adminPin), profile_id: 'prof_adm_1', created_at: now }],
    teams: [],
    team_credentials: [],
    players: [],
    auction_sessions: [],
    bids: [],
    transactions: [],
    audit_logs: [],
    auth_sessions: [],
    auth_rate_limits: []
  };

  for (let i = 0; i < 10; i++) {
    const tId = uid('tm_');
    const pId = `prof_${tId}`;
    const name = `Team ${i + 1}`;
    tables.profiles.push({ id: pId, role: 'bidder', display_name: name, team_id: tId, avatar_url: '', created_at: now, updated_at: now });
    tables.teams.push({
      id: tId,
      auction_id: auctionId,
      name,
      short_code: `T${i + 1}`,
      color_index: i,
      logo_url: '',
      initial_purse: 10000,
      sort_order: i,
      profile_id: pId,
      created_at: now
    });
    tables.team_credentials.push({ team_id: tId, pin_hash: hashPin(teamPin), pin_updated_at: now });
  }

  DEFAULT_PLAYERS.forEach((p, idx) => {
    tables.players.push({
      id: uid('pl_'),
      auction_id: auctionId,
      name: p[0],
      role: p[1],
      base_price: p[2],
      rating: p[3],
      image_url: '',
      status: 'pending',
      sort_order: idx
    });
  });

  function cloneRow(r) {
    return r == null ? r : structuredClone(r);
  }

  function resolveJoin(tableName, row) {
    const out = cloneRow(row);
    if (tableName === 'teams') {
      out.auctions = cloneRow(tables.auctions.find((a) => a.id === row.auction_id) || null);
      out.team_credentials = cloneRow(tables.team_credentials.find((c) => c.team_id === row.id) || null);
    }
    if (tableName === 'bids') {
      out.auction_sessions = cloneRow(tables.auction_sessions.find((s) => s.id === row.session_id) || null);
    }
    return out;
  }

  function matchFilters(tableName, row, filters) {
    const joined = resolveJoin(tableName, row);
    for (const f of filters) {
      const parts = f.col.split('.');
      let cur = joined;
      for (const k of parts) cur = cur ? cur[k] : undefined;
      if (f.op === 'eq' && cur !== f.val) return false;
      if (f.op === 'neq' && cur === f.val) return false;
      if (f.op === 'gt' && !(Number(cur) > Number(f.val))) return false;
      if (f.op === 'in' && !f.val.includes(cur)) return false;
    }
    return true;
  }

  function from(tableName) {
    const state = {
      op: 'select',
      selectCols: '*',
      selectOpts: {},
      filters: [],
      orders: [],
      limitN: null,
      singleMode: null,
      payload: null,
      onConflict: null
    };

    const exec = async () => {
      const arr = tables[tableName];
      if (!arr) return { data: null, error: { message: `Unknown table ${tableName}` } };

      if (state.op === 'insert') {
        const items = Array.isArray(state.payload) ? state.payload : [state.payload];
        const inserted = items.map((x) => cloneRow(x));
        arr.push(...inserted);
        return { data: state.singleMode ? inserted[0] : inserted, error: null };
      }

      if (state.op === 'upsert') {
        const items = Array.isArray(state.payload) ? state.payload : [state.payload];
        const keyCol = state.onConflict || 'id';
        for (const item of items) {
          const idx = arr.findIndex((r) => r[keyCol] === item[keyCol]);
          if (idx >= 0) arr[idx] = { ...arr[idx], ...cloneRow(item) };
          else arr.push(cloneRow(item));
        }
        return { data: items, error: null };
      }

      if (state.op === 'update') {
        const updated = [];
        for (const r of arr) {
          if (matchFilters(tableName, r, state.filters)) {
            Object.assign(r, cloneRow(state.payload));
            updated.push(cloneRow(r));
          }
        }
        return { data: updated, error: null };
      }

      if (state.op === 'delete') {
        const kept = [];
        const deleted = [];
        for (const r of arr) {
          if (matchFilters(tableName, r, state.filters)) deleted.push(cloneRow(r));
          else kept.push(r);
        }
        tables[tableName] = kept;
        return { data: deleted, error: null };
      }

      let rows = arr.filter((r) => matchFilters(tableName, r, state.filters)).map((r) => resolveJoin(tableName, r));
      if (state.orders.length) {
        rows.sort((a, b) => {
          for (const o of state.orders) {
            const va = a[o.col];
            const vb = b[o.col];
            if (va === vb) continue;
            if (va == null) return o.asc ? -1 : 1;
            if (vb == null) return o.asc ? 1 : -1;
            return (va < vb ? -1 : 1) * (o.asc ? 1 : -1);
          }
          return 0;
        });
      }
      if (state.limitN != null) rows = rows.slice(0, state.limitN);
      if (state.selectOpts.head) {
        return { data: null, count: rows.length, error: null };
      }
      if (state.singleMode === 'maybeSingle') {
        return { data: rows[0] || null, error: null };
      }
      return { data: rows, count: rows.length, error: null };
    };

    const builder = {
      select(cols = '*', opts = {}) {
        state.selectCols = cols;
        state.selectOpts = opts;
        return builder;
      },
      insert(payload) {
        state.op = 'insert';
        state.payload = payload;
        return builder;
      },
      update(payload) {
        state.op = 'update';
        state.payload = payload;
        return builder;
      },
      upsert(payload, opts = {}) {
        state.op = 'upsert';
        state.payload = payload;
        state.onConflict = opts.onConflict || null;
        return builder;
      },
      delete() {
        state.op = 'delete';
        return builder;
      },
      eq(col, val) { state.filters.push({ op: 'eq', col, val }); return builder; },
      neq(col, val) { state.filters.push({ op: 'neq', col, val }); return builder; },
      gt(col, val) { state.filters.push({ op: 'gt', col, val }); return builder; },
      in(col, val) { state.filters.push({ op: 'in', col, val }); return builder; },
      order(col, opts = {}) { state.orders.push({ col, asc: opts.ascending !== false }); return builder; },
      limit(n) { state.limitN = n; return builder; },
      maybeSingle() { state.singleMode = 'maybeSingle'; return builder; },
      then(resolve, reject) { return exec().then(resolve, reject); }
    };
    return builder;
  }

  function rpcErr(code, message) {
    return { data: null, error: { message: `${code}: ${message}` } };
  }

  async function rpc(name, p) {
    const active = tables.auctions.find((a) => a.is_active);
    if (!active) return rpcErr('NO_AUCTION', 'No active auction found');
    const settings = tables.auction_settings.find((s) => s.auction_id === active.id);

    if (name === 'lifecycle_atomic') {
      const nowMs = p.p_now;
      if (p.p_action === 'start_auction') {
        active.status = 'live';
        active.updated_at = nowMs;
      } else if (p.p_action === 'pause_auction') {
        if (active.timer_status === 'running' && active.timer_started_at != null) {
          active.timer_remaining_ms = Math.max(0, active.timer_remaining_ms - (nowMs - active.timer_started_at));
          active.timer_status = active.timer_remaining_ms === 0 ? 'expired' : 'paused';
          active.timer_started_at = null;
        }
        active.status = 'paused';
        if (active.bidding_status === 'open') active.bidding_status = 'paused';
        active.updated_at = nowMs;
      } else if (p.p_action === 'resume_auction') {
        active.status = 'live';
        active.updated_at = nowMs;
      } else if (p.p_action === 'start_bidding' || p.p_action === 'resume_bidding') {
        if (!active.current_lot_id) return rpcErr('NO_PLAYER', 'No active player');
        active.status = 'live';
        active.bidding_status = 'open';
        active.updated_at = nowMs;
        const lot = tables.auction_sessions.find((l) => l.id === active.current_lot_id);
        if (lot) lot.status = 'open';
      } else if (p.p_action === 'pause_bidding') {
        if (!active.current_lot_id) return rpcErr('NO_PLAYER', 'No active player');
        active.bidding_status = 'paused';
        active.updated_at = nowMs;
        const lot = tables.auction_sessions.find((l) => l.id === active.current_lot_id);
        if (lot) lot.status = 'paused';
      } else if (p.p_action === 'close_bidding') {
        if (!active.current_lot_id) return rpcErr('NO_PLAYER', 'No active player');
        active.bidding_status = 'closed';
        active.updated_at = nowMs;
        const lot = tables.auction_sessions.find((l) => l.id === active.current_lot_id);
        if (lot) lot.status = 'closed';
      } else {
        return rpcErr('UNKNOWN_ACTION', 'Unknown lifecycle action');
      }
      tables.audit_logs.push({ id: p.p_event_id, auction_id: active.id, event_type: 'lifecycle', actor_role: 'admin', message: p.p_action, meta_json: null, created_at: nowMs });
      return { data: { ok: true }, error: null };
    }

    if (name === 'select_lot_atomic') {
      if (active.current_lot_id) {
        const cur = tables.auction_sessions.find((l) => l.id === active.current_lot_id);
        if (cur && !['sold', 'unsold', 'skipped'].includes(cur.status)) return rpcErr('LOT_ACTIVE', 'Resolve current player first');
      }
      let chosen = null;
      if (p.p_player_id) {
        chosen = tables.players.find((pl) => pl.id === p.p_player_id && pl.auction_id === active.id);
        if (!chosen) return rpcErr('PLAYER_NOT_FOUND', 'Player not found');
        if (chosen.status === 'sold') return rpcErr('ALREADY_SOLD', 'Player is already sold');
      } else {
        chosen = tables.players.filter((pl) => pl.auction_id === active.id && pl.status === 'pending').sort((a, b) => a.sort_order - b.sort_order)[0];
        if (!chosen) return rpcErr('POOL_EMPTY', 'No pending players left');
      }
      chosen.status = 'active';
      const lotCount = tables.auction_sessions.filter((l) => l.auction_id === active.id).length;
      tables.auction_sessions.push({
        id: p.p_lot_id,
        auction_id: active.id,
        player_id: chosen.id,
        lot_number: lotCount + 1,
        status: p.p_auto_open ? 'open' : 'ready',
        current_bid: 0,
        highest_team_id: null,
        opened_at: p.p_now,
        closed_at: null
      });
      active.current_lot_id = p.p_lot_id;
      active.bidding_status = p.p_auto_open ? 'open' : 'idle';
      if (p.p_auto_open) active.status = 'live';
      active.timer_remaining_ms = settings.timer_duration_sec * 1000;
      active.timer_started_at = null;
      active.timer_status = 'idle';
      active.updated_at = p.p_now;
      tables.audit_logs.push({ id: p.p_event_id, auction_id: active.id, event_type: 'lot', actor_role: 'admin', message: `On the block: ${chosen.name}`, meta_json: { lotId: p.p_lot_id }, created_at: p.p_now });
      return { data: { lotId: p.p_lot_id, playerId: chosen.id }, error: null };
    }

    if (name === 'place_bid_atomic') {
      if (active.status !== 'live') return rpcErr('AUCTION_NOT_LIVE', 'Auction is not live');
      if (active.bidding_status !== 'open' || !active.current_lot_id) return rpcErr('BIDDING_CLOSED', 'Bidding is closed');
      const lot = tables.auction_sessions.find((l) => l.id === active.current_lot_id);
      if (!lot || lot.status !== 'open') return rpcErr('LOT_NOT_OPEN', 'Lot not open');
      const team = tables.teams.find((t) => t.id === p.p_team_id && t.auction_id === active.id);
      if (!team) return rpcErr('INVALID_TEAM', 'Invalid team');
      const player = tables.players.find((pl) => pl.id === lot.player_id);
      if (p.p_expected_bid != null && Number(p.p_expected_bid) !== Number(lot.current_bid)) {
        return rpcErr('STALE_BID', 'A competing bid was accepted first');
      }
      if (lot.highest_team_id === team.id) return rpcErr('ALREADY_HIGHEST', 'Your team already leads');
      const nextAmount = lot.highest_team_id ? Number(lot.current_bid) + Number(settings.increment) : Number(player.base_price);
      const txs = tables.transactions.filter((tx) => tx.auction_id === active.id && tx.team_id === team.id);
      if (txs.length >= settings.max_squad) return rpcErr('SQUAD_FULL', 'Squad full');
      const spent = txs.reduce((a, b) => a + Number(b.price), 0);
      if (team.initial_purse - spent < nextAmount) return rpcErr('INSUFFICIENT_PURSE', 'Insufficient purse');

      tables.bids.push({ id: p.p_bid_id, auction_id: active.id, session_id: lot.id, player_id: player.id, team_id: team.id, amount: nextAmount, created_at: p.p_now });
      lot.current_bid = nextAmount;
      lot.highest_team_id = team.id;
      active.updated_at = p.p_now;
      tables.audit_logs.push({ id: p.p_event_id, auction_id: active.id, event_type: 'bid', actor_role: 'bidder', message: `${team.name} bid ${nextAmount}`, meta_json: null, created_at: p.p_now });
      return { data: { bidId: p.p_bid_id, amount: nextAmount, teamId: team.id, teamName: team.name, playerId: player.id }, error: null };
    }

    if (name === 'resolve_lot_atomic') {
      if (!active.current_lot_id) return rpcErr('NO_ACTIVE_LOT', 'No active lot');
      const lot = tables.auction_sessions.find((l) => l.id === active.current_lot_id);
      const player = tables.players.find((pl) => pl.id === lot.player_id);
      if (p.p_resolution === 'sold') {
        if (!lot.highest_team_id || lot.current_bid <= 0) return rpcErr('NO_BIDS', 'No bids');
        const team = tables.teams.find((t) => t.id === lot.highest_team_id);
        tables.transactions.push({ id: p.p_purchase_id, auction_id: active.id, session_id: lot.id, player_id: player.id, team_id: team.id, price: lot.current_bid, purchased_at: p.p_now });
        player.status = 'sold';
        lot.status = 'sold';
      } else if (p.p_resolution === 'unsold' || p.p_resolution === 'skipped') {
        player.status = p.p_resolution;
        lot.status = p.p_resolution;
      } else {
        return rpcErr('INVALID_RESOLUTION', 'Invalid resolution');
      }
      lot.closed_at = p.p_now;
      active.current_lot_id = null;
      active.bidding_status = 'idle';
      active.timer_remaining_ms = settings.timer_duration_sec * 1000;
      active.timer_started_at = null;
      active.timer_status = 'idle';
      active.updated_at = p.p_now;
      tables.audit_logs.push({ id: p.p_event_id, auction_id: active.id, event_type: p.p_resolution, actor_role: 'admin', message: p.p_resolution, meta_json: null, created_at: p.p_now });
      return { data: { ok: true, resolution: p.p_resolution }, error: null };
    }

    if (name === 'timer_action_atomic') {
      if (p.p_action === 'configure') {
        settings.timer_duration_sec = Math.max(1, Math.min(600, p.p_duration_sec || 30));
        if (active.timer_status === 'idle') active.timer_remaining_ms = settings.timer_duration_sec * 1000;
      } else if (p.p_action === 'start') {
        active.timer_remaining_ms = active.timer_status === 'paused' && active.timer_remaining_ms > 0 ? active.timer_remaining_ms : settings.timer_duration_sec * 1000;
        active.timer_started_at = p.p_now;
        active.timer_status = 'running';
      } else if (p.p_action === 'pause') {
        if (active.timer_status === 'running' && active.timer_started_at != null) {
          active.timer_remaining_ms = Math.max(0, active.timer_remaining_ms - (p.p_now - active.timer_started_at));
          active.timer_status = active.timer_remaining_ms === 0 ? 'expired' : 'paused';
          active.timer_started_at = null;
        }
      } else if (p.p_action === 'resume') {
        if (active.timer_status !== 'paused' || active.timer_remaining_ms <= 0) return rpcErr('TIMER_NOT_PAUSED', 'Not paused');
        active.timer_started_at = p.p_now;
        active.timer_status = 'running';
      } else if (p.p_action === 'reset') {
        active.timer_remaining_ms = settings.timer_duration_sec * 1000;
        active.timer_started_at = null;
        active.timer_status = 'idle';
      }
      active.updated_at = p.p_now;
      return { data: { ok: true }, error: null };
    }

    if (name === 'update_settings_atomic') {
      if (p.p_purse != null && p.p_purse !== settings.purse) {
        tables.teams.filter((t) => t.auction_id === active.id).forEach((t) => { t.initial_purse = p.p_purse; });
      }
      if (p.p_title != null && p.p_title.trim()) active.title = p.p_title.trim();
      if (p.p_purse != null) settings.purse = p.p_purse;
      if (p.p_max_squad != null) settings.max_squad = p.p_max_squad;
      if (p.p_increment != null) settings.increment = p.p_increment;
      if (p.p_timer_duration_sec != null) {
        settings.timer_duration_sec = p.p_timer_duration_sec;
        if (active.timer_status === 'idle') active.timer_remaining_ms = settings.timer_duration_sec * 1000;
      }
      active.updated_at = p.p_now;
      return { data: { ok: true }, error: null };
    }

    if (name === 'create_team_atomic') {
      const existing = tables.teams.filter((t) => t.auction_id === active.id);
      if (existing.length >= 20) return rpcErr('MAX_TEAMS', 'Maximum 20 teams supported');
      if (existing.some((t) => t.name.toLowerCase() === p.p_name.toLowerCase())) return rpcErr('DUPLICATE_TEAM', 'A team with this name already exists');
      const code = p.p_short_code || `T${existing.length + 1}`;
      const color = Math.abs(p.p_color_index != null ? p.p_color_index : existing.length) % 12;
      tables.profiles.push({ id: p.p_profile_id, role: 'bidder', display_name: p.p_name, team_id: p.p_team_id, avatar_url: '', created_at: p.p_now, updated_at: p.p_now });
      tables.teams.push({
        id: p.p_team_id,
        auction_id: active.id,
        name: p.p_name,
        short_code: code,
        color_index: color,
        logo_url: '',
        initial_purse: p.p_initial_purse || settings.purse,
        sort_order: existing.length,
        profile_id: p.p_profile_id,
        created_at: p.p_now
      });
      tables.team_credentials.push({ team_id: p.p_team_id, pin_hash: p.p_pin_hash, pin_updated_at: p.p_now });
      active.updated_at = p.p_now;
      return { data: { teamId: p.p_team_id, teamName: p.p_name, shortCode: code, colorIndex: color }, error: null };
    }

    if (name === 'reset_auction_atomic') {
      active.is_active = false;
      active.status = 'completed';
      active.bidding_status = 'closed';
      const nextAuc = {
        id: p.p_new_auction_id,
        title: active.title,
        is_active: true,
        status: 'setup',
        bidding_status: 'idle',
        timer_remaining_ms: settings.timer_duration_sec * 1000,
        timer_started_at: null,
        timer_status: 'idle',
        current_lot_id: null,
        created_at: p.p_now,
        updated_at: p.p_now
      };
      tables.auctions.push(nextAuc);
      tables.auction_settings.push({ ...settings, auction_id: p.p_new_auction_id, updated_at: p.p_now });
      tables.teams.filter((t) => t.auction_id === active.id).forEach((t) => {
        const nt = uid('tm_');
        const np = `prof_${nt}`;
        const cred = tables.team_credentials.find((c) => c.team_id === t.id);
        tables.profiles.push({ id: np, role: 'bidder', display_name: t.name, team_id: nt, avatar_url: t.logo_url, created_at: p.p_now, updated_at: p.p_now });
        tables.teams.push({ ...t, id: nt, auction_id: p.p_new_auction_id, profile_id: np, created_at: p.p_now });
        tables.team_credentials.push({ team_id: nt, pin_hash: cred.pin_hash, pin_updated_at: cred.pin_updated_at });
      });
      tables.auth_sessions.filter((s) => s.role === 'team').forEach((s) => { s.revoked = true; });
      tables.players.filter((pl) => pl.auction_id === active.id).forEach((pl) => {
        tables.players.push({ ...pl, id: uid('pl_'), auction_id: p.p_new_auction_id, status: 'pending' });
      });
      return { data: { newAuctionId: p.p_new_auction_id }, error: null };
    }

    return rpcErr('UNKNOWN_RPC', `Unknown RPC ${name}`);
  }

  return { from, rpc, _tables: tables };
}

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

async function startTestServer(supabase) {
  const ctx = await createAppServer({ supabase });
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

test('Full multi-team auction flow: auth, rate limits, 5-team concurrency, budget/squad limits, SSE, reset', async () => {
  const mockSb = createMockSupabase();
  let srv = await startTestServer(mockSb);

  try {
    const pub = new ClientSession(srv.baseUrl);
    const admin = new ClientSession(srv.baseUrl);
    const sse = await openSse(srv.baseUrl);

    // 1. /api/config never leaks secret key
    const cfgRes = await pub.req('/api/config');
    assert.equal(cfgRes.status, 200);
    assert.equal('supabaseSecretKey' in cfgRes.json, false);

    // 2. Public teams list exposes no PINs or hashes
    const teamsRes = await pub.req('/api/teams');
    assert.equal(teamsRes.status, 200);
    assert.equal(teamsRes.json.teams.length, 10);
    assert.equal(JSON.stringify(teamsRes.json).includes('pin_hash'), false);

    const teams = teamsRes.json.teams;

    // 3. Wrong PIN rejection & rate limiting after 5 failures
    for (let i = 0; i < 5; i++) {
      const bad = await pub.req('/api/auth/team-login', {
        method: 'POST',
        body: { teamId: teams[0].id, pin: '9999' }
      });
      assert.equal(bad.status, 401);
    }
    const locked = await pub.req('/api/auth/team-login', {
      method: 'POST',
      body: { teamId: teams[0].id, pin: '1234' }
    });
    assert.equal(locked.status, 429);
    assert.equal(locked.json.code, 'RATE_LIMITED');

    // 4. Five teams authenticate simultaneously (teams 2..6 with default PIN 1234)
    const bidders = [];
    for (let i = 1; i <= 5; i++) {
      const c = new ClientSession(srv.baseUrl);
      const login = await c.req('/api/auth/team-login', {
        method: 'POST',
        body: { teamId: teams[i].id, pin: '1234' }
      });
      assert.equal(login.status, 200);
      assert.equal(login.json.teamId, teams[i].id);
      bidders.push({ client: c, team: teams[i] });
    }

    // 5. Role-based authorization enforcement
    const unauthBid = await pub.req('/api/bids', { method: 'POST', body: {} });
    assert.equal(unauthBid.status, 401);
    const teamAdminTry = await bidders[0].client.req('/api/admin/lifecycle', {
      method: 'POST',
      body: { action: 'start_auction' }
    });
    assert.equal(teamAdminTry.status, 403);

    // 6. Admin logs in (default PIN 12345678), starts auction, selects player, starts timer
    const adminBad = await admin.req('/api/auth/admin-login', { method: 'POST', body: { pin: '000000' } });
    assert.equal(adminBad.status, 401);
    const adminOk = await admin.req('/api/auth/admin-login', { method: 'POST', body: { pin: '12345678' } });
    assert.equal(adminOk.status, 200);

    await admin.req('/api/admin/settings', { method: 'POST', body: { timerDurationSec: 20 } });
    await admin.req('/api/admin/lifecycle', { method: 'POST', body: { action: 'start_auction' } });
    const sel = await admin.req('/api/admin/lot/select', { method: 'POST', body: { autoOpen: true } });
    assert.equal(sel.status, 200);
    assert.ok(sel.json.state.currentLot);
    const basePrice = sel.json.state.currentLot.player.basePrice;

    const tStart = await admin.req('/api/admin/timer', { method: 'POST', body: { action: 'start' } });
    assert.equal(tStart.json.state.timer.status, 'running');
    await new Promise((r) => setTimeout(r, 80));
    const tPause = await admin.req('/api/admin/timer', { method: 'POST', body: { action: 'pause' } });
    assert.equal(tPause.json.state.timer.status, 'paused');
    const tResume = await admin.req('/api/admin/timer', { method: 'POST', body: { action: 'resume' } });
    assert.equal(tResume.json.state.timer.status, 'running');

    // 7. Simultaneous 5-team race test: 1 accepted, 4 rejected with 409 STALE_BID
    const results = await Promise.all(
      bidders.map((b) =>
        b.client.req('/api/bids', {
          method: 'POST',
          body: { expectedBid: 0, teamId: teams[9].id, amount: 1 }
        })
      )
    );
    assert.equal(results.filter((r) => r.status === 200).length, 1);
    assert.equal(results.filter((r) => r.status === 409 && r.json.code === 'STALE_BID').length, 4);

    const winnerIdx = results.findIndex((r) => r.status === 200);
    const winner = bidders[winnerIdx];
    const challenger = bidders[(winnerIdx + 1) % bidders.length];

    const selfBid = await winner.client.req('/api/bids', { method: 'POST', body: { expectedBid: basePrice } });
    assert.equal(selfBid.status, 409);
    assert.equal(selfBid.json.code, 'ALREADY_HIGHEST');

    const nextRes = await challenger.client.req('/api/bids', { method: 'POST', body: { expectedBid: basePrice } });
    assert.equal(nextRes.status, 200);
    assert.equal(nextRes.json.bid.amount, basePrice + 25);

    // 8. Admin resolves SOLD & broadcasts over SSE
    const soldRes = await admin.req('/api/admin/lot/resolve', { method: 'POST', body: { resolution: 'sold' } });
    assert.equal(soldRes.status, 200);
    assert.equal(soldRes.json.state.auction.counts.sold, 1);
    assert.equal(soldRes.json.state.storageMode, 'supabase');

    await new Promise((r) => setTimeout(r, 80));
    assert.ok(sse.events.length >= 2);
    assert.equal(sse.events[sse.events.length - 1].auction.counts.sold, 1);

    // 9. Squad limit & purse checks
    await admin.req('/api/admin/settings', { method: 'POST', body: { maxSquad: 1 } });
    await admin.req('/api/admin/lot/select', { method: 'POST', body: { autoOpen: true } });
    const fullBid = await challenger.client.req('/api/bids', { method: 'POST', body: { expectedBid: 0 } });
    assert.equal(fullBid.status, 409);
    assert.equal(fullBid.json.code, 'SQUAD_FULL');

    await admin.req('/api/admin/teams', { method: 'POST', body: { action: 'update', teamId: teams[7].id, initialPurse: 10 } });
    const poorTeam = new ClientSession(srv.baseUrl);
    await poorTeam.req('/api/auth/team-login', { method: 'POST', body: { teamId: teams[7].id, pin: '1234' } });
    const poorBid = await poorTeam.req('/api/bids', { method: 'POST', body: { expectedBid: 0 } });
    assert.equal(poorBid.status, 409);
    assert.equal(poorBid.json.code, 'INSUFFICIENT_PURSE');

    // 9b. Default 25-company pool & Admin Place Bid for Team
    assert.equal(DEFAULT_PLAYERS.length, 25);
    assert.ok(DEFAULT_PLAYERS.every((p) => p[2] === 1000));

    const teamAdminBidTry = await bidders[0].client.req('/api/admin/bid', {
      method: 'POST',
      body: { teamId: teams[8].id, expectedBid: 0 }
    });
    assert.equal(teamAdminBidTry.status, 403);

    const missingTeamAdminBid = await admin.req('/api/admin/bid', {
      method: 'POST',
      body: { expectedBid: 0 }
    });
    assert.equal(missingTeamAdminBid.status, 400);
    assert.equal(missingTeamAdminBid.json.code, 'MISSING_TEAM');

    const adminBidRes = await admin.req('/api/admin/bid', {
      method: 'POST',
      body: { teamId: teams[8].id, expectedBid: 0 }
    });
    assert.equal(adminBidRes.status, 200);
    assert.equal(adminBidRes.json.ok, true);
    assert.equal(adminBidRes.json.bid.teamId, teams[8].id);
    assert.equal(adminBidRes.json.bid.amount, 1000);

    const adminSameLeader = await admin.req('/api/admin/bid', {
      method: 'POST',
      body: { teamId: teams[8].id, expectedBid: 1000 }
    });
    assert.equal(adminSameLeader.status, 409);
    assert.equal(adminSameLeader.json.code, 'ALREADY_HIGHEST');

    const adminStaleBid = await admin.req('/api/admin/bid', {
      method: 'POST',
      body: { teamId: teams[9].id, expectedBid: 0 }
    });
    assert.equal(adminStaleBid.status, 409);
    assert.equal(adminStaleBid.json.code, 'STALE_BID');

    // 10. PIN rotation revokes existing session
    const t3 = new ClientSession(srv.baseUrl);
    await t3.req('/api/auth/team-login', { method: 'POST', body: { teamId: teams[2].id, pin: '1234' } });
    const rot = await admin.req('/api/admin/teams', { method: 'POST', body: { action: 'set_pin', teamId: teams[2].id, pin: '7777' } });
    assert.equal(rot.status, 200);
    assert.equal(rot.json.generatedPin, null);
    const afterRot = await t3.req('/api/auth/me');
    assert.equal(afterRot.json.authenticated, false);

    // 11. Team Sign Up + duplicate prevention + case-insensitive login
    const signupClient = new ClientSession(srv.baseUrl);
    const dupSu = await signupClient.req('/api/auth/team-signup', {
      method: 'POST',
      body: { name: 'Team 1', pin: '2468', confirmPin: '2468' }
    });
    assert.equal(dupSu.status, 409);

    const goodSu = await signupClient.req('/api/auth/team-signup', {
      method: 'POST',
      body: { name: 'Mumbai Mavericks', shortCode: 'MM', pin: '2468', confirmPin: '2468', colorIndex: 3 }
    });
    assert.equal(goodSu.status, 201);
    await signupClient.req('/api/auth/logout', { method: 'POST', body: {} });
    const reLogin = await signupClient.req('/api/auth/team-login', {
      method: 'POST',
      body: { teamName: 'mumbai mavericks', pin: '2468' }
    });
    assert.equal(reLogin.status, 200);
    assert.equal(reLogin.json.teamName, 'Mumbai Mavericks');

    // 12. Reset auction preserves historical bids while starting fresh round
    const bidsBefore = mockSb._tables.bids.length;
    assert.ok(bidsBefore >= 2);
    const resetRes = await admin.req('/api/admin/reset-auction', { method: 'POST', body: {} });
    assert.equal(resetRes.status, 200);
    assert.equal(resetRes.json.state.auction.counts.sold, 0);
    assert.equal(mockSb._tables.bids.length, bidsBefore);

    sse.close();
  } finally {
    await srv.server.closeAll();
  }
});

test('Vercel serverless handler mode handles /api/health, /api/config, and ?__path= rewrites', async () => {
  const mockSb = createMockSupabase();
  const { handleRequest } = createAppHandler({ getSupabase: async () => mockSb, isServerless: true });
  const srv = http.createServer(handleRequest);
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${srv.address().port}`;
  try {
    const client = new ClientSession(baseUrl);
    const health = await client.req('/api/health');
    assert.equal(health.status, 200);
    assert.equal(health.json.mode, 'vercel');
    assert.equal(health.json.storage, 'supabase');
    assert.equal(health.json.ephemeral, false);

    const rwHealth = await client.req('/api/server?__path=health');
    assert.equal(rwHealth.status, 200);
    assert.equal(rwHealth.json.storage, 'supabase');

    const su = await client.req('/api/auth/team-signup', {
      method: 'POST',
      body: { name: 'Vercel Strikers', pin: '4321', confirmPin: '4321' }
    });
    assert.equal(su.status, 201);
    const rwState = await client.req('/api/server?__path=state');
    assert.equal(rwState.status, 200);
    assert.equal(rwState.json.myTeam.name, 'Vercel Strikers');
  } finally {
    srv.close();
  }
});
