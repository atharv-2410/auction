const { withTransaction } = require('./db');
const { DEFAULT_PLAYERS } = require('./default-pool');
const { uid, hashPin, generatePin, revokeTeamSessions } = require('./auth');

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

function getActiveAuction(db) {
  const row = db.prepare('SELECT * FROM auctions WHERE is_active = 1 LIMIT 1').get();
  if (!row) throw new AuctionError(500, 'NO_AUCTION', 'No active auction found');
  return row;
}

function computeTimerState(auction, now = Date.now()) {
  let remainingMs = auction.timer_remaining_ms;
  let status = auction.timer_status;
  if (status === 'running' && auction.timer_started_at != null) {
    remainingMs = Math.max(0, auction.timer_remaining_ms - (now - auction.timer_started_at));
    if (remainingMs === 0) {
      status = 'expired';
    }
  }
  return {
    durationSec: auction.timer_duration_sec,
    remainingMs,
    startedAt: status === 'running' ? auction.timer_started_at : null,
    status,
    serverTime: now
  };
}

function computePoolRanks(players, defaultRating) {
  const sorted = players.slice().sort((a, b) => {
    const ra = clamp(Math.round(num(a.rating, defaultRating)), 1, 100);
    const rb = clamp(Math.round(num(b.rating, defaultRating)), 1, 100);
    if (rb !== ra) return rb - ra;
    return (a.base_price - b.base_price) || collator.compare(a.name || '', b.name || '');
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
    try { saved = JSON.parse(auction.formation_json) || {}; } catch (_) {}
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

function buildAnalysis(auction, teams, players, purchases, poolRanks) {
  const roles = getRoleList(players);
  const targets = getFormationTargets(auction, roles);
  const maxSq = Math.max(1, auction.max_squad);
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
  const totalSoldPrice = soldPlayers.reduce((a, p) => a + purchaseByPlayer.get(p.id).price, 0);
  const totalSoldRating = soldPlayers.reduce((a, p) => a + poolRanks.get(p.id).rating, 0);
  const avgCostPerRating = totalSoldRating > 0 && totalSoldPrice > 0 ? totalSoldPrice / totalSoldRating : 0;

  const teamRows = teams.map((t) => {
    const teamPurs = purchasesByTeam.get(t.id) || [];
    const sq = teamPurs
      .map((pur) => ({ pur, p: playerMap.get(pur.player_id) }))
      .filter((x) => x.p);
    const sp = teamPurs.reduce((a, pur) => a + pur.price, 0);
    const rem = t.initial_purse - sp;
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
        colorIndex: t.color_index,
        initialPurse: t.initial_purse,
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

    let effScore = 75;
    if (sp === 0) {
      effScore = 100;
    } else if (avgCostPerRating > 0) {
      const teamCostPerRating = sp / totalRat;
      const relEff = avgCostPerRating / teamCostPerRating;
      effScore = clamp(75 + (relEff - 1) * 50, 20, 100);
    }
    const minNeeded = (maxSq - sq.length) * auction.default_base;
    if (sq.length < maxSq && rem < minNeeded) {
      gaps.push('Tight purse for open slots');
      effScore = Math.max(15, effScore - 10);
    }
    const valueScore = clamp(Math.round(effScore), 0, 100);
    const overall = clamp(Math.round(0.4 * qualityScore + 0.35 * formationScore + 0.25 * valueScore), 0, 100);

    return {
      teamId: t.id,
      teamName: t.name,
      shortCode: t.short_code,
      colorIndex: t.color_index,
      initialPurse: t.initial_purse,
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

  teamRows.sort((a, b) => {
    if (b.overall !== a.overall) return b.overall - a.overall;
    if (b.qualityScore !== a.qualityScore) return b.qualityScore - a.qualityScore;
    if (b.formationScore !== a.formationScore) return b.formationScore - a.formationScore;
    return a.spent - b.spent;
  });

  let lastOverall = null;
  let lastPlace = 0;
  teamRows.forEach((row, i) => {
    if (!row.squadCount) return;
    const place = row.overall === lastOverall ? lastPlace : i + 1;
    lastOverall = row.overall;
    lastPlace = place;
    row.place = place;
  });

  const playerRows = players.map((p) => {
    const info = poolRanks.get(p.id);
    const pur = purchaseByPlayer.get(p.id);
    const t = pur ? teamMap.get(pur.team_id) : null;
    let valueRatio = null;
    if (p.status === 'sold' && pur) {
      if (pur.price > 0 && avgCostPerRating > 0) {
        valueRatio = (info.rating * avgCostPerRating) / pur.price;
      } else if (pur.price === 0) {
        valueRatio = 9.99;
      }
    }
    return {
      id: p.id,
      name: p.name,
      role: p.role,
      basePrice: p.base_price,
      rating: info.rating,
      rank: info.rank,
      status: p.status,
      teamId: t ? t.id : null,
      teamName: t ? t.name : '',
      soldPrice: pur ? pur.price : null,
      valueRatio
    };
  }).sort((a, b) => (a.rank - b.rank) || collator.compare(a.name, b.name));

  const activeTeams = teamRows.filter((r) => r.squadCount > 0);
  const leader = activeTeams[0] || null;
  const bestFormation = activeTeams.slice().sort((a, b) => (b.formationScore - a.formationScore) || (b.overall - a.overall))[0] || null;
  const bestValueTeam = activeTeams.slice().sort((a, b) => (b.valueScore - a.valueScore) || (b.overall - a.overall))[0] || null;
  const topSteal = playerRows.filter((r) => r.status === 'sold' && r.valueRatio != null).sort((a, b) => (b.valueRatio - a.valueRatio) || (b.rating - a.rating))[0] || null;
  const topUnsold = playerRows.filter((r) => r.status === 'unsold').sort((a, b) => a.rank - b.rank)[0] || null;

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

function buildStateFor(db, session) {
  const now = Date.now();
  const auction = getActiveAuction(db);
  const teams = db.prepare(`
    SELECT id, auction_id, name, short_code, color_index, logo_url, initial_purse, sort_order
    FROM teams WHERE auction_id = ? ORDER BY sort_order ASC, created_at ASC
  `).all(auction.id);
  const players = db.prepare(`
    SELECT id, auction_id, name, role, base_price, rating, image_url, status, sort_order
    FROM players WHERE auction_id = ? ORDER BY sort_order ASC
  `).all(auction.id);
  const purchases = db.prepare(`
    SELECT id, lot_id, player_id, team_id, price, purchased_at
    FROM purchases WHERE auction_id = ? ORDER BY purchased_at ASC
  `).all(auction.id);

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
    spentByTeam.set(pur.team_id, (spentByTeam.get(pur.team_id) || 0) + pur.price);
    const p = playerMap.get(pur.player_id);
    if (p && squadByTeam.has(pur.team_id)) {
      const rk = poolRanks.get(p.id);
      squadByTeam.get(pur.team_id).push({
        playerId: p.id,
        name: p.name,
        role: p.role,
        basePrice: p.base_price,
        rating: rk.rating,
        rank: rk.rank,
        price: pur.price,
        purchasedAt: pur.purchased_at
      });
    }
  }

  let currentLot = null;
  let lotBids = [];
  if (auction.current_lot_id) {
    const lot = db.prepare('SELECT * FROM auction_lots WHERE id = ?').get(auction.current_lot_id);
    if (lot) {
      const p = playerMap.get(lot.player_id);
      const rk = p ? poolRanks.get(p.id) : { rank: 0, rating: auction.default_rating };
      const ht = lot.highest_team_id ? teamMap.get(lot.highest_team_id) : null;
      const nextValidBid = lot.highest_team_id ? lot.current_bid + auction.increment : (p ? p.base_price : 0);
      currentLot = {
        id: lot.id,
        lotNumber: lot.lot_number,
        status: lot.status,
        currentBid: lot.current_bid,
        nextValidBid,
        highestTeamId: ht ? ht.id : null,
        highestTeamName: ht ? ht.name : null,
        highestTeamColorIndex: ht ? ht.color_index : null,
        openedAt: lot.opened_at,
        closedAt: lot.closed_at,
        player: p ? {
          id: p.id,
          name: p.name,
          role: p.role,
          basePrice: p.base_price,
          rating: rk.rating,
          rank: rk.rank,
          imageUrl: p.image_url,
          status: p.status
        } : null
      };
      lotBids = db.prepare(`
        SELECT b.id, b.team_id AS teamId, t.name AS teamName, t.color_index AS teamColorIndex,
               b.amount, b.created_at AS createdAt
        FROM bids b
        JOIN teams t ON t.id = b.team_id
        WHERE b.lot_id = ?
        ORDER BY b.created_at DESC
        LIMIT 12
      `).all(lot.id);
    }
  }

  const lastClosedLot = !currentLot ? db.prepare(`
    SELECT l.id, l.status, l.current_bid, l.highest_team_id, l.closed_at,
           p.name AS player_name, p.role AS player_role, p.base_price, p.rating,
           t.name AS team_name, t.color_index AS team_color_index
    FROM auction_lots l
    JOIN players p ON p.id = l.player_id
    LEFT JOIN teams t ON t.id = l.highest_team_id
    WHERE l.auction_id = ? AND l.status IN ('sold', 'unsold', 'skipped')
    ORDER BY l.closed_at DESC, l.opened_at DESC
    LIMIT 1
  `).get(auction.id) : null;

  const recentEvents = db.prepare(`
    SELECT id, event_type AS eventType, message, created_at AS createdAt
    FROM auction_events
    WHERE auction_id = ?
    ORDER BY created_at DESC
    LIMIT 15
  `).all(auction.id);

  const counts = { total: players.length, pending: 0, sold: 0, unsold: 0, skipped: 0, active: 0 };
  for (const p of players) {
    if (counts[p.status] != null) counts[p.status]++;
  }

  const publicTeams = teams.map((t) => {
    const sp = spentByTeam.get(t.id) || 0;
    const sq = squadByTeam.get(t.id) || [];
    return {
      id: t.id,
      name: t.name,
      shortCode: t.short_code,
      colorIndex: t.color_index,
      logoUrl: t.logo_url,
      initialPurse: t.initial_purse,
      spent: sp,
      remainingPurse: t.initial_purse - sp,
      squadCount: sq.length,
      squad: (session && (session.role === 'admin' || session.team_id === t.id)) ? sq : undefined
    };
  });

  const payload = {
    serverTime: now,
    role: session ? session.role : 'public',
    auction: {
      id: auction.id,
      title: auction.title,
      status: auction.status,
      biddingStatus: auction.bidding_status,
      cur: auction.cur,
      unit: auction.unit,
      purse: auction.purse,
      maxSquad: auction.max_squad,
      increment: auction.increment,
      defaultBase: auction.default_base,
      defaultRating: auction.default_rating,
      orderMode: auction.order_mode,
      counts
    },
    timer: computeTimerState(auction, now),
    currentLot,
    lastClosedLot: lastClosedLot ? {
      id: lastClosedLot.id,
      status: lastClosedLot.status,
      price: lastClosedLot.current_bid,
      playerName: lastClosedLot.player_name,
      playerRole: lastClosedLot.player_role,
      teamName: lastClosedLot.team_name,
      teamColorIndex: lastClosedLot.team_color_index,
      closedAt: lastClosedLot.closed_at
    } : null,
    lotBids,
    teams: publicTeams,
    recentEvents
  };

  if (session && session.role === 'team') {
    const t = teamMap.get(session.team_id);
    if (t) {
      const sp = spentByTeam.get(t.id) || 0;
      const rem = t.initial_purse - sp;
      const sq = squadByTeam.get(t.id) || [];
      const myBids = db.prepare(`
        SELECT b.id, b.lot_id AS lotId, b.player_id AS playerId, p.name AS playerName,
               b.amount, b.created_at AS createdAt,
               l.status AS lotStatus, l.highest_team_id AS lotHighestTeamId
        FROM bids b
        JOIN players p ON p.id = b.player_id
        JOIN auction_lots l ON l.id = b.lot_id
        WHERE b.auction_id = ? AND b.team_id = ?
        ORDER BY b.created_at DESC
        LIMIT 50
      `).all(auction.id, t.id);

      let canBid = false;
      let bidBlockReason = '';
      if (auction.status !== 'live') bidBlockReason = auction.status === 'paused' ? 'Auction is paused' : 'Auction has not started';
      else if (!currentLot) bidBlockReason = 'Waiting for next player';
      else if (auction.bidding_status !== 'open') bidBlockReason = 'Bidding is currently ' + auction.bidding_status;
      else if (currentLot.highestTeamId === t.id) bidBlockReason = 'Your team leads';
      else if (sq.length >= auction.max_squad) bidBlockReason = 'Squad full';
      else if (rem < currentLot.nextValidBid) bidBlockReason = 'Insufficient purse';
      else canBid = true;

      payload.myTeam = {
        id: t.id,
        name: t.name,
        shortCode: t.short_code,
        colorIndex: t.color_index,
        logoUrl: t.logo_url,
        initialPurse: t.initial_purse,
        spent: sp,
        remainingPurse: rem,
        squadCount: sq.length,
        maxSquad: auction.max_squad,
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
        basePrice: p.base_price,
        rating: rk.rating,
        rank: rk.rank,
        imageUrl: p.image_url,
        status: p.status,
        teamId: tm ? tm.id : null,
        teamName: tm ? tm.name : '',
        soldPrice: pur ? pur.price : null
      };
    });
    payload.allBids = db.prepare(`
      SELECT b.id, b.lot_id AS lotId, b.player_id AS playerId, p.name AS playerName,
             b.team_id AS teamId, t.name AS teamName, b.amount, b.created_at AS createdAt
      FROM bids b
      JOIN players p ON p.id = b.player_id
      JOIN teams t ON t.id = b.team_id
      WHERE b.auction_id = ?
      ORDER BY b.created_at DESC
      LIMIT 100
    `).all(auction.id);
    payload.analysis = buildAnalysis(auction, teams, players, purchases, poolRanks);
  } else {
    // Public display gets summary analysis (no private team internals exposed)
    payload.analysis = buildAnalysis(auction, teams, players, purchases, poolRanks);
  }

  return payload;
}

function listPublicTeams(db) {
  const auction = getActiveAuction(db);
  return db.prepare(`
    SELECT t.id, t.name, t.short_code AS shortCode, t.color_index AS colorIndex, t.logo_url AS logoUrl,
           t.initial_purse AS initialPurse,
           COALESCE((SELECT SUM(p.price) FROM purchases p WHERE p.team_id = t.id), 0) AS spent,
           COALESCE((SELECT COUNT(*) FROM purchases p WHERE p.team_id = t.id), 0) AS squadCount
    FROM teams t
    WHERE t.auction_id = ?
    ORDER BY t.sort_order ASC, t.created_at ASC
  `).all(auction.id).map((t) => ({
    ...t,
    remainingPurse: t.initialPurse - t.spent
  }));
}

function logEvent(db, auctionId, eventType, message, meta = null, now = Date.now()) {
  db.prepare(`
    INSERT INTO auction_events (id, auction_id, event_type, message, meta_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(uid('evt_'), auctionId, eventType, message, meta ? JSON.stringify(meta) : null, now);
}

function placeBid(db, teamId, expectedBid) {
  return withTransaction(db, () => {
    const now = Date.now();
    const auction = getActiveAuction(db);
    if (auction.status !== 'live') {
      throw new AuctionError(409, 'AUCTION_NOT_LIVE', 'Auction is not live right now');
    }
    if (auction.bidding_status !== 'open' || !auction.current_lot_id) {
      throw new AuctionError(409, 'BIDDING_CLOSED', 'Bidding is not currently open');
    }
    const lot = db.prepare('SELECT * FROM auction_lots WHERE id = ?').get(auction.current_lot_id);
    if (!lot || lot.status !== 'open') {
      throw new AuctionError(409, 'LOT_NOT_OPEN', 'Current lot is not open for bidding');
    }
    const team = db.prepare('SELECT * FROM teams WHERE id = ? AND auction_id = ?').get(teamId, auction.id);
    if (!team) {
      throw new AuctionError(403, 'INVALID_TEAM', 'Authenticated team does not belong to this auction');
    }
    const player = db.prepare('SELECT * FROM players WHERE id = ?').get(lot.player_id);
    if (!player) {
      throw new AuctionError(404, 'PLAYER_MISSING', 'Current player not found');
    }

    if (expectedBid !== undefined && expectedBid !== null && Number(expectedBid) !== lot.current_bid) {
      throw new AuctionError(409, 'STALE_BID', 'A competing bid was accepted first. Updated to latest bid.');
    }
    if (lot.highest_team_id === team.id) {
      throw new AuctionError(409, 'ALREADY_HIGHEST', 'Your team already holds the highest bid');
    }

    const nextAmount = lot.highest_team_id ? (lot.current_bid + auction.increment) : player.base_price;
    const stats = db.prepare(`
      SELECT COUNT(*) AS cnt, COALESCE(SUM(price), 0) AS spent
      FROM purchases WHERE auction_id = ? AND team_id = ?
    `).get(auction.id, team.id);

    if (stats.cnt >= auction.max_squad) {
      throw new AuctionError(409, 'SQUAD_FULL', `${team.name} has reached the max squad limit (${auction.max_squad})`);
    }
    const remainingPurse = team.initial_purse - stats.spent;
    if (remainingPurse < nextAmount) {
      throw new AuctionError(409, 'INSUFFICIENT_PURSE', `${team.name} has insufficient purse (${remainingPurse}) for bid ${nextAmount}`);
    }

    const bidId = uid('bid_');
    db.prepare(`
      INSERT INTO bids (id, auction_id, lot_id, player_id, team_id, amount, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(bidId, auction.id, lot.id, player.id, team.id, nextAmount, now);

    db.prepare(`
      UPDATE auction_lots SET current_bid = ?, highest_team_id = ? WHERE id = ?
    `).run(nextAmount, team.id, lot.id);

    db.prepare('UPDATE auctions SET updated_at = ? WHERE id = ?').run(now, auction.id);
    logEvent(db, auction.id, 'bid', `${team.name} bid ${nextAmount} for ${player.name}`, {
      bidId, teamId: team.id, playerId: player.id, amount: nextAmount
    }, now);

    return { bidId, amount: nextAmount, teamId: team.id, teamName: team.name, playerId: player.id };
  });
}

function adminLifecycle(db, action) {
  return withTransaction(db, () => {
    const now = Date.now();
    const auction = getActiveAuction(db);

    if (action === 'start_auction') {
      db.prepare("UPDATE auctions SET status = 'live', updated_at = ? WHERE id = ?").run(now, auction.id);
      logEvent(db, auction.id, 'lifecycle', 'Auction started by admin', null, now);
    } else if (action === 'pause_auction') {
      let rem = auction.timer_remaining_ms;
      let tStatus = auction.timer_status;
      if (tStatus === 'running' && auction.timer_started_at != null) {
        rem = Math.max(0, rem - (now - auction.timer_started_at));
        tStatus = rem === 0 ? 'expired' : 'paused';
      }
      const nextBidStatus = auction.bidding_status === 'open' ? 'paused' : auction.bidding_status;
      db.prepare(`
        UPDATE auctions SET status = 'paused', bidding_status = ?, timer_remaining_ms = ?, timer_started_at = NULL, timer_status = ?, updated_at = ?
        WHERE id = ?
      `).run(nextBidStatus, rem, tStatus, now, auction.id);
      if (auction.current_lot_id && auction.bidding_status === 'open') {
        db.prepare("UPDATE auction_lots SET status = 'paused' WHERE id = ?").run(auction.current_lot_id);
      }
      logEvent(db, auction.id, 'lifecycle', 'Auction paused by admin', null, now);
    } else if (action === 'resume_auction') {
      db.prepare("UPDATE auctions SET status = 'live', updated_at = ? WHERE id = ?").run(now, auction.id);
      logEvent(db, auction.id, 'lifecycle', 'Auction resumed by admin', null, now);
    } else if (action === 'start_bidding') {
      if (!auction.current_lot_id) throw new AuctionError(409, 'NO_PLAYER', 'Select a player first');
      db.prepare("UPDATE auctions SET status = 'live', bidding_status = 'open', updated_at = ? WHERE id = ?").run(now, auction.id);
      db.prepare("UPDATE auction_lots SET status = 'open' WHERE id = ?").run(auction.current_lot_id);
      logEvent(db, auction.id, 'bidding', 'Bidding opened', { lotId: auction.current_lot_id }, now);
    } else if (action === 'pause_bidding') {
      if (!auction.current_lot_id) throw new AuctionError(409, 'NO_PLAYER', 'No active player');
      let rem = auction.timer_remaining_ms;
      let tStatus = auction.timer_status;
      if (tStatus === 'running' && auction.timer_started_at != null) {
        rem = Math.max(0, rem - (now - auction.timer_started_at));
        tStatus = rem === 0 ? 'expired' : 'paused';
      }
      db.prepare(`
        UPDATE auctions SET bidding_status = 'paused', timer_remaining_ms = ?, timer_started_at = NULL, timer_status = ?, updated_at = ?
        WHERE id = ?
      `).run(rem, tStatus, now, auction.id);
      db.prepare("UPDATE auction_lots SET status = 'paused' WHERE id = ?").run(auction.current_lot_id);
      logEvent(db, auction.id, 'bidding', 'Bidding paused', { lotId: auction.current_lot_id }, now);
    } else if (action === 'resume_bidding') {
      if (!auction.current_lot_id) throw new AuctionError(409, 'NO_PLAYER', 'No active player');
      db.prepare("UPDATE auctions SET status = 'live', bidding_status = 'open', updated_at = ? WHERE id = ?").run(now, auction.id);
      db.prepare("UPDATE auction_lots SET status = 'open' WHERE id = ?").run(auction.current_lot_id);
      logEvent(db, auction.id, 'bidding', 'Bidding resumed', { lotId: auction.current_lot_id }, now);
    } else if (action === 'close_bidding') {
      if (!auction.current_lot_id) throw new AuctionError(409, 'NO_PLAYER', 'No active player');
      let rem = auction.timer_remaining_ms;
      let tStatus = auction.timer_status;
      if (tStatus === 'running' && auction.timer_started_at != null) {
        rem = Math.max(0, rem - (now - auction.timer_started_at));
        tStatus = rem === 0 ? 'expired' : 'paused';
      }
      db.prepare(`
        UPDATE auctions SET bidding_status = 'closed', timer_remaining_ms = ?, timer_started_at = NULL, timer_status = ?, updated_at = ?
        WHERE id = ?
      `).run(rem, tStatus, now, auction.id);
      db.prepare("UPDATE auction_lots SET status = 'closed' WHERE id = ?").run(auction.current_lot_id);
      logEvent(db, auction.id, 'bidding', 'Bidding closed — awaiting admin decision', { lotId: auction.current_lot_id }, now);
    } else {
      throw new AuctionError(400, 'UNKNOWN_ACTION', 'Unknown lifecycle action');
    }
  });
}

function adminSelectPlayer(db, playerId = null, autoOpen = false) {
  return withTransaction(db, () => {
    const now = Date.now();
    const auction = getActiveAuction(db);

    if (auction.current_lot_id) {
      const curLot = db.prepare('SELECT * FROM auction_lots WHERE id = ?').get(auction.current_lot_id);
      if (curLot && !['sold', 'unsold', 'skipped'].includes(curLot.status)) {
        throw new AuctionError(409, 'LOT_ACTIVE', 'Resolve the current player (SOLD, UNSOLD, or SKIP) before selecting the next player');
      }
    }

    let chosen = null;
    if (playerId) {
      chosen = db.prepare('SELECT * FROM players WHERE id = ? AND auction_id = ?').get(playerId, auction.id);
      if (!chosen) throw new AuctionError(404, 'PLAYER_NOT_FOUND', 'Player not found');
      if (chosen.status === 'sold') throw new AuctionError(409, 'ALREADY_SOLD', 'Player is already sold');
    } else {
      const pend = db.prepare(`
        SELECT * FROM players WHERE auction_id = ? AND status = 'pending' ORDER BY sort_order ASC
      `).all(auction.id);
      if (!pend.length) throw new AuctionError(409, 'POOL_EMPTY', 'No pending players left in the pool');
      chosen = auction.order_mode === 'random'
        ? pend[Math.floor(Math.random() * pend.length)]
        : pend[0];
    }

    const lotCount = db.prepare('SELECT COUNT(*) AS cnt FROM auction_lots WHERE auction_id = ?').get(auction.id).cnt;
    const lotId = uid('lot_');
    const lotStatus = autoOpen ? 'open' : 'ready';
    const bidStatus = autoOpen ? 'open' : 'idle';
    const aucStatus = autoOpen ? 'live' : auction.status;

    db.prepare("UPDATE players SET status = 'active' WHERE id = ?").run(chosen.id);
    db.prepare(`
      INSERT INTO auction_lots (id, auction_id, player_id, lot_number, status, current_bid, highest_team_id, opened_at)
      VALUES (?, ?, ?, ?, ?, 0, NULL, ?)
    `).run(lotId, auction.id, chosen.id, lotCount + 1, lotStatus, now);

    db.prepare(`
      UPDATE auctions
      SET current_lot_id = ?, status = ?, bidding_status = ?,
          timer_remaining_ms = timer_duration_sec * 1000, timer_started_at = NULL, timer_status = 'idle', updated_at = ?
      WHERE id = ?
    `).run(lotId, aucStatus, bidStatus, now, auction.id);

    logEvent(db, auction.id, 'lot', `On the block: ${chosen.name} (${chosen.role || 'Player'}, Base ${chosen.base_price})`, {
      lotId, playerId: chosen.id
    }, now);
    return { lotId, playerId: chosen.id };
  });
}

function adminResolveLot(db, resolution) {
  return withTransaction(db, () => {
    const now = Date.now();
    const auction = getActiveAuction(db);
    if (!auction.current_lot_id) {
      throw new AuctionError(409, 'NO_ACTIVE_LOT', 'No player is currently on the block');
    }
    const lot = db.prepare('SELECT * FROM auction_lots WHERE id = ?').get(auction.current_lot_id);
    if (!lot) throw new AuctionError(404, 'LOT_MISSING', 'Active lot not found');
    const player = db.prepare('SELECT * FROM players WHERE id = ?').get(lot.player_id);

    if (resolution === 'sold') {
      if (!lot.highest_team_id || lot.current_bid <= 0) {
        throw new AuctionError(409, 'NO_BIDS', 'Cannot mark SOLD with no accepted bids');
      }
      const team = db.prepare('SELECT * FROM teams WHERE id = ?').get(lot.highest_team_id);
      const stats = db.prepare(`
        SELECT COUNT(*) AS cnt, COALESCE(SUM(price), 0) AS spent
        FROM purchases WHERE auction_id = ? AND team_id = ?
      `).get(auction.id, team.id);
      if (stats.cnt >= auction.max_squad) {
        throw new AuctionError(409, 'SQUAD_FULL', `${team.name} squad is full`);
      }
      if (team.initial_purse - stats.spent < lot.current_bid) {
        throw new AuctionError(409, 'INSUFFICIENT_PURSE', `${team.name} has insufficient purse`);
      }
      db.prepare(`
        INSERT INTO purchases (id, auction_id, lot_id, player_id, team_id, price, purchased_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(uid('pur_'), auction.id, lot.id, player.id, team.id, lot.current_bid, now);
      db.prepare("UPDATE players SET status = 'sold' WHERE id = ?").run(player.id);
      db.prepare("UPDATE auction_lots SET status = 'sold', closed_at = ? WHERE id = ?").run(now, lot.id);
      logEvent(db, auction.id, 'sold', `${player.name} SOLD to ${team.name} for ${lot.current_bid}`, {
        playerId: player.id, teamId: team.id, price: lot.current_bid
      }, now);
    } else if (resolution === 'unsold') {
      db.prepare("UPDATE players SET status = 'unsold' WHERE id = ?").run(player.id);
      db.prepare("UPDATE auction_lots SET status = 'unsold', closed_at = ? WHERE id = ?").run(now, lot.id);
      logEvent(db, auction.id, 'unsold', `${player.name} went UNSOLD`, { playerId: player.id }, now);
    } else if (resolution === 'skipped') {
      db.prepare("UPDATE players SET status = 'skipped' WHERE id = ?").run(player.id);
      db.prepare("UPDATE auction_lots SET status = 'skipped', closed_at = ? WHERE id = ?").run(now, lot.id);
      logEvent(db, auction.id, 'skipped', `${player.name} was skipped`, { playerId: player.id }, now);
    } else {
      throw new AuctionError(400, 'INVALID_RESOLUTION', 'Invalid resolution');
    }

    db.prepare(`
      UPDATE auctions
      SET current_lot_id = NULL, bidding_status = 'idle',
          timer_remaining_ms = timer_duration_sec * 1000, timer_started_at = NULL, timer_status = 'idle', updated_at = ?
      WHERE id = ?
    `).run(now, auction.id);
  });
}

function adminTimerAction(db, action, durationSec) {
  return withTransaction(db, () => {
    const now = Date.now();
    const auction = getActiveAuction(db);

    if (action === 'configure') {
      const sec = clamp(Math.round(num(durationSec, 30)), 1, 600);
      if (auction.timer_status === 'idle') {
        db.prepare('UPDATE auctions SET timer_duration_sec = ?, timer_remaining_ms = ?, updated_at = ? WHERE id = ?')
          .run(sec, sec * 1000, now, auction.id);
      } else {
        db.prepare('UPDATE auctions SET timer_duration_sec = ?, updated_at = ? WHERE id = ?')
          .run(sec, now, auction.id);
      }
      return;
    }

    if (action === 'start') {
      const rem = auction.timer_status === 'paused' && auction.timer_remaining_ms > 0
        ? auction.timer_remaining_ms
        : auction.timer_duration_sec * 1000;
      db.prepare(`
        UPDATE auctions SET timer_remaining_ms = ?, timer_started_at = ?, timer_status = 'running', updated_at = ?
        WHERE id = ?
      `).run(rem, now, now, auction.id);
    } else if (action === 'pause') {
      if (auction.timer_status !== 'running' || auction.timer_started_at == null) return;
      const rem = Math.max(0, auction.timer_remaining_ms - (now - auction.timer_started_at));
      const nextStatus = rem === 0 ? 'expired' : 'paused';
      db.prepare(`
        UPDATE auctions SET timer_remaining_ms = ?, timer_started_at = NULL, timer_status = ?, updated_at = ?
        WHERE id = ?
      `).run(rem, nextStatus, now, auction.id);
    } else if (action === 'resume') {
      if (auction.timer_status !== 'paused' || auction.timer_remaining_ms <= 0) {
        throw new AuctionError(409, 'TIMER_NOT_PAUSED', 'Timer is not paused with remaining time');
      }
      db.prepare(`
        UPDATE auctions SET timer_started_at = ?, timer_status = 'running', updated_at = ?
        WHERE id = ?
      `).run(now, now, auction.id);
    } else if (action === 'reset') {
      db.prepare(`
        UPDATE auctions SET timer_remaining_ms = timer_duration_sec * 1000, timer_started_at = NULL, timer_status = 'idle', updated_at = ?
        WHERE id = ?
      `).run(now, auction.id);
    } else {
      throw new AuctionError(400, 'INVALID_TIMER_ACTION', 'Unknown timer action');
    }
  });
}

function adminUpdateSettings(db, patch) {
  return withTransaction(db, () => {
    const now = Date.now();
    const auction = getActiveAuction(db);
    const cur = patch.cur != null ? String(patch.cur).slice(0, 8) : auction.cur;
    const unit = patch.unit != null ? String(patch.unit).slice(0, 16) : auction.unit;
    const title = patch.title != null ? String(patch.title).trim().slice(0, 80) || auction.title : auction.title;
    const purse = patch.purse != null ? Math.max(1, Math.round(num(patch.purse, auction.purse))) : auction.purse;
    const maxSquad = patch.maxSquad != null ? clamp(Math.round(num(patch.maxSquad, auction.max_squad)), 1, 50) : auction.max_squad;
    const increment = patch.increment != null ? Math.max(1, Math.round(num(patch.increment, auction.increment))) : auction.increment;
    const defaultBase = patch.defaultBase != null ? Math.max(0, Math.round(num(patch.defaultBase, auction.default_base))) : auction.default_base;
    const defaultRating = patch.defaultRating != null ? clamp(Math.round(num(patch.defaultRating, auction.default_rating)), 1, 100) : auction.default_rating;
    const orderMode = patch.orderMode === 'random' ? 'random' : (patch.orderMode === 'listed' ? 'listed' : auction.order_mode);
    const timerDurationSec = patch.timerDurationSec != null ? clamp(Math.round(num(patch.timerDurationSec, auction.timer_duration_sec)), 1, 600) : auction.timer_duration_sec;
    const formationJson = patch.formation !== undefined
      ? (patch.formation === null ? null : JSON.stringify(patch.formation))
      : auction.formation_json;

    db.prepare(`
      UPDATE auctions
      SET title = ?, cur = ?, unit = ?, purse = ?, max_squad = ?, increment = ?,
          default_base = ?, default_rating = ?, order_mode = ?, formation_json = ?,
          timer_duration_sec = ?,
          timer_remaining_ms = CASE WHEN timer_status = 'idle' THEN ? * 1000 ELSE timer_remaining_ms END,
          updated_at = ?
      WHERE id = ?
    `).run(title, cur, unit, purse, maxSquad, increment, defaultBase, defaultRating, orderMode, formationJson, timerDurationSec, timerDurationSec, now, auction.id);

    if (patch.purse != null && purse !== auction.purse) {
      db.prepare('UPDATE teams SET initial_purse = ? WHERE auction_id = ?').run(purse, auction.id);
    }
  });
}

function createTeamRecord(db, auction, data, now) {
  const count = db.prepare('SELECT COUNT(*) AS cnt FROM teams WHERE auction_id = ?').get(auction.id).cnt;
  if (count >= 20) throw new AuctionError(409, 'MAX_TEAMS', 'Maximum 20 teams supported');
  const name = String(data.name || '').trim();
  if (!name || name.length < 2 || name.length > 40) {
    throw new AuctionError(400, 'INVALID_NAME', 'Team name must be 2–40 characters');
  }
  const dup = db.prepare('SELECT id FROM teams WHERE auction_id = ? AND LOWER(name) = LOWER(?)').get(auction.id, name);
  if (dup) throw new AuctionError(409, 'DUPLICATE_TEAM', 'A team with this name already exists');

  const derivedCode = name.split(/\s+/).map((w) => w[0]).join('').replace(/[^A-Za-z0-9]/g, '').slice(0, 3).toUpperCase()
    || name.replace(/[^A-Za-z0-9]/g, '').slice(0, 3).toUpperCase()
    || `T${count + 1}`;
  const shortCode = String(data.shortCode || '').trim().replace(/[^A-Za-z0-9]/g, '').slice(0, 4).toUpperCase() || derivedCode;
  const colorIndex = data.colorIndex != null ? Math.abs(Math.round(num(data.colorIndex, count))) % 12 : (count % 12);
  const initialPurse = data.initialPurse != null ? Math.max(1, Math.round(num(data.initialPurse, auction.purse))) : auction.purse;
  const rawPin = data.pin != null && String(data.pin).trim() !== '' ? String(data.pin).trim() : generatePin(4);
  if (!/^\d{4,10}$/.test(rawPin)) throw new AuctionError(400, 'INVALID_PIN', 'PIN must be 4–10 digits');

  const teamId = uid('tm_');
  db.prepare(`
    INSERT INTO teams (id, auction_id, name, short_code, color_index, logo_url, initial_purse, sort_order, created_at)
    VALUES (?, ?, ?, ?, ?, '', ?, ?, ?)
  `).run(teamId, auction.id, name, shortCode, colorIndex, initialPurse, count, now);

  db.prepare('INSERT INTO team_credentials (team_id, pin_hash, pin_updated_at) VALUES (?, ?, ?)')
    .run(teamId, hashPin(rawPin), now);

  return { teamId, teamName: name, shortCode, colorIndex, generatedPin: data.pin ? null : rawPin };
}

function signupTeam(db, data) {
  return withTransaction(db, () => {
    const now = Date.now();
    const auction = getActiveAuction(db);
    const pin = String(data.pin || '').trim();
    if (!/^\d{4,10}$/.test(pin)) {
      throw new AuctionError(400, 'INVALID_PIN', 'PIN must be 4–10 digits');
    }
    if (data.confirmPin != null && String(data.confirmPin).trim() !== pin) {
      throw new AuctionError(400, 'PIN_MISMATCH', 'PIN and Confirm PIN do not match');
    }
    const created = createTeamRecord(db, auction, {
      name: data.name,
      shortCode: data.shortCode,
      colorIndex: data.colorIndex,
      pin
    }, now);
    logEvent(db, auction.id, 'team', `Team signed up: ${created.teamName}`, { teamId: created.teamId }, now);
    return created;
  });
}

function adminManageTeam(db, action, data) {
  return withTransaction(db, () => {
    const now = Date.now();
    const auction = getActiveAuction(db);

    if (action === 'add') {
      const count = db.prepare('SELECT COUNT(*) AS cnt FROM teams WHERE auction_id = ?').get(auction.id).cnt;
      const created = createTeamRecord(db, auction, {
        name: data.name || `Team ${count + 1}`,
        shortCode: data.shortCode,
        colorIndex: data.colorIndex,
        initialPurse: data.initialPurse,
        pin: data.pin
      }, now);
      logEvent(db, auction.id, 'team', `Team added: ${created.teamName}`, { teamId: created.teamId }, now);
      return { teamId: created.teamId, generatedPin: created.generatedPin };
    }

    if (action === 'update') {
      const team = db.prepare('SELECT * FROM teams WHERE id = ? AND auction_id = ?').get(data.teamId, auction.id);
      if (!team) throw new AuctionError(404, 'TEAM_NOT_FOUND', 'Team not found');
      const name = data.name != null ? String(data.name).trim() : team.name;
      if (!name) throw new AuctionError(400, 'INVALID_NAME', 'Team name cannot be empty');
      const shortCode = data.shortCode != null ? String(data.shortCode).trim().slice(0, 4).toUpperCase() : team.short_code;
      const colorIndex = data.colorIndex != null ? Math.round(num(data.colorIndex, team.color_index)) : team.color_index;
      const initialPurse = data.initialPurse != null ? Math.max(1, Math.round(num(data.initialPurse, team.initial_purse))) : team.initial_purse;
      const logoUrl = data.logoUrl != null ? String(data.logoUrl).trim().slice(0, 300) : team.logo_url;
      try {
        db.prepare(`
          UPDATE teams SET name = ?, short_code = ?, color_index = ?, logo_url = ?, initial_purse = ? WHERE id = ?
        `).run(name, shortCode || team.short_code, colorIndex, logoUrl, initialPurse, team.id);
      } catch (e) {
        if (/UNIQUE/i.test(e.message)) throw new AuctionError(409, 'DUPLICATE_TEAM', 'Team name already exists');
        throw e;
      }
      return { teamId: team.id };
    }

    if (action === 'delete') {
      const team = db.prepare('SELECT * FROM teams WHERE id = ? AND auction_id = ?').get(data.teamId, auction.id);
      if (!team) throw new AuctionError(404, 'TEAM_NOT_FOUND', 'Team not found');
      const hasPur = db.prepare('SELECT 1 FROM purchases WHERE team_id = ? LIMIT 1').get(team.id);
      const hasBid = db.prepare('SELECT 1 FROM bids WHERE team_id = ? LIMIT 1').get(team.id);
      if (hasPur || hasBid) {
        throw new AuctionError(409, 'TEAM_HAS_HISTORY', 'Cannot delete a team with purchases or accepted bids in the current auction');
      }
      revokeTeamSessions(db, team.id);
      db.prepare('DELETE FROM teams WHERE id = ?').run(team.id);
      logEvent(db, auction.id, 'team', `Team removed: ${team.name}`, null, now);
      return { deleted: true };
    }

    if (action === 'set_pin') {
      const team = db.prepare('SELECT * FROM teams WHERE id = ? AND auction_id = ?').get(data.teamId, auction.id);
      if (!team) throw new AuctionError(404, 'TEAM_NOT_FOUND', 'Team not found');
      const custom = data.pin != null && String(data.pin).trim() !== '';
      const rawPin = custom ? String(data.pin).trim() : generatePin(4);
      if (!/^\d{4,10}$/.test(rawPin)) throw new AuctionError(400, 'INVALID_PIN', 'PIN must be 4–10 digits');
      db.prepare(`
        INSERT INTO team_credentials (team_id, pin_hash, pin_updated_at) VALUES (?, ?, ?)
        ON CONFLICT(team_id) DO UPDATE SET pin_hash = excluded.pin_hash, pin_updated_at = excluded.pin_updated_at
      `).run(team.id, hashPin(rawPin), now);
      revokeTeamSessions(db, team.id);
      logEvent(db, auction.id, 'security', `PIN rotated for ${team.name}`, { teamId: team.id }, now);
      return { teamId: team.id, teamName: team.name, generatedPin: custom ? null : rawPin };
    }

    throw new AuctionError(400, 'UNKNOWN_TEAM_ACTION', 'Unknown team action');
  });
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

function adminManagePlayers(db, action, data) {
  return withTransaction(db, () => {
    const now = Date.now();
    const auction = getActiveAuction(db);

    if (action === 'add') {
      const maxOrder = db.prepare('SELECT COALESCE(MAX(sort_order), -1) AS m FROM players WHERE auction_id = ?').get(auction.id).m;
      const id = uid('pl_');
      const name = String(data.name || 'New Player').trim();
      const role = String(data.role || '').trim();
      const base = Math.max(0, Math.round(num(data.basePrice, auction.default_base)));
      const rating = clamp(Math.round(num(data.rating, auction.default_rating)), 1, 100);
      const imageUrl = String(data.imageUrl || '').trim().slice(0, 300);
      db.prepare(`
        INSERT INTO players (id, auction_id, name, role, base_price, rating, image_url, status, sort_order)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)
      `).run(id, auction.id, name, role, base, rating, imageUrl, maxOrder + 1);
      return { playerId: id };
    }

    if (action === 'update') {
      const p = db.prepare('SELECT * FROM players WHERE id = ? AND auction_id = ?').get(data.playerId, auction.id);
      if (!p) throw new AuctionError(404, 'PLAYER_NOT_FOUND', 'Player not found');
      const name = data.name != null ? String(data.name).trim() || p.name : p.name;
      const role = data.role != null ? String(data.role).trim() : p.role;
      const basePrice = data.basePrice != null ? Math.max(0, Math.round(num(data.basePrice, p.base_price))) : p.base_price;
      const rating = data.rating != null ? clamp(Math.round(num(data.rating, p.rating)), 1, 100) : p.rating;
      const imageUrl = data.imageUrl != null ? String(data.imageUrl).trim().slice(0, 300) : p.image_url;
      db.prepare('UPDATE players SET name = ?, role = ?, base_price = ?, rating = ?, image_url = ? WHERE id = ?')
        .run(name, role, basePrice, rating, imageUrl, p.id);
      return { playerId: p.id };
    }

    if (action === 'delete') {
      const p = db.prepare('SELECT * FROM players WHERE id = ? AND auction_id = ?').get(data.playerId, auction.id);
      if (!p) throw new AuctionError(404, 'PLAYER_NOT_FOUND', 'Player not found');
      if (p.status === 'sold' || p.status === 'active') {
        throw new AuctionError(409, 'PLAYER_LOCKED', 'Cannot delete an active or sold player');
      }
      const hasBids = db.prepare('SELECT 1 FROM bids WHERE player_id = ? LIMIT 1').get(p.id);
      if (hasBids) {
        throw new AuctionError(409, 'PLAYER_HAS_BIDS', 'Cannot delete a player with accepted bid history');
      }
      db.prepare('DELETE FROM players WHERE id = ?').run(p.id);
      return { deleted: true };
    }

    if (action === 'import') {
      const lines = String(data.text || '').split(/\r?\n/);
      let maxOrder = db.prepare('SELECT COALESCE(MAX(sort_order), -1) AS m FROM players WHERE auction_id = ?').get(auction.id).m;
      const ins = db.prepare(`
        INSERT INTO players (id, auction_id, name, role, base_price, rating, image_url, status, sort_order)
        VALUES (?, ?, ?, ?, ?, ?, '', 'pending', ?)
      `);
      let added = 0;
      for (const raw of lines) {
        const line = raw.trim();
        if (!line) continue;
        const parts = line.split(/\t|,/).map((x) => x.trim());
        if (!parts[0]) continue;
        const base = parseAmount(parts[2], auction.default_base, auction.unit);
        const rating = parts[3] != null && parts[3] !== ''
          ? clamp(Math.round(num(parts[3], auction.default_rating)), 1, 100)
          : auction.default_rating;
        maxOrder++;
        ins.run(uid('pl_'), auction.id, parts[0], parts[1] || '', base, rating, maxOrder);
        added++;
      }
      return { added };
    }

    if (action === 'requeue') {
      const res = db.prepare(`
        UPDATE players SET status = 'pending' WHERE auction_id = ? AND status IN ('unsold', 'skipped')
      `).run(auction.id);
      if (res.changes > 0) {
        logEvent(db, auction.id, 'pool', `Requeued ${res.changes} unsold/skipped players`, null, now);
      }
      return { requeued: res.changes };
    }

    if (action === 'load_default') {
      const hasLots = db.prepare('SELECT 1 FROM auction_lots WHERE auction_id = ? LIMIT 1').get(auction.id);
      if (hasLots) {
        throw new AuctionError(409, 'AUCTION_STARTED', 'Reset auction first before replacing the player pool');
      }
      db.prepare('DELETE FROM players WHERE auction_id = ?').run(auction.id);
      const ins = db.prepare(`
        INSERT INTO players (id, auction_id, name, role, base_price, rating, image_url, status, sort_order)
        VALUES (?, ?, ?, ?, ?, ?, '', 'pending', ?)
      `);
      DEFAULT_PLAYERS.forEach((p, idx) => {
        ins.run(uid('pl_'), auction.id, p[0], p[1], p[2], p[3], idx);
      });
      return { loaded: DEFAULT_PLAYERS.length };
    }

    throw new AuctionError(400, 'UNKNOWN_PLAYER_ACTION', 'Unknown player action');
  });
}

function adminResetAuction(db) {
  return withTransaction(db, () => {
    const now = Date.now();
    const old = getActiveAuction(db);
    const oldTeams = db.prepare(`
      SELECT t.*, tc.pin_hash, tc.pin_updated_at
      FROM teams t
      JOIN team_credentials tc ON tc.team_id = t.id
      WHERE t.auction_id = ?
      ORDER BY t.sort_order ASC
    `).all(old.id);
    const oldPlayers = db.prepare(`
      SELECT * FROM players WHERE auction_id = ? ORDER BY sort_order ASC
    `).all(old.id);

    // Archive old auction while preserving all historical bids, lots, purchases, and events untouched
    db.prepare("UPDATE auctions SET is_active = 0, status = 'completed', bidding_status = 'closed', updated_at = ? WHERE id = ?")
      .run(now, old.id);

    const newAuctionId = uid('auc_');
    db.prepare(`
      INSERT INTO auctions (
        id, title, is_active, status, bidding_status, cur, unit, purse, max_squad,
        increment, default_base, default_rating, order_mode, formation_json,
        timer_duration_sec, timer_remaining_ms, timer_started_at, timer_status, created_at, updated_at
      ) VALUES (?, ?, 1, 'setup', 'idle', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'idle', ?, ?)
    `).run(
      newAuctionId, old.title, old.cur, old.unit, old.purse, old.max_squad,
      old.increment, old.default_base, old.default_rating, old.order_mode, old.formation_json,
      old.timer_duration_sec, old.timer_duration_sec * 1000, now, now
    );

    const insTeam = db.prepare(`
      INSERT INTO teams (id, auction_id, name, short_code, color_index, logo_url, initial_purse, sort_order, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insCred = db.prepare('INSERT INTO team_credentials (team_id, pin_hash, pin_updated_at) VALUES (?, ?, ?)');
    for (const t of oldTeams) {
      const newTeamId = uid('tm_');
      insTeam.run(newTeamId, newAuctionId, t.name, t.short_code, t.color_index, t.logo_url, t.initial_purse, t.sort_order, now);
      insCred.run(newTeamId, t.pin_hash, t.pin_updated_at);
    }

    // Revoke active team sessions since team IDs moved to the fresh auction
    db.prepare("UPDATE sessions SET revoked = 1 WHERE role = 'team'").run();

    const insPlayer = db.prepare(`
      INSERT INTO players (id, auction_id, name, role, base_price, rating, image_url, status, sort_order)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)
    `);
    for (const p of oldPlayers) {
      insPlayer.run(uid('pl_'), newAuctionId, p.name, p.role, p.base_price, p.rating, p.image_url, p.sort_order);
    }

    logEvent(db, newAuctionId, 'system', 'New auction round started (previous bid history preserved)', { previousAuctionId: old.id }, now);
    return { newAuctionId };
  });
}

module.exports = {
  AuctionError,
  getActiveAuction,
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
