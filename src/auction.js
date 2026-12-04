const { DEFAULT_PLAYERS } = require('./default-pool');
const { uid, hashPin, generatePin, revokeTeamSessions } = require('./auth');
const { throwIfSupabaseError } = require('./supabase');

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function num(v, d) {
  const n = parseFloat(v);
  return Number.isNaN(n) ? d : n;
}

class AuctionError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function getActiveAuction(supabase) {
  const { data: auction, error } = await supabase
    .from('auctions')
    .select('*')
    .eq('is_active', true)
    .limit(1)
    .maybeSingle();
  throwIfSupabaseError(error, AuctionError);
  if (!auction) throw new AuctionError(500, 'NO_AUCTION', 'No active auction found');

  const { data: settings, error: setErr } = await supabase
    .from('auction_settings')
    .select('*')
    .eq('auction_id', auction.id)
    .maybeSingle();
  throwIfSupabaseError(setErr, AuctionError);

  return mergeAuctionSettings(auction, settings);
}

function mergeAuctionSettings(auction, settings) {
  return {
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
    ...(settings || {}),
    ...auction
  };
}

function computeTimerState(auction, now = Date.now()) {
  let remainingMs = Number(auction.timer_remaining_ms) || 0;
  let status = auction.timer_status;
  if (status === 'running' && auction.timer_started_at != null) {
    remainingMs = Math.max(0, remainingMs - (now - Number(auction.timer_started_at)));
    if (remainingMs === 0) status = 'expired';
  }
  return {
    durationSec: Number(auction.timer_duration_sec),
    remainingMs,
    startedAt: status === 'running' ? Number(auction.timer_started_at) : null,
    status,
    serverTime: now
  };
}

function computePoolRanks(players, defaultRating) {
  const sorted = players.slice().sort((a, b) => {
    const ra = clamp(Math.round(num(a.rating, defaultRating)), 1, 100);
    const rb = clamp(Math.round(num(b.rating, defaultRating)), 1, 100);
    if (rb !== ra) return rb - ra;
    return (Number(a.base_price) - Number(b.base_price)) || collator.compare(a.name || '', b.name || '');
  });
  const map = new Map();
  let lastR = null;
  let lastRank = 0;
  sorted.forEach((p, idx) => {
    const r = clamp(Math.round(num(p.rating, defaultRating)), 1, 100);
    const rank = r === lastR ? lastRank : idx + 1;
    lastR = r;
    lastRank = rank;
    map.set(p.id, { rank, rating: r });
  });
  return map;
}

function getRoleList(players) {
  const canonical = ['Batter', 'Bowler', 'All-rounder', 'Wicketkeeper'];
  const found = new Set();
  for (const p of players) {
    const r = String(p.role || '').trim();
    if (r) found.add(r);
  }
  const list = canonical.filter((r) => found.has(r));
  const extras = [...found].filter((r) => !canonical.includes(r)).sort(collator.compare);
  const combined = list.concat(extras);
  return combined.length ? combined : canonical.slice();
}

function defaultFormation(roles, maxSquad) {
  const weights = { Batter: 0.35, Bowler: 0.35, 'All-rounder': 0.17, Wicketkeeper: 0.13 };
  const totalSlots = Math.max(1, Math.round(num(maxSquad, 6)));
  const raw = roles.map((r) => (weights[r] != null ? weights[r] : 1 / roles.length));
  const sum = raw.reduce((a, b) => a + b, 0) || 1;
  const quotas = raw.map((w) => (w / sum) * totalSlots);
  const floors = quotas.map((q) => Math.floor(q));
  const rem = totalSlots - floors.reduce((a, b) => a + b, 0);
  const order = quotas.map((q, i) => ({ i, frac: q - floors[i] })).sort((a, b) => b.frac - a.frac);
  for (let k = 0; k < rem; k++) floors[order[k % order.length].i]++;
  const out = {};
  roles.forEach((r, i) => { out[r] = floors[i]; });
  return out;
}

function getFormationTargets(auction, roles) {
  const defs = defaultFormation(roles, auction.max_squad);
  let saved = {};
  if (auction.formation_json) {
    if (typeof auction.formation_json === 'object') {
      saved = auction.formation_json;
    } else {
      try { saved = JSON.parse(auction.formation_json) || {}; } catch (_) {}
    }
  }
  const out = {};
  for (const r of roles) {
    const v = saved[r];
    out[r] = v != null && !Number.isNaN(Number(v)) ? Math.max(0, Math.round(Number(v))) : defs[r];
  }
  return out;
}

function gradeFor(score, hasPlayers) {
  if (!hasPlayers) return { label: '—', cls: '' };
  if (score >= 88) return { label: 'A+', cls: 'good' };
  if (score >= 78) return { label: 'A', cls: 'good' };
  if (score >= 65) return { label: 'B', cls: '' };
  if (score >= 50) return { label: 'C', cls: 'warn' };
  return { label: 'D', cls: 'bad' };
}

