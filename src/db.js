const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { DEFAULT_PLAYERS, DEFAULT_TEAMS } = require('./default-pool');
const { uid, hashPin, generatePin } = require('./auth');

function openDatabase(dbPath) {
  const target = dbPath || process.env.DB_PATH || path.join(process.cwd(), 'data', 'auction.db');
  if (target !== ':memory:') {
    fs.mkdirSync(path.dirname(target), { recursive: true });
  }
  const db = new DatabaseSync(target);
  if (target !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL;');
  }
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');
  migrate(db);
  seedIfEmpty(db, target);
  return db;
}

function withTransaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const res = fn();
    db.exec('COMMIT');
    return res;
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch (_) {}
    throw err;
  }
}

function migrate(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      applied_at INTEGER NOT NULL
    );
  `);

  const applied = new Set(
    db.prepare('SELECT version FROM schema_migrations').all().map((r) => r.version)
  );

  if (!applied.has(1)) {
    withTransaction(db, () => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS auctions (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL DEFAULT 'Player Auction Desk',
          is_active INTEGER NOT NULL DEFAULT 1,
          status TEXT NOT NULL DEFAULT 'setup',
          bidding_status TEXT NOT NULL DEFAULT 'idle',
          cur TEXT NOT NULL DEFAULT '₹',
          unit TEXT NOT NULL DEFAULT 'Lakh',
          purse INTEGER NOT NULL DEFAULT 10000,
          max_squad INTEGER NOT NULL DEFAULT 6,
          increment INTEGER NOT NULL DEFAULT 25,
          default_base INTEGER NOT NULL DEFAULT 50,
          default_rating INTEGER NOT NULL DEFAULT 75,
          order_mode TEXT NOT NULL DEFAULT 'listed',
          formation_json TEXT,
          timer_duration_sec INTEGER NOT NULL DEFAULT 30,
          timer_remaining_ms INTEGER NOT NULL DEFAULT 30000,
          timer_started_at INTEGER,
          timer_status TEXT NOT NULL DEFAULT 'idle',
          current_lot_id TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS admin_accounts (
          id TEXT PRIMARY KEY,
          username TEXT UNIQUE NOT NULL,
          pin_hash TEXT NOT NULL,
          created_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS teams (
          id TEXT PRIMARY KEY,
          auction_id TEXT NOT NULL REFERENCES auctions(id) ON DELETE CASCADE,
          name TEXT NOT NULL,
          short_code TEXT NOT NULL,
          color_index INTEGER NOT NULL DEFAULT 0,
          logo_url TEXT NOT NULL DEFAULT '',
          initial_purse INTEGER NOT NULL,
          sort_order INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          UNIQUE(auction_id, name)
        );

        CREATE TABLE IF NOT EXISTS team_credentials (
          team_id TEXT PRIMARY KEY REFERENCES teams(id) ON DELETE CASCADE,
          pin_hash TEXT NOT NULL,
          pin_updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS players (
          id TEXT PRIMARY KEY,
          auction_id TEXT NOT NULL REFERENCES auctions(id) ON DELETE CASCADE,
          name TEXT NOT NULL,
          role TEXT NOT NULL DEFAULT '',
          base_price INTEGER NOT NULL DEFAULT 50,
          rating INTEGER NOT NULL DEFAULT 75,
          image_url TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL DEFAULT 'pending',
          sort_order INTEGER NOT NULL DEFAULT 0
        );

        CREATE TABLE IF NOT EXISTS auction_lots (
          id TEXT PRIMARY KEY,
          auction_id TEXT NOT NULL REFERENCES auctions(id) ON DELETE CASCADE,
          player_id TEXT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
          lot_number INTEGER NOT NULL,
          status TEXT NOT NULL DEFAULT 'open',
          current_bid INTEGER NOT NULL DEFAULT 0,
          highest_team_id TEXT REFERENCES teams(id),
          opened_at INTEGER NOT NULL,
          closed_at INTEGER
        );

        CREATE TABLE IF NOT EXISTS bids (
          id TEXT PRIMARY KEY,
          auction_id TEXT NOT NULL REFERENCES auctions(id) ON DELETE CASCADE,
          lot_id TEXT NOT NULL REFERENCES auction_lots(id) ON DELETE CASCADE,
          player_id TEXT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
          team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
          amount INTEGER NOT NULL,
          created_at INTEGER NOT NULL
        );

        CREATE TRIGGER IF NOT EXISTS bids_no_update
        BEFORE UPDATE ON bids
        BEGIN
          SELECT RAISE(ABORT, 'Accepted bid history is immutable');
        END;

        CREATE TRIGGER IF NOT EXISTS bids_no_delete
        BEFORE DELETE ON bids
        BEGIN
          SELECT RAISE(ABORT, 'Accepted bid history cannot be deleted');
        END;

        CREATE TABLE IF NOT EXISTS purchases (
          id TEXT PRIMARY KEY,
          auction_id TEXT NOT NULL REFERENCES auctions(id) ON DELETE CASCADE,
          lot_id TEXT NOT NULL REFERENCES auction_lots(id) ON DELETE CASCADE,
          player_id TEXT UNIQUE NOT NULL REFERENCES players(id) ON DELETE CASCADE,
          team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
          price INTEGER NOT NULL,
          purchased_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS auction_events (
          id TEXT PRIMARY KEY,
          auction_id TEXT NOT NULL REFERENCES auctions(id) ON DELETE CASCADE,
          event_type TEXT NOT NULL,
          message TEXT NOT NULL,
          meta_json TEXT,
          created_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS sessions (
          token_hash TEXT PRIMARY KEY,
          role TEXT NOT NULL,
          team_id TEXT REFERENCES teams(id) ON DELETE CASCADE,
          admin_id TEXT REFERENCES admin_accounts(id) ON DELETE CASCADE,
          created_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL,
          revoked INTEGER NOT NULL DEFAULT 0
        );

        CREATE TABLE IF NOT EXISTS auth_rate_limits (
          scope_key TEXT PRIMARY KEY,
          failures INTEGER NOT NULL,
          window_start INTEGER NOT NULL,
          locked_until INTEGER
        );

        CREATE INDEX IF NOT EXISTS idx_teams_auction ON teams(auction_id, sort_order);
        CREATE INDEX IF NOT EXISTS idx_players_auction ON players(auction_id, sort_order);
        CREATE INDEX IF NOT EXISTS idx_lots_auction ON auction_lots(auction_id, lot_number);
        CREATE INDEX IF NOT EXISTS idx_bids_lot ON bids(lot_id, created_at);
        CREATE INDEX IF NOT EXISTS idx_bids_team ON bids(team_id, created_at);
        CREATE INDEX IF NOT EXISTS idx_purchases_team ON purchases(team_id);
        CREATE INDEX IF NOT EXISTS idx_events_auction ON auction_events(auction_id, created_at);
      `);
      db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (1, ?)').run(Date.now());
    });
  }
}

