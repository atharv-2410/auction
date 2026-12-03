const fs = require('node:fs');
const path = require('node:path');
const { DEFAULT_PLAYERS, DEFAULT_TEAMS } = require('./default-pool');
const { uid, hashPin, generatePin } = require('./auth');

function toPgSql(sql) {
  let i = 0;
  return sql.replace(/\?/g, () => `$${++i}`);
}

class SqliteAdapter {
  constructor(dbPath) {
    const { DatabaseSync } = require('node:sqlite');
    this.isPostgres = false;
    this.storageType = 'sqlite';
    this.ephemeral = Boolean(process.env.VERCEL && !process.env.DB_PATH);
    this.raw = new DatabaseSync(dbPath);
    if (dbPath !== ':memory:') {
      this.raw.exec('PRAGMA journal_mode = WAL;');
    }
    this.raw.exec('PRAGMA foreign_keys = ON;');
    this.raw.exec('PRAGMA busy_timeout = 5000;');
    this._mutex = Promise.resolve();
  }

  async get(sql, params = []) {
    return this.raw.prepare(sql).get(...params);
  }

  async all(sql, params = []) {
    return this.raw.prepare(sql).all(...params);
  }

  async run(sql, params = []) {
    return this.raw.prepare(sql).run(...params);
  }

  async exec(sql) {
    this.raw.exec(sql);
  }

  transaction(fn) {
    const runTx = async () => {
      this.raw.exec('BEGIN IMMEDIATE');
      try {
        const res = await fn(this);
        this.raw.exec('COMMIT');
        return res;
      } catch (err) {
        try { this.raw.exec('ROLLBACK'); } catch (_) {}
        throw err;
      }
    };
    const next = this._mutex.then(runTx, runTx);
    this._mutex = next.catch(() => {});
    return next;
  }

  close() {
    try { this.raw.close(); } catch (_) {}
  }
}

class PgClientTx {
  constructor(client) {
    this.client = client;
    this.isPostgres = true;
    this.storageType = 'postgres';
  }

  async get(sql, params = []) {
    const res = await this.client.query(toPgSql(sql), params);
    return res.rows[0];
  }

  async all(sql, params = []) {
    const res = await this.client.query(toPgSql(sql), params);
    return res.rows;
  }

  async run(sql, params = []) {
    const res = await this.client.query(toPgSql(sql), params);
    return { changes: res.rowCount };
  }

  async exec(sql) {
    await this.client.query(sql);
  }
}

class PgAdapter {
  constructor(connectionString) {
    const pg = require('pg');
    pg.types.setTypeParser(20, (val) => (val === null ? null : Number(val)));
    this.isPostgres = true;
    this.storageType = 'postgres';
    this.ephemeral = false;
    this.pool = new pg.Pool({
      connectionString,
      ssl: /localhost|127\.0\.0\.1/i.test(connectionString) ? false : { rejectUnauthorized: false }
    });
    try {
      const { attachDatabasePool } = require('@vercel/functions');
      if (typeof attachDatabasePool === 'function') {
        attachDatabasePool(this.pool);
      }
    } catch (_) {}
  }

  async get(sql, params = []) {
    const res = await this.pool.query(toPgSql(sql), params);
    return res.rows[0];
  }

  async all(sql, params = []) {
    const res = await this.pool.query(toPgSql(sql), params);
    return res.rows;
  }

  async run(sql, params = []) {
    const res = await this.pool.query(toPgSql(sql), params);
    return { changes: res.rowCount };
  }

  async exec(sql) {
    await this.pool.query(sql);
  }

  async transaction(fn) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const tx = new PgClientTx(client);
      const res = await fn(tx);
      await client.query('COMMIT');
      return res;
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      throw err;
    } finally {
      client.release();
    }
  }

  async close() {
    try { await this.pool.end(); } catch (_) {}
  }
}