function buildAnalysis(auction, teams, players, purchases, poolRanks, includePlayerRows = true) {
  const roles = getRoleList(players);
  const targets = getFormationTargets(auction, roles);
  const maxSq = Math.max(1, Number(auction.max_squad));
  const targetSum = roles.reduce((a, r) => a + (targets[r] || 0), 0);

  const purchaseByPlayer = new Map();
  const purchasesByTeam = new Map();
  for (const pur of purchases) {
    purchaseByPlayer.set(pur.player_id, pur);
    if (!purchasesByTeam.has(pur.team_id)) purchasesByTeam.set(pur.team_id, []);
    purchasesByTeam.get(pur.team_id).push(pur);
  }

  const playerMap = new Map(players.map((p) => [p.id, p]));
  const teamMap = new Map(teams.map((t) => [t.id, t]));

  const soldPlayers = players.filter((p) => p.status === 'sold' && purchaseByPlayer.has(p.id));
  const totalSoldPrice = soldPlayers.reduce((a, p) => a + Number(purchaseByPlayer.get(p.id).price), 0);
  const totalSoldRating = soldPlayers.reduce((a, p) => a + poolRanks.get(p.id).rating, 0);
  const avgCostPerRating = totalSoldRating > 0 && totalSoldPrice > 0 ? totalSoldPrice / totalSoldRating : 0;

  const teamRows = teams.map((t) => {
    const teamPurs = purchasesByTeam.get(t.id) || [];
    const sq = teamPurs
      .map((pur) => ({ pur, p: playerMap.get(pur.player_id) }))
      .filter((x) => x.p);
    const sp = teamPurs.reduce((a, pur) => a + Number(pur.price), 0);
    const initPurse = Number(t.initial_purse);
    const rem = initPurse - sp;
    const roleCounts = {};
    for (const r of roles) roleCounts[r] = 0;
    for (const { p } of sq) {
      const r = String(p.role || '').trim() || 'Unspecified';
      roleCounts[r] = (roleCounts[r] || 0) + 1;
    }
    if (!sq.length) {
      return {
        teamId: t.id,
        teamName: t.name,
        shortCode: t.short_code,
        colorIndex: Number(t.color_index),
        initialPurse: initPurse,
        spent: sp,
        remainingPurse: rem,
        squadCount: 0,
        avgRating: 0,
        topRating: 0,
        bestRank: null,
        qualityScore: 0,
        formationScore: 0,
        valueScore: 0,
        overall: 0,
        grade: gradeFor(0, false),
        roleCounts,
        gaps: ['No players bought'],
        place: null
      };
    }

    const ratings = sq.map(({ p }) => poolRanks.get(p.id).rating);
    const ranks = sq.map(({ p }) => poolRanks.get(p.id).rank);
    const totalRat = ratings.reduce((a, b) => a + b, 0);
    const avgRating = totalRat / sq.length;
    const topN = ratings.slice().sort((a, b) => b - a).slice(0, Math.min(3, ratings.length));
    const topRating = topN.reduce((a, b) => a + b, 0) / topN.length;
    const qualityScore = clamp(Math.round(0.7 * avgRating + 0.3 * topRating), 0, 100);
    const bestRank = Math.min(...ranks);

    let met = 0;
    const gaps = [];
    for (const r of roles) {
      const req = targets[r] || 0;
      const got = roleCounts[r] || 0;
      met += Math.min(got, req);
      if (got < req) gaps.push(`Need ${req - got} ${r}`);
    }
    const roleCov = targetSum > 0 ? met / targetSum : 1;
    const fillRatio = Math.min(1, sq.length / maxSq);
    const formationScore = clamp(Math.round((0.7 * roleCov + 0.3 * fillRatio) * 100), 0, 100);
    if (!gaps.length && sq.length < maxSq) {
      gaps.push(`${maxSq - sq.length} open slot${maxSq - sq.length > 1 ? 's' : ''}`);
    }

    let valueScore = 70;
    if (avgCostPerRating > 0 && sp > 0) {
      const ratio = (totalRat / sp) / (1 / avgCostPerRating);
      const effScore = clamp(Math.round(50 + (ratio - 1) * 45), 10, 100);
      const remShare = initPurse > 0 ? (rem / initPurse) * 100 : 0;
      valueScore = clamp(Math.round(0.8 * effScore + 0.2 * remShare), 0, 100);
    }

    const overall = clamp(Math.round(0.4 * qualityScore + 0.35 * formationScore + 0.25 * valueScore), 0, 100);
    return {
      teamId: t.id,
      teamName: t.name,
      shortCode: t.short_code,
      colorIndex: Number(t.color_index),
      initialPurse: initPurse,
      spent: sp,
      remainingPurse: rem,
      squadCount: sq.length,
      avgRating,
      topRating,
      bestRank,
      qualityScore,
      formationScore,
      valueScore,
      overall,
      grade: gradeFor(overall, true),
      roleCounts,
      gaps,
      place: null
    };
  });

  teamRows.sort((a, b) => (b.overall - a.overall) || (b.avgRating - a.avgRating) || (b.squadCount - a.squadCount));
  let curPlace = 0;
  teamRows.forEach((r) => {
    if (r.squadCount > 0) {
      curPlace++;
      r.place = curPlace;
    }
  });

  const rankedTeams = teamRows.filter((r) => r.squadCount > 0);
  const leader = rankedTeams[0] || null;
  const bestFormation = rankedTeams.slice().sort((a, b) => b.formationScore - a.formationScore || b.overall - a.overall)[0] || null;
  const bestValueTeam = rankedTeams.slice().sort((a, b) => b.valueScore - a.valueScore || b.overall - a.overall)[0] || null;

  let playerRows = [];
  let topSteal = null;
  let topUnsold = null;

  if (includePlayerRows || soldPlayers.length > 0) {
    const computedRows = players.map((p) => {
      const rk = poolRanks.get(p.id);
      const pur = purchaseByPlayer.get(p.id);
      const tm = pur ? teamMap.get(pur.team_id) : null;
      const price = pur ? Number(pur.price) : 0;
      let valueRatio = null;
      if (p.status === 'sold' && avgCostPerRating > 0 && price > 0) {
        valueRatio = (rk.rating / price) / (1 / avgCostPerRating);
      }
      return {
        id: p.id,
        rank: rk.rank,
        name: p.name,
        role: p.role,
        rating: rk.rating,
        basePrice: Number(p.base_price),
        status: p.status,
        teamId: tm ? tm.id : null,
        teamName: tm ? tm.name : '',
        soldPrice: p.status === 'sold' ? price : null,
        valueRatio
      };
    });

    topSteal = computedRows
      .filter((r) => r.valueRatio != null)
      .sort((a, b) => b.valueRatio - a.valueRatio || a.rank - b.rank)[0] || null;
    topUnsold = computedRows
      .filter((r) => r.status === 'unsold' || r.status === 'skipped')
      .sort((a, b) => a.rank - b.rank)[0] || null;

    if (includePlayerRows) {
      playerRows = computedRows.sort((a, b) => (a.rank - b.rank) || ((b.soldPrice || 0) - (a.soldPrice || 0)) || collator.compare(a.name, b.name));
    }
  }

  return {
    roles,
    targets,
    targetSum,
    avgCostPerRating,
    soldCount: soldPlayers.length,
    teamRows,
    playerRows,
    highlights: { leader, bestFormation, bestValueTeam, topSteal, topUnsold }
  };
}