function seedIfEmpty(db, targetPath) {
  const existingAuction = db.prepare('SELECT id FROM auctions WHERE is_active = 1 LIMIT 1').get();
  const existingAdmin = db.prepare('SELECT id FROM admin_accounts LIMIT 1').get();
  const now = Date.now();
  const generatedSecrets = [];

  if (!existingAdmin) {
    const adminPin = process.env.ADMIN_PIN || generatePin(6);
    db.prepare('INSERT INTO admin_accounts (id, username, pin_hash, created_at) VALUES (?, ?, ?, ?)')
      .run(uid('adm_'), 'admin', hashPin(adminPin), now);
    if (!process.env.ADMIN_PIN) {
      generatedSecrets.push(`Admin PIN: ${adminPin}`);
    }
  }

  if (!existingAuction) {
    const auctionId = uid('auc_');
    withTransaction(db, () => {
      db.prepare(`
        INSERT INTO auctions (
          id, title, is_active, status, bidding_status, cur, unit, purse, max_squad,
          increment, default_base, default_rating, order_mode, timer_duration_sec,
          timer_remaining_ms, timer_started_at, timer_status, created_at, updated_at
        ) VALUES (?, 'Player Auction Desk', 1, 'setup', 'idle', '₹', 'Lakh', 10000, 6, 25, 50, 75, 'listed', 30, 30000, NULL, 'idle', ?, ?)
      `).run(auctionId, now, now);

      const insTeam = db.prepare(`
        INSERT INTO teams (id, auction_id, name, short_code, color_index, logo_url, initial_purse, sort_order, created_at)
        VALUES (?, ?, ?, ?, ?, '', 10000, ?, ?)
      `);
      const insCred = db.prepare(`
        INSERT INTO team_credentials (team_id, pin_hash, pin_updated_at) VALUES (?, ?, ?)
      `);

      DEFAULT_TEAMS.forEach((t, idx) => {
        const teamId = uid('tm_');
        const pin = (process.env.SEED_TEAM_PINS === 'sequential')
          ? String(1001 + idx)
          : generatePin(4);
        insTeam.run(teamId, auctionId, t.name, t.shortCode, t.colorIndex, idx, now);
        insCred.run(teamId, hashPin(pin), now);
        if (targetPath !== ':memory:' && !process.env.SUPPRESS_SEED_LOG) {
          generatedSecrets.push(`${t.name} PIN: ${pin}`);
        }
      });

      const insPlayer = db.prepare(`
        INSERT INTO players (id, auction_id, name, role, base_price, rating, image_url, status, sort_order)
        VALUES (?, ?, ?, ?, ?, ?, '', 'pending', ?)
      `);
      DEFAULT_PLAYERS.forEach((p, idx) => {
        insPlayer.run(uid('pl_'), auctionId, p[0], p[1], p[2], p[3], idx);
      });

      db.prepare(`
        INSERT INTO auction_events (id, auction_id, event_type, message, created_at)
        VALUES (?, ?, 'system', 'Auction initialized with 10 teams and 110 players', ?)
      `).run(uid('evt_'), auctionId, now);
    });
  }

  if (generatedSecrets.length && targetPath !== ':memory:' && !process.env.SUPPRESS_SEED_LOG) {
    const outPath = path.join(process.cwd(), '.initial-pins.txt');
    const content = [
      '# Initial Player Auction Desk PINs (generated on first DB creation; gitignored)',
      '# Admin can rotate/reset any team PIN at any time from /admin.',
      ...generatedSecrets,
      ''
    ].join('\n');
    try {
      fs.writeFileSync(outPath, content, { mode: 0o600 });
    } catch (_) {}
    console.log('\n[Player Auction Desk] First-time PINs generated (saved to .initial-pins.txt, gitignored):');
    for (const line of generatedSecrets) console.log('  ' + line);
    console.log('');
  }
}

module.exports = { openDatabase, withTransaction };