async function migrate(db) {
  await db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      applied_at BIGINT NOT NULL
    );
  `);

  const rows = await db.all('SELECT version FROM schema_migrations');
  const applied = new Set(rows.map((r) => Number(r.version)));

  if (!applied.has(1)) {
    await db.transaction(async (tx) => {
      if (tx.isPostgres) {
        await tx.exec('SELECT pg_advisory_xact_lock(918273645)');
      }
      const recheck = await tx.get('SELECT 1 FROM schema_migrations WHERE version = 1');
      if (recheck) return;
      await tx.exec(`
        CREATE TABLE IF NOT EXISTS auctions (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL DEFAULT 'Player Auction Desk',
          is_active INTEGER NOT NULL DEFAULT 1,
          status TEXT NOT NULL DEFAULT 'setup',
          bidding_status TEXT NOT NULL DEFAULT 'idle',
          cur TEXT NOT NULL DEFAULT '₹',
          unit TEXT NOT NULL DEFAULT 'Lakh',
          purse BIGINT NOT NULL DEFAULT 10000,
          max_squad INTEGER NOT NULL DEFAULT 6,
          increment BIGINT NOT NULL DEFAULT 25,
          default_base BIGINT NOT NULL DEFAULT 50,
          default_rating INTEGER NOT NULL DEFAULT 75,
          order_mode TEXT NOT NULL DEFAULT 'listed',
          formation_json TEXT,
          timer_duration_sec INTEGER NOT NULL DEFAULT 30,
          timer_remaining_ms BIGINT NOT NULL DEFAULT 30000,
          timer_started_at BIGINT,
          timer_status TEXT NOT NULL DEFAULT 'idle',
          current_lot_id TEXT,
          created_at BIGINT NOT NULL,
          updated_at BIGINT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS admin_accounts (
          id TEXT PRIMARY KEY,
          username TEXT UNIQUE NOT NULL,
          pin_hash TEXT NOT NULL,
          created_at BIGINT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS teams (
          id TEXT PRIMARY KEY,
          auction_id TEXT NOT NULL REFERENCES auctions(id) ON DELETE CASCADE,
          name TEXT NOT NULL,
          short_code TEXT NOT NULL,
          color_index INTEGER NOT NULL DEFAULT 0,
          logo_url TEXT NOT NULL DEFAULT '',
          initial_purse BIGINT NOT NULL,
          sort_order INTEGER NOT NULL DEFAULT 0,
          created_at BIGINT NOT NULL,
          UNIQUE(auction_id, name)
        );

        CREATE TABLE IF NOT EXISTS team_credentials (
          team_id TEXT PRIMARY KEY REFERENCES teams(id) ON DELETE CASCADE,
          pin_hash TEXT NOT NULL,
          pin_updated_at BIGINT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS players (
          id TEXT PRIMARY KEY,
          auction_id TEXT NOT NULL REFERENCES auctions(id) ON DELETE CASCADE,
          name TEXT NOT NULL,
          role TEXT NOT NULL DEFAULT '',
          base_price BIGINT NOT NULL DEFAULT 50,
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
          current_bid BIGINT NOT NULL DEFAULT 0,
          highest_team_id TEXT REFERENCES teams(id),
          opened_at BIGINT NOT NULL,
          closed_at BIGINT
        );

        CREATE TABLE IF NOT EXISTS bids (
          id TEXT PRIMARY KEY,
          auction_id TEXT NOT NULL REFERENCES auctions(id) ON DELETE CASCADE,
          lot_id TEXT NOT NULL REFERENCES auction_lots(id) ON DELETE CASCADE,
          player_id TEXT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
          team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
          amount BIGINT NOT NULL,
          created_at BIGINT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS purchases (
          id TEXT PRIMARY KEY,
          auction_id TEXT NOT NULL REFERENCES auctions(id) ON DELETE CASCADE,
          lot_id TEXT NOT NULL REFERENCES auction_lots(id) ON DELETE CASCADE,
          player_id TEXT UNIQUE NOT NULL REFERENCES players(id) ON DELETE CASCADE,
          team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
          price BIGINT NOT NULL,
          purchased_at BIGINT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS auction_events (
          id TEXT PRIMARY KEY,
          auction_id TEXT NOT NULL REFERENCES auctions(id) ON DELETE CASCADE,
          event_type TEXT NOT NULL,
          message TEXT NOT NULL,
          meta_json TEXT,
          created_at BIGINT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS sessions (
          token_hash TEXT PRIMARY KEY,
          role TEXT NOT NULL,
          team_id TEXT REFERENCES teams(id) ON DELETE CASCADE,
          admin_id TEXT REFERENCES admin_accounts(id) ON DELETE CASCADE,
          created_at BIGINT NOT NULL,
          expires_at BIGINT NOT NULL,
          revoked INTEGER NOT NULL DEFAULT 0
        );

        CREATE TABLE IF NOT EXISTS auth_rate_limits (
          scope_key TEXT PRIMARY KEY,
          failures INTEGER NOT NULL,
          window_start BIGINT NOT NULL,
          locked_until BIGINT
        );

        CREATE INDEX IF NOT EXISTS idx_teams_auction ON teams(auction_id, sort_order);
        CREATE INDEX IF NOT EXISTS idx_players_auction ON players(auction_id, sort_order);
        CREATE INDEX IF NOT EXISTS idx_lots_auction ON auction_lots(auction_id, lot_number);
        CREATE INDEX IF NOT EXISTS idx_bids_lot ON bids(lot_id, created_at);
        CREATE INDEX IF NOT EXISTS idx_bids_team ON bids(team_id, created_at);
        CREATE INDEX IF NOT EXISTS idx_purchases_team ON purchases(team_id);
        CREATE INDEX IF NOT EXISTS idx_events_auction ON auction_events(auction_id, created_at);
      `);

      if (tx.isPostgres) {
        await tx.exec(`
          CREATE OR REPLACE FUNCTION prevent_bid_mutation() RETURNS trigger AS $$
          BEGIN
            RAISE EXCEPTION 'Accepted bid history is immutable';
          END;
          $$ LANGUAGE plpgsql;

          DROP TRIGGER IF EXISTS bids_no_mutation ON bids;
          CREATE TRIGGER bids_no_mutation
          BEFORE UPDATE OR DELETE ON bids
          FOR EACH ROW EXECUTE FUNCTION prevent_bid_mutation();
        `);
      } else {
        await tx.exec(`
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
        `);
      }

      await tx.run('INSERT INTO schema_migrations (version, applied_at) VALUES (1, ?) ON CONFLICT DO NOTHING', [Date.now()]);
    });
  }
}

async function seedIfEmpty(db, targetPath) {
  const existingAuction = await db.get('SELECT id FROM auctions WHERE is_active = 1 LIMIT 1');
  const existingAdmin = await db.get('SELECT id FROM admin_accounts LIMIT 1');
  const now = Date.now();
  const generatedSecrets = [];

  if (!existingAdmin) {
    const adminPin = process.env.ADMIN_PIN || generatePin(6);
    await db.run(
      'INSERT INTO admin_accounts (id, username, pin_hash, created_at) VALUES (?, ?, ?, ?) ON CONFLICT (username) DO NOTHING',
      [uid('adm_'), 'admin', hashPin(adminPin), now]
    );
    if (!process.env.ADMIN_PIN) {
      generatedSecrets.push(`Admin PIN: ${adminPin}`);
    }
  }

  if (!existingAuction) {
    const auctionId = uid('auc_');
    await db.transaction(async (tx) => {
      if (tx.isPostgres) {
        await tx.exec('SELECT pg_advisory_xact_lock(918273646)');
      }
      const checkAgain = await tx.get('SELECT id FROM auctions WHERE is_active = 1 LIMIT 1');
      if (checkAgain) return;

      await tx.run(`
        INSERT INTO auctions (
          id, title, is_active, status, bidding_status, cur, unit, purse, max_squad,
          increment, default_base, default_rating, order_mode, timer_duration_sec,
          timer_remaining_ms, timer_started_at, timer_status, created_at, updated_at
        ) VALUES (?, 'Player Auction Desk', 1, 'setup', 'idle', '₹', 'Lakh', 10000, 6, 25, 50, 75, 'listed', 30, 30000, NULL, 'idle', ?, ?)
      `, [auctionId, now, now]);

      for (let idx = 0; idx < DEFAULT_TEAMS.length; idx++) {
        const t = DEFAULT_TEAMS[idx];
        const teamId = uid('tm_');
        const pin = process.env.SEED_TEAM_PINS === 'sequential'
          ? String(1001 + idx)
          : (process.env.DEFAULT_TEAM_PIN || '1234');
        await tx.run(`
          INSERT INTO teams (id, auction_id, name, short_code, color_index, logo_url, initial_purse, sort_order, created_at)
          VALUES (?, ?, ?, ?, ?, '', 10000, ?, ?)
        `, [teamId, auctionId, t.name, t.shortCode, t.colorIndex, idx, now]);
        await tx.run(
          'INSERT INTO team_credentials (team_id, pin_hash, pin_updated_at) VALUES (?, ?, ?)',
          [teamId, hashPin(pin), now]
        );
        if (targetPath !== ':memory:' && !process.env.SUPPRESS_SEED_LOG) {
          generatedSecrets.push(`${t.name} PIN: ${pin}`);
        }
      }

      for (let idx = 0; idx < DEFAULT_PLAYERS.length; idx++) {
        const p = DEFAULT_PLAYERS[idx];
        await tx.run(`
          INSERT INTO players (id, auction_id, name, role, base_price, rating, image_url, status, sort_order)
          VALUES (?, ?, ?, ?, ?, ?, '', 'pending', ?)
        `, [uid('pl_'), auctionId, p[0], p[1], p[2], p[3], idx]);
      }

      await tx.run(`
        INSERT INTO auction_events (id, auction_id, event_type, message, created_at)
        VALUES (?, ?, 'system', 'Auction initialized with 10 teams and 110 players', ?)
      `, [uid('evt_'), auctionId, now]);
    });
  }

  if (generatedSecrets.length && targetPath !== ':memory:' && !process.env.SUPPRESS_SEED_LOG && !process.env.VERCEL) {
    const outPath = path.join(process.cwd(), '.initial-pins.txt');
    const content = [
      '# Initial Player Auction Desk PINs (generated on first DB creation; gitignored)',
      '# Admin can rotate/reset any team PIN at any time from /admin.',
      ...generatedSecrets,
      ''
    ].join('\n');
    try { fs.writeFileSync(outPath, content, { mode: 0o600 }); } catch (_) {}
    console.log('\n[Player Auction Desk] First-time PINs generated (saved to .initial-pins.txt, gitignored):');
    for (const line of generatedSecrets) console.log('  ' + line);
    console.log('');
  } else if (generatedSecrets.length && process.env.VERCEL) {
    console.log('[Player Auction Desk] First-time PINs generated (set ADMIN_PIN env var in Vercel for a fixed admin PIN):');
    for (const line of generatedSecrets) console.log('  ' + line);
  }
}

async function openDatabase(dbPath) {
  const pgUrl = process.env.DATABASE_URL_POOLED || process.env.POSTGRES_URL || process.env.DATABASE_URL;
  let db;
  let target = dbPath || process.env.DB_PATH;

  if (pgUrl && !dbPath) {
    db = new PgAdapter(pgUrl);
    target = 'postgres';
  } else {
    if (!target) {
      target = process.env.VERCEL
        ? '/tmp/auction.db'
        : path.join(process.cwd(), 'data', 'auction.db');
    }
    if (target !== ':memory:') {
      fs.mkdirSync(path.dirname(target), { recursive: true });
    }
    db = new SqliteAdapter(target);
  }

  await migrate(db);
  await seedIfEmpty(db, target);
  return db;
}

let sharedDbPromise = null;
function getSharedDb() {
  if (!sharedDbPromise) {
    sharedDbPromise = openDatabase().catch((err) => {
      sharedDbPromise = null;
      throw err;
    });
  }
  return sharedDbPromise;
}

module.exports = { openDatabase, getSharedDb };
