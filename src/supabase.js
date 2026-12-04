const fs = require('node:fs');
const path = require('node:path');
const { createClient } = require('@supabase/supabase-js');

const ROOT_DIR = path.resolve(__dirname, '..');
let envLoaded = false;
let cachedClient = null;
let cachedClientKey = '';

function loadLocalEnv() {
  if (envLoaded) return;
  envLoaded = true;
  for (const filename of ['.env', '.env.local']) {
    const filePath = path.join(ROOT_DIR, filename);
    if (!fs.existsSync(filePath)) continue;
    const raw = fs.readFileSync(filePath, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      let val = trimmed.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (process.env[key] === undefined) {
        process.env[key] = val;
      }
    }
  }
}

function getSupabaseConfig() {
  loadLocalEnv();
  const supabaseUrl = String(
    process.env.SUPABASE_URL ||
    process.env.VITE_SUPABASE_URL ||
    process.env.NEXT_PUBLIC_SUPABASE_URL ||
    ''
  ).trim();
  const supabasePublishableKey = String(
    process.env.SUPABASE_PUBLISHABLE_KEY ||
    process.env.VITE_SUPABASE_PUBLISHABLE_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ||
    ''
  ).trim();
  return { supabaseUrl, supabasePublishableKey };
}

function getSecretKey() {
  loadLocalEnv();
  return String(process.env.SUPABASE_SECRET_KEY || '').trim();
}

function createServerSupabaseClient(urlOverride, secretOverride) {
  const { supabaseUrl } = getSupabaseConfig();
  const url = String(urlOverride || supabaseUrl || '').trim();
  const secretKey = String(secretOverride || getSecretKey() || '').trim();
  if (!url) {
    throw new Error('SUPABASE_URL environment variable is required');
  }
  if (!secretKey) {
    throw new Error('SUPABASE_SECRET_KEY environment variable is required on the server');
  }
  return createClient(url, secretKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false
    }
  });
}

function getSupabaseClient() {
  const { supabaseUrl } = getSupabaseConfig();
  const secretKey = getSecretKey();
  const cacheKey = `${supabaseUrl}::${secretKey ? 'set' : 'missing'}`;
  if (cachedClient && cachedClientKey === cacheKey) {
    return cachedClient;
  }
  cachedClient = createServerSupabaseClient(supabaseUrl, secretKey);
  cachedClientKey = cacheKey;
  return cachedClient;
}

const RPC_STATUS_MAP = {
  UNKNOWN_ACTION: 400,
  INVALID_TIMER_ACTION: 400,
  INVALID_RESOLUTION: 400,
  INVALID_NAME: 400,
  INVALID_PIN: 400,
  PIN_MISMATCH: 400,
  UNKNOWN_TEAM_ACTION: 400,
  UNKNOWN_PLAYER_ACTION: 400,
  INVALID_TEAM: 403,
  PLAYER_NOT_FOUND: 404,
  LOT_MISSING: 404,
  PLAYER_MISSING: 404,
  TEAM_NOT_FOUND: 404,
  AUCTION_NOT_LIVE: 409,
  BIDDING_CLOSED: 409,
  LOT_NOT_OPEN: 409,
  STALE_BID: 409,
  ALREADY_HIGHEST: 409,
  SQUAD_FULL: 409,
  INSUFFICIENT_PURSE: 409,
  NO_PLAYER: 409,
  LOT_ACTIVE: 409,
  ALREADY_SOLD: 409,
  POOL_EMPTY: 409,
  NO_ACTIVE_LOT: 409,
  NO_BIDS: 409,
  TIMER_NOT_PAUSED: 409,
  MAX_TEAMS: 409,
  DUPLICATE_TEAM: 409,
  TEAM_HAS_HISTORY: 409,
  PLAYER_LOCKED: 409,
  PLAYER_HAS_BIDS: 409,
  AUCTION_STARTED: 409,
  NO_AUCTION: 500
};

function throwIfSupabaseError(error, ErrorClass) {
  if (!error) return;
  const raw = String(error.message || 'Database operation failed');
  const match = raw.match(/^([A-Z0-9_]+):\s*(.+)$/);
  if (match && ErrorClass) {
    const code = match[1];
    const msg = match[2];
    const status = RPC_STATUS_MAP[code] || 500;
    throw new ErrorClass(status, code, msg);
  }
  const err = new Error(raw);
  err.code = error.code || 'SUPABASE_ERROR';
  err.details = error.details;
  throw err;
}

module.exports = {
  loadLocalEnv,
  getSupabaseConfig,
  createServerSupabaseClient,
  getSupabaseClient,
  throwIfSupabaseError
};