function assembleStateFromSnapshot(snap, now = Date.now(), options = {}) {
  const auction = mergeAuctionSettings(snap.auction, snap.settings);
  const session = snap.session && snap.session.authenticated ? snap.session : null;
  const teams = snap.teams || [];
  const players = snap.players || [];
  const purchases = (snap.transactions || []).map((tx) => ({
    id: tx.id,
    lot_id: tx.session_id,
    player_id: tx.player_id,
    team_id: tx.team_id,
    price: Number(tx.price),
    purchased_at: Number(tx.purchased_at)
  }));
  const recentEvents = (snap.recentEvents || []).map((e) => ({
    id: e.id,
    eventType: e.event_type,
    message: e.message,
    createdAt: Number(e.created_at)
  }));

  const poolRanks = computePoolRanks(players, auction.default_rating);
  const playerMap = new Map(players.map((p) => [p.id, p]));
  const teamMap = new Map(teams.map((t) => [t.id, t]));

  const spentByTeam = new Map();
  const squadByTeam = new Map();
  for (const t of teams) {
    spentByTeam.set(t.id, 0);
    squadByTeam.set(t.id, []);
  }
  for (const pur of purchases) {
    const price = Number(pur.price);
    spentByTeam.set(pur.team_id, (spentByTeam.get(pur.team_id) || 0) + price);
    const p = playerMap.get(pur.player_id);
    if (p && squadByTeam.has(pur.team_id)) {
      const rk = poolRanks.get(p.id);
      squadByTeam.get(pur.team_id).push({
        playerId: p.id,
        name: p.name,
        role: p.role,
        basePrice: Number(p.base_price),
        rating: rk.rating,
        rank: rk.rank,
        price,
        purchasedAt: Number(pur.purchased_at)
      });
    }
  }

  let currentLot = null;
  let lotBids = [];
  if (snap.currentLot) {
    const lot = snap.currentLot;
    const p = playerMap.get(lot.player_id);
    const rk = p ? poolRanks.get(p.id) : { rank: 0, rating: Number(auction.default_rating) };
    const ht = lot.highest_team_id ? teamMap.get(lot.highest_team_id) : null;
    const curBid = Number(lot.current_bid);
    const nextValidBid = lot.highest_team_id ? curBid + Number(auction.increment) : (p ? Number(p.base_price) : 0);
    currentLot = {
      id: lot.id,
      lotNumber: Number(lot.lot_number),
      status: lot.status,
      currentBid: curBid,
      nextValidBid,
      highestTeamId: ht ? ht.id : null,
      highestTeamName: ht ? ht.name : null,
      highestTeamColorIndex: ht ? Number(ht.color_index) : null,
      openedAt: Number(lot.opened_at),
      closedAt: lot.closed_at != null ? Number(lot.closed_at) : null,
      player: p ? {
        id: p.id,
        name: p.name,
        role: p.role,
        basePrice: Number(p.base_price),
        rating: rk.rating,
        rank: rk.rank,
        imageUrl: p.image_url,
        status: p.status
      } : null
    };
    lotBids = (snap.lotBids || []).map((b) => {
      const bt = teamMap.get(b.team_id);
      return {
        id: b.id,
        teamId: b.team_id,
        teamName: bt ? bt.name : 'Unknown Team',
        teamColorIndex: bt ? Number(bt.color_index) : 0,
        amount: Number(b.amount),
        createdAt: Number(b.created_at)
      };
    });
  }

  let lastClosedLot = null;
  if (!currentLot && snap.lastClosedLot) {
    const closedRow = snap.lastClosedLot;
    const cp = playerMap.get(closedRow.player_id);
    const ct = closedRow.highest_team_id ? teamMap.get(closedRow.highest_team_id) : null;
    lastClosedLot = {
      id: closedRow.id,
      status: closedRow.status,
      price: Number(closedRow.current_bid),
      playerName: cp ? cp.name : '',
      playerRole: cp ? cp.role : '',
      teamName: ct ? ct.name : null,
      teamColorIndex: ct ? Number(ct.color_index) : null,
      closedAt: closedRow.closed_at != null ? Number(closedRow.closed_at) : null
    };
  }

  const counts = { total: players.length, pending: 0, sold: 0, unsold: 0, skipped: 0, active: 0 };
  for (const p of players) {
    if (counts[p.status] != null) counts[p.status]++;
  }

  const publicTeams = teams.map((t) => {
    const sp = spentByTeam.get(t.id) || 0;
    const initPurse = Number(t.initial_purse);
    const sq = squadByTeam.get(t.id) || [];
    return {
      id: t.id,
      name: t.name,
      shortCode: t.short_code,
      colorIndex: Number(t.color_index),
      logoUrl: t.logo_url,
      initialPurse: initPurse,
      spent: sp,
      remainingPurse: initPurse - sp,
      squadCount: sq.length,
      squad: (session && (session.role === 'admin' || session.team_id === t.id)) ? sq : undefined
    };
  });

  const payload = {
    serverTime: now,
    updatedAt: Number(auction.updated_at),
    storageMode: 'supabase',
    role: session ? session.role : 'public',
    auction: {
      id: auction.id,
      title: auction.title,
      status: auction.status,
      biddingStatus: auction.bidding_status,
      cur: auction.cur,
      unit: auction.unit,
      purse: Number(auction.purse),
      maxSquad: Number(auction.max_squad),
      increment: Number(auction.increment),
      defaultBase: Number(auction.default_base),
      defaultRating: Number(auction.default_rating),
      orderMode: auction.order_mode,
      counts
    },
    timer: computeTimerState(auction, now),
    currentLot,
    lastClosedLot,
    lotBids,
    teams: publicTeams,
    recentEvents
  };

  if (session && session.role === 'team') {
    const t = teamMap.get(session.team_id);
    if (t) {
      const sp = spentByTeam.get(t.id) || 0;
      const initPurse = Number(t.initial_purse);
      const rem = initPurse - sp;
      const sq = squadByTeam.get(t.id) || [];
      const myBids = (snap.myBids || []).map((b) => {
        const bp = playerMap.get(b.player_id);
        return {
          id: b.id,
          lotId: b.session_id,
          playerId: b.player_id,
          playerName: bp ? bp.name : 'Unknown Player',
          amount: Number(b.amount),
          createdAt: Number(b.created_at),
          lotStatus: b.lot_status || null,
          lotHighestTeamId: b.lot_highest_team_id || null
        };
      });

      let canBid = false;
      let bidBlockReason = '';
      if (auction.status !== 'live') bidBlockReason = auction.status === 'paused' ? 'Auction is paused' : 'Auction has not started';
      else if (!currentLot) bidBlockReason = 'Waiting for next player';
      else if (auction.bidding_status !== 'open') bidBlockReason = 'Bidding is currently ' + auction.bidding_status;
      else if (currentLot.highestTeamId === t.id) bidBlockReason = 'Your team leads';
      else if (sq.length >= Number(auction.max_squad)) bidBlockReason = 'Squad full';
      else if (rem < currentLot.nextValidBid) bidBlockReason = 'Insufficient purse';
      else canBid = true;

      payload.myTeam = {
        id: t.id,
        name: t.name,
        shortCode: t.short_code,
        colorIndex: Number(t.color_index),
        logoUrl: t.logo_url,
        initialPurse: initPurse,
        spent: sp,
        remainingPurse: rem,
        squadCount: sq.length,
        maxSquad: Number(auction.max_squad),
        canBid,
        bidBlockReason,
        squad: sq,
        myBids
      };
    }
  }

  if (session && session.role === 'admin') {
    const purByPlayer = new Map(purchases.map((p) => [p.player_id, p]));
    payload.players = players.map((p) => {
      const rk = poolRanks.get(p.id);
      const pur = purByPlayer.get(p.id);
      const tm = pur ? teamMap.get(pur.team_id) : null;
      return {
        id: p.id,
        name: p.name,
        role: p.role,
        basePrice: Number(p.base_price),
        rating: rk.rating,
        rank: rk.rank,
        imageUrl: p.image_url,
        status: p.status,
        teamId: tm ? tm.id : null,
        teamName: tm ? tm.name : '',
        soldPrice: pur ? Number(pur.price) : null
      };
    });

    payload.allBids = (snap.allBids || []).map((b) => {
      const bp = playerMap.get(b.player_id);
      const bt = teamMap.get(b.team_id);
      return {
        id: b.id,
        lotId: b.session_id,
        playerId: b.player_id,
        playerName: bp ? bp.name : 'Unknown Player',
        teamId: b.team_id,
        teamName: bt ? bt.name : 'Unknown Team',
        amount: Number(b.amount),
        createdAt: Number(b.created_at)
      };
    });
  }

  const includePlayerRows = Boolean(
    (session && session.role === 'admin') || options.includePlayerRankings
  );
  payload.analysis = buildAnalysis(auction, teams, players, purchases, poolRanks, includePlayerRows);
  return { payload, sessionMeta: snap.session || null };
}

async function buildStateFromRpc(supabase, tokenHash, scope = '', options = {}) {
  const now = Date.now();
  const { data: snap, error } = await supabase.rpc('get_state_snapshot', {
    p_token_hash: tokenHash || null,
    p_scope: scope || null,
    p_now: now,
    p_bids_limit: options.bidsLimit || 50
  });
  throwIfSupabaseError(error, AuctionError);
  return assembleStateFromSnapshot(snap, now, options);
}

async function buildStateFor(supabase, session, options = {}) {
  const now = Date.now();
  const auction = await getActiveAuction(supabase);

  const [teamsRes, playersRes, txRes, eventsRes] = await Promise.all([
    supabase
      .from('teams')
      .select('id, auction_id, name, short_code, color_index, logo_url, initial_purse, sort_order, created_at')
      .eq('auction_id', auction.id)
      .order('sort_order', { ascending: true })
      .order('created_at', { ascending: true }),
    supabase
      .from('players')
      .select('id, auction_id, name, role, base_price, rating, image_url, status, sort_order')
      .eq('auction_id', auction.id)
      .order('sort_order', { ascending: true }),
    supabase
      .from('transactions')
      .select('id, session_id, player_id, team_id, price, purchased_at')
      .eq('auction_id', auction.id)
      .order('purchased_at', { ascending: true }),
    supabase
      .from('audit_logs')
      .select('id, event_type, message, created_at')
      .eq('auction_id', auction.id)
      .neq('event_type', 'security')
      .order('created_at', { ascending: false })
      .limit(15)
  ]);

  throwIfSupabaseError(teamsRes.error, AuctionError);
  throwIfSupabaseError(playersRes.error, AuctionError);
  throwIfSupabaseError(txRes.error, AuctionError);
  throwIfSupabaseError(eventsRes.error, AuctionError);

  let currentLot = null;
  let lotBids = [];
  let lastClosedLot = null;
  if (auction.current_lot_id) {
    const [lotRes, lotBidsRes] = await Promise.all([
      supabase.from('auction_sessions').select('*').eq('id', auction.current_lot_id).maybeSingle(),
      supabase.from('bids').select('id, team_id, amount, created_at').eq('session_id', auction.current_lot_id).order('created_at', { ascending: false }).limit(12)
    ]);
    throwIfSupabaseError(lotRes.error, AuctionError);
    throwIfSupabaseError(lotBidsRes.error, AuctionError);
    currentLot = lotRes.data || null;
    lotBids = lotBidsRes.data || [];
  } else {
    const { data: closedRow, error: closedErr } = await supabase
      .from('auction_sessions')
      .select('id, status, current_bid, highest_team_id, player_id, closed_at, opened_at')
      .eq('auction_id', auction.id)
      .in('status', ['sold', 'unsold', 'skipped'])
      .order('closed_at', { ascending: false })
      .order('opened_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    throwIfSupabaseError(closedErr, AuctionError);
    lastClosedLot = closedRow || null;
  }

  let myBids = [];
  if (session && session.role === 'team' && session.team_id) {
    const { data: rawMyBids, error: mbErr } = await supabase
      .from('bids')
      .select('id, session_id, player_id, amount, created_at, auction_sessions(status, highest_team_id)')
      .eq('auction_id', auction.id)
      .eq('team_id', session.team_id)
      .order('created_at', { ascending: false })
      .limit(50);
    throwIfSupabaseError(mbErr, AuctionError);
    myBids = (rawMyBids || []).map((b) => {
      const ses = Array.isArray(b.auction_sessions) ? b.auction_sessions[0] : (b.auction_sessions || {});
      return {
        id: b.id,
        session_id: b.session_id,
        player_id: b.player_id,
        amount: b.amount,
        created_at: b.created_at,
        lot_status: ses.status || null,
        lot_highest_team_id: ses.highest_team_id || null
      };
    });
  }

  let allBids = [];
  if (session && session.role === 'admin') {
    const { data: rawAllBids, error: abErr } = await supabase
      .from('bids')
      .select('id, session_id, player_id, team_id, amount, created_at')
      .eq('auction_id', auction.id)
      .order('created_at', { ascending: false })
      .limit(options.bidsLimit || 50);
    throwIfSupabaseError(abErr, AuctionError);
    allBids = rawAllBids || [];
  }

  const { payload } = assembleStateFromSnapshot({
    session: session ? { authenticated: true, role: session.role, team_id: session.team_id, admin_id: session.admin_id } : { authenticated: false, role: 'public' },
    auction,
    settings: auction,
    teams: teamsRes.data || [],
    players: playersRes.data || [],
    transactions: txRes.data || [],
    recentEvents: eventsRes.data || [],
    currentLot,
    lotBids,
    lastClosedLot,
    myBids,
    allBids
  }, now, options);

  return payload;
}

async function listPublicTeams(supabase) {
  const auction = await getActiveAuction(supabase);
  const [teamsRes, txRes] = await Promise.all([
    supabase
      .from('teams')
      .select('id, name, short_code, color_index, logo_url, initial_purse, sort_order, created_at')
      .eq('auction_id', auction.id)
      .order('sort_order', { ascending: true })
      .order('created_at', { ascending: true }),
    supabase
      .from('transactions')
      .select('team_id, price')
      .eq('auction_id', auction.id)
  ]);

  throwIfSupabaseError(teamsRes.error, AuctionError);
  throwIfSupabaseError(txRes.error, AuctionError);

  const spentMap = new Map();
  const countMap = new Map();
  for (const row of txRes.data || []) {
    spentMap.set(row.team_id, (spentMap.get(row.team_id) || 0) + Number(row.price));
    countMap.set(row.team_id, (countMap.get(row.team_id) || 0) + 1);
  }

  return (teamsRes.data || []).map((t) => {
    const initialPurse = Number(t.initial_purse);
    const spent = spentMap.get(t.id) || 0;
    const squadCount = countMap.get(t.id) || 0;
    return {
      id: t.id,
      name: t.name,
      shortCode: t.short_code,
      colorIndex: Number(t.color_index),
      logoUrl: t.logo_url,
      initialPurse,
      spent,
      squadCount,
      remainingPurse: initialPurse - spent
    };
  });
}

async function logEvent(supabase, auctionId, eventType, message, meta = null, now = Date.now(), actorRole = 'system', actorId = null) {
  const { error } = await supabase
    .from('audit_logs')
    .insert({
      id: uid('evt_'),
      auction_id: auctionId,
      event_type: eventType,
      actor_role: actorRole,
      actor_id: actorId,
      message,
      meta_json: meta,
      created_at: now
    });
  throwIfSupabaseError(error, AuctionError);
}

async function touchAuction(supabase, auctionId, now = Date.now()) {
  const { error } = await supabase
    .from('auctions')
    .update({ updated_at: now })
    .eq('id', auctionId);
  throwIfSupabaseError(error, AuctionError);
}

async function placeBid(supabase, teamId, expectedBid) {
  const { data, error } = await supabase.rpc('place_bid_atomic', {
    p_team_id: teamId,
    p_expected_bid: expectedBid !== undefined && expectedBid !== null ? Math.round(Number(expectedBid)) : null,
    p_bid_id: uid('bid_'),
    p_event_id: uid('evt_'),
    p_now: Date.now()
  });
  throwIfSupabaseError(error, AuctionError);
  return data;
}

async function adminLifecycle(supabase, action) {
  const { data, error } = await supabase.rpc('lifecycle_atomic', {
    p_action: String(action || ''),
    p_event_id: uid('evt_'),
    p_now: Date.now()
  });
  throwIfSupabaseError(error, AuctionError);
  return data;
}

async function adminSelectPlayer(supabase, playerId = null, autoOpen = false) {
  const { data, error } = await supabase.rpc('select_lot_atomic', {
    p_player_id: playerId || null,
    p_auto_open: Boolean(autoOpen),
    p_lot_id: uid('lot_'),
    p_event_id: uid('evt_'),
    p_now: Date.now()
  });
  throwIfSupabaseError(error, AuctionError);
  return data;
}

async function adminResolveLot(supabase, resolution) {
  const { data, error } = await supabase.rpc('resolve_lot_atomic', {
    p_resolution: String(resolution || ''),
    p_purchase_id: uid('pur_'),
    p_event_id: uid('evt_'),
    p_now: Date.now()
  });
  throwIfSupabaseError(error, AuctionError);
  return data;
}

async function adminTimerAction(supabase, action, durationSec) {
  const { data, error } = await supabase.rpc('timer_action_atomic', {
    p_action: String(action || ''),
    p_duration_sec: durationSec != null ? clamp(Math.round(num(durationSec, 30)), 1, 600) : null,
    p_now: Date.now()
  });
  throwIfSupabaseError(error, AuctionError);
  return data;
}

async function adminUpdateSettings(supabase, patch) {
  const clearFormation = patch.formation === null;
  const formationObj = patch.formation !== undefined && patch.formation !== null ? patch.formation : null;
  const { data, error } = await supabase.rpc('update_settings_atomic', {
    p_title: patch.title != null ? String(patch.title).trim().slice(0, 80) : null,
    p_cur: patch.cur != null ? String(patch.cur).slice(0, 8) : null,
    p_unit: patch.unit != null ? String(patch.unit).slice(0, 16) : null,
    p_purse: patch.purse != null ? Math.max(1, Math.round(num(patch.purse, 10000))) : null,
    p_max_squad: patch.maxSquad != null ? clamp(Math.round(num(patch.maxSquad, 6)), 1, 50) : null,
    p_increment: patch.increment != null ? Math.max(1, Math.round(num(patch.increment, 25))) : null,
    p_default_base: patch.defaultBase != null ? Math.max(0, Math.round(num(patch.defaultBase, 50))) : null,
    p_default_rating: patch.defaultRating != null ? clamp(Math.round(num(patch.defaultRating, 75)), 1, 100) : null,
    p_order_mode: patch.orderMode === 'random' ? 'random' : (patch.orderMode === 'listed' ? 'listed' : null),
    p_formation_json: formationObj,
    p_clear_formation: clearFormation,
    p_timer_duration_sec: patch.timerDurationSec != null ? clamp(Math.round(num(patch.timerDurationSec, 30)), 1, 600) : null,
    p_now: Date.now()
  });
  throwIfSupabaseError(error, AuctionError);
  return data;
}

function buildShortCode(name, customShortCode) {
  const explicit = String(customShortCode || '').trim().replace(/[^A-Za-z0-9]/g, '').slice(0, 4).toUpperCase();
  if (explicit) return explicit;
  const derived = name.split(/\s+/).map((w) => w[0]).join('').replace(/[^A-Za-z0-9]/g, '').slice(0, 3).toUpperCase()
    || name.replace(/[^A-Za-z0-9]/g, '').slice(0, 3).toUpperCase();
  return derived;
}

async function signupTeam(supabase, data) {
  const name = String(data.name || '').trim();
  if (!name || name.length < 2 || name.length > 40) {
    throw new AuctionError(400, 'INVALID_NAME', 'Team name must be 2–40 characters');
  }
  const pin = String(data.pin || '').trim();
  if (!/^\d{4,10}$/.test(pin)) {
    throw new AuctionError(400, 'INVALID_PIN', 'PIN must be 4–10 digits');
  }
  if (data.confirmPin != null && String(data.confirmPin).trim() !== pin) {
    throw new AuctionError(400, 'PIN_MISMATCH', 'PIN and Confirm PIN do not match');
  }

  const teamId = uid('tm_');
  const profileId = `prof_${teamId}`;
  const { data: created, error } = await supabase.rpc('create_team_atomic', {
    p_team_id: teamId,
    p_profile_id: profileId,
    p_name: name,
    p_short_code: buildShortCode(name, data.shortCode) || '',
    p_color_index: data.colorIndex != null ? Math.abs(Math.round(num(data.colorIndex, 0))) % 12 : null,
    p_initial_purse: null,
    p_pin_hash: hashPin(pin),
    p_event_id: uid('evt_'),
    p_event_message: `Team signed up: ${name}`,
    p_actor_role: 'system',
    p_now: Date.now()
  });
  throwIfSupabaseError(error, AuctionError);
  return { ...created, generatedPin: null };
}

async function adminManageTeam(supabase, action, data) {
  const now = Date.now();
  const auction = await getActiveAuction(supabase);

  if (action === 'add') {
    const { count, error: cntErr } = await supabase
      .from('teams')
      .select('id', { count: 'exact', head: true })
      .eq('auction_id', auction.id);
    throwIfSupabaseError(cntErr, AuctionError);

    const name = String(data.name || `Team ${(count || 0) + 1}`).trim();
    if (!name || name.length < 2 || name.length > 40) {
      throw new AuctionError(400, 'INVALID_NAME', 'Team name must be 2–40 characters');
    }
    const hasCustomPin = data.pin != null && String(data.pin).trim() !== '';
    const rawPin = hasCustomPin ? String(data.pin).trim() : generatePin(4);
    if (!/^\d{4,10}$/.test(rawPin)) {
      throw new AuctionError(400, 'INVALID_PIN', 'PIN must be 4–10 digits');
    }

    const teamId = uid('tm_');
    const profileId = `prof_${teamId}`;
    const { data: created, error } = await supabase.rpc('create_team_atomic', {
      p_team_id: teamId,
      p_profile_id: profileId,
      p_name: name,
      p_short_code: buildShortCode(name, data.shortCode) || '',
      p_color_index: data.colorIndex != null ? Math.abs(Math.round(num(data.colorIndex, count || 0))) % 12 : null,
      p_initial_purse: data.initialPurse != null ? Math.max(1, Math.round(num(data.initialPurse, auction.purse))) : null,
      p_pin_hash: hashPin(rawPin),
      p_event_id: uid('evt_'),
      p_event_message: `Team added: ${name}`,
      p_actor_role: 'admin',
      p_now: now
    });
    throwIfSupabaseError(error, AuctionError);
    return { teamId: created.teamId, generatedPin: hasCustomPin ? null : rawPin };
  }

  if (action === 'update') {
    const { data: team, error: tErr } = await supabase
      .from('teams')
      .select('*')
      .eq('id', data.teamId)
      .eq('auction_id', auction.id)
      .maybeSingle();
    throwIfSupabaseError(tErr, AuctionError);
    if (!team) throw new AuctionError(404, 'TEAM_NOT_FOUND', 'Team not found');

    const name = data.name != null ? String(data.name).trim() : team.name;
    if (!name) throw new AuctionError(400, 'INVALID_NAME', 'Team name cannot be empty');

    const { data: allTeams, error: allErr } = await supabase
      .from('teams')
      .select('id, name')
      .eq('auction_id', auction.id);
    throwIfSupabaseError(allErr, AuctionError);
    if ((allTeams || []).some((r) => r.id !== team.id && r.name.toLowerCase() === name.toLowerCase())) {
      throw new AuctionError(409, 'DUPLICATE_TEAM', 'Team name already exists');
    }

    const shortCode = data.shortCode != null ? (String(data.shortCode).trim().slice(0, 4).toUpperCase() || team.short_code) : team.short_code;
    const colorIndex = data.colorIndex != null ? Math.round(num(data.colorIndex, team.color_index)) : Number(team.color_index);
    const initialPurse = data.initialPurse != null ? Math.max(1, Math.round(num(data.initialPurse, team.initial_purse))) : Number(team.initial_purse);
    const logoUrl = data.logoUrl != null ? String(data.logoUrl).trim().slice(0, 300) : team.logo_url;

    const { error: updErr } = await supabase
      .from('teams')
      .update({
        name,
        short_code: shortCode,
        color_index: colorIndex,
        logo_url: logoUrl,
        initial_purse: initialPurse
      })
      .eq('id', team.id);
    throwIfSupabaseError(updErr, AuctionError);

    if (team.profile_id) {
      await supabase.from('profiles').update({ display_name: name, avatar_url: logoUrl, updated_at: now }).eq('id', team.profile_id);
    }

    await touchAuction(supabase, auction.id, now);
    return { teamId: team.id };
  }

  if (action === 'delete') {
    const { data: team, error: tErr } = await supabase
      .from('teams')
      .select('*')
      .eq('id', data.teamId)
      .eq('auction_id', auction.id)
      .maybeSingle();
    throwIfSupabaseError(tErr, AuctionError);
    if (!team) throw new AuctionError(404, 'TEAM_NOT_FOUND', 'Team not found');

    const [purRes, bidRes] = await Promise.all([
      supabase.from('transactions').select('id').eq('team_id', team.id).limit(1),
      supabase.from('bids').select('id').eq('team_id', team.id).limit(1)
    ]);
    throwIfSupabaseError(purRes.error, AuctionError);
    throwIfSupabaseError(bidRes.error, AuctionError);
    if ((purRes.data && purRes.data.length) || (bidRes.data && bidRes.data.length)) {
      throw new AuctionError(409, 'TEAM_HAS_HISTORY', 'Cannot delete a team with purchases or accepted bids in the current auction');
    }

    await revokeTeamSessions(supabase, team.id);
    const { error: delErr } = await supabase.from('teams').delete().eq('id', team.id);
    throwIfSupabaseError(delErr, AuctionError);
    if (team.profile_id) {
      await supabase.from('profiles').delete().eq('id', team.profile_id);
    }
    await touchAuction(supabase, auction.id, now);
    await logEvent(supabase, auction.id, 'team', `Team removed: ${team.name}`, null, now, 'admin');
    return { deleted: true };
  }

  if (action === 'set_pin') {
    const { data: team, error: tErr } = await supabase
      .from('teams')
      .select('id, name')
      .eq('id', data.teamId)
      .eq('auction_id', auction.id)
      .maybeSingle();
    throwIfSupabaseError(tErr, AuctionError);
    if (!team) throw new AuctionError(404, 'TEAM_NOT_FOUND', 'Team not found');

    const custom = data.pin != null && String(data.pin).trim() !== '';
    const rawPin = custom ? String(data.pin).trim() : generatePin(4);
    if (!/^\d{4,10}$/.test(rawPin)) throw new AuctionError(400, 'INVALID_PIN', 'PIN must be 4–10 digits');

    const { error: credErr } = await supabase
      .from('team_credentials')
      .upsert({ team_id: team.id, pin_hash: hashPin(rawPin), pin_updated_at: now }, { onConflict: 'team_id' });
    throwIfSupabaseError(credErr, AuctionError);

    await revokeTeamSessions(supabase, team.id);
    await touchAuction(supabase, auction.id, now);
    await logEvent(supabase, auction.id, 'security', `PIN rotated for ${team.name}`, { teamId: team.id }, now, 'admin', team.id);
    return { teamId: team.id, teamName: team.name, generatedPin: custom ? null : rawPin };
  }

  throw new AuctionError(400, 'UNKNOWN_TEAM_ACTION', 'Unknown team action');
}

function parseAmount(v, fallback, unitLabel) {
  if (v == null || v === '') return fallback;
  const s = String(v).replace(/,/g, '').trim();
  const m = s.match(/-?\d+(?:\.\d+)?/);
  if (!m) return fallback;
  let n = parseFloat(m[0]);
  if (Number.isNaN(n)) return fallback;
  const unit = String(unitLabel || '').trim().toLowerCase();
  if (/\bcr(ore)?s?\b/i.test(s) && unit === 'lakh') n *= 100;
  else if (/\blakhs?\b/i.test(s) && unit === 'cr') n /= 100;
  return Math.max(0, Math.round(n));
}

async function getMaxPlayerSortOrder(supabase, auctionId) {
  const { data, error } = await supabase
    .from('players')
    .select('sort_order')
    .eq('auction_id', auctionId)
    .order('sort_order', { ascending: false })
    .limit(1)
    .maybeSingle();
  throwIfSupabaseError(error, AuctionError);
  return data ? Number(data.sort_order) : -1;
}

async function adminManagePlayers(supabase, action, data) {
  const now = Date.now();
  const auction = await getActiveAuction(supabase);

  if (action === 'add') {
    const maxOrder = await getMaxPlayerSortOrder(supabase, auction.id);
    const id = uid('pl_');
    const name = String(data.name || 'New Player').trim();
    const role = String(data.role || '').trim();
    const base = Math.max(0, Math.round(num(data.basePrice, auction.default_base)));
    const rating = clamp(Math.round(num(data.rating, auction.default_rating)), 1, 100);
    const imageUrl = String(data.imageUrl || '').trim().slice(0, 300);

    const { error } = await supabase.from('players').insert({
      id,
      auction_id: auction.id,
      name,
      role,
      base_price: base,
      rating,
      image_url: imageUrl,
      status: 'pending',
      sort_order: maxOrder + 1
    });
    throwIfSupabaseError(error, AuctionError);
    await touchAuction(supabase, auction.id, now);
    return { playerId: id };
  }

  if (action === 'update') {
    const { data: p, error: pErr } = await supabase
      .from('players')
      .select('*')
      .eq('id', data.playerId)
      .eq('auction_id', auction.id)
      .maybeSingle();
    throwIfSupabaseError(pErr, AuctionError);
    if (!p) throw new AuctionError(404, 'PLAYER_NOT_FOUND', 'Player not found');

    const name = data.name != null ? String(data.name).trim() || p.name : p.name;
    const role = data.role != null ? String(data.role).trim() : p.role;
    const basePrice = data.basePrice != null ? Math.max(0, Math.round(num(data.basePrice, p.base_price))) : Number(p.base_price);
    const rating = data.rating != null ? clamp(Math.round(num(data.rating, p.rating)), 1, 100) : Number(p.rating);
    const imageUrl = data.imageUrl != null ? String(data.imageUrl).trim().slice(0, 300) : p.image_url;

    const { error: updErr } = await supabase
      .from('players')
      .update({ name, role, base_price: basePrice, rating, image_url: imageUrl })
      .eq('id', p.id);
    throwIfSupabaseError(updErr, AuctionError);
    await touchAuction(supabase, auction.id, now);
    return { playerId: p.id };
  }

  if (action === 'delete') {
    const { data: p, error: pErr } = await supabase
      .from('players')
      .select('*')
      .eq('id', data.playerId)
      .eq('auction_id', auction.id)
      .maybeSingle();
    throwIfSupabaseError(pErr, AuctionError);
    if (!p) throw new AuctionError(404, 'PLAYER_NOT_FOUND', 'Player not found');

    if (p.status === 'sold' || p.status === 'active') {
      throw new AuctionError(409, 'PLAYER_LOCKED', 'Cannot delete an active or sold player');
    }

    const { data: hasBids, error: bErr } = await supabase
      .from('bids')
      .select('id')
      .eq('player_id', p.id)
      .limit(1);
    throwIfSupabaseError(bErr, AuctionError);
    if (hasBids && hasBids.length) {
      throw new AuctionError(409, 'PLAYER_HAS_BIDS', 'Cannot delete a player with accepted bid history');
    }

    const { error: delErr } = await supabase.from('players').delete().eq('id', p.id);
    throwIfSupabaseError(delErr, AuctionError);
    await touchAuction(supabase, auction.id, now);
    return { deleted: true };
  }

  if (action === 'import') {
    const lines = String(data.text || '').split(/\r?\n/);
    let maxOrder = await getMaxPlayerSortOrder(supabase, auction.id);
    const rows = [];
    for (const raw of lines) {
      const line = raw.trim();
      if (!line) continue;
      const parts = line.split(/\t|,/).map((x) => x.trim());
      if (!parts[0]) continue;
      const base = parseAmount(parts[2], Number(auction.default_base), auction.unit);
      const rating = parts[3] != null && parts[3] !== ''
        ? clamp(Math.round(num(parts[3], auction.default_rating)), 1, 100)
        : Number(auction.default_rating);
      maxOrder++;
      rows.push({
        id: uid('pl_'),
        auction_id: auction.id,
        name: parts[0],
        role: parts[1] || '',
        base_price: base,
        rating,
        image_url: '',
        status: 'pending',
        sort_order: maxOrder
      });
    }
    if (rows.length) {
      const { error: insErr } = await supabase.from('players').insert(rows);
      throwIfSupabaseError(insErr, AuctionError);
    }
    await touchAuction(supabase, auction.id, now);
    return { added: rows.length };
  }

  if (action === 'requeue') {
    const { data: updated, error: reqErr } = await supabase
      .from('players')
      .update({ status: 'pending' })
      .eq('auction_id', auction.id)
      .in('status', ['unsold', 'skipped'])
      .select('id');
    throwIfSupabaseError(reqErr, AuctionError);
    const count = (updated || []).length;
    if (count > 0) {
      await touchAuction(supabase, auction.id, now);
      await logEvent(supabase, auction.id, 'pool', `Requeued ${count} unsold/skipped players`, null, now, 'admin');
    }
    return { requeued: count };
  }

  if (action === 'load_default') {
    const { data: lots, error: lotErr } = await supabase
      .from('auction_sessions')
      .select('id')
      .eq('auction_id', auction.id)
      .limit(1);
    throwIfSupabaseError(lotErr, AuctionError);
    if (lots && lots.length) {
      throw new AuctionError(409, 'AUCTION_STARTED', 'Reset auction first before replacing the player pool');
    }

    const { error: delErr } = await supabase.from('players').delete().eq('auction_id', auction.id);
    throwIfSupabaseError(delErr, AuctionError);

    const rows = DEFAULT_PLAYERS.map((p, idx) => ({
      id: uid('pl_'),
      auction_id: auction.id,
      name: p[0],
      role: p[1],
      base_price: p[2],
      rating: p[3],
      image_url: '',
      status: 'pending',
      sort_order: idx
    }));
    const { error: insErr } = await supabase.from('players').insert(rows);
    throwIfSupabaseError(insErr, AuctionError);

    await touchAuction(supabase, auction.id, now);
    return { loaded: DEFAULT_PLAYERS.length };
  }

  throw new AuctionError(400, 'UNKNOWN_PLAYER_ACTION', 'Unknown player action');
}

async function adminResetAuction(supabase) {
  const { data, error } = await supabase.rpc('reset_auction_atomic', {
    p_new_auction_id: uid('auc_'),
    p_event_id: uid('evt_'),
    p_now: Date.now()
  });
  throwIfSupabaseError(error, AuctionError);
  return data;
}

module.exports = {
  AuctionError,
  getActiveAuction,
  assembleStateFromSnapshot,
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
};
