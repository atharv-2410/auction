-- Player Auction Desk: Complete Supabase PostgreSQL Schema, RLS Policies, Realtime, and Atomic RPCs

-- 1. Core Tables
CREATE TABLE IF NOT EXISTS public.profiles (
  id TEXT PRIMARY KEY,
  role TEXT NOT NULL CHECK (role IN ('admin', 'bidder', 'viewer')),
  display_name TEXT NOT NULL,
  team_id TEXT,
  avatar_url TEXT NOT NULL DEFAULT '',
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS public.auctions (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL DEFAULT 'Player Auction Desk',
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  status TEXT NOT NULL DEFAULT 'setup' CHECK (status IN ('setup', 'live', 'paused', 'completed')),
  bidding_status TEXT NOT NULL DEFAULT 'idle' CHECK (bidding_status IN ('idle', 'open', 'paused', 'closed')),
  timer_remaining_ms BIGINT NOT NULL DEFAULT 30000,
  timer_started_at BIGINT,
  timer_status TEXT NOT NULL DEFAULT 'idle' CHECK (timer_status IN ('idle', 'running', 'paused', 'expired')),
  current_lot_id TEXT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS public.auction_settings (
  auction_id TEXT PRIMARY KEY REFERENCES public.auctions(id) ON DELETE CASCADE,
  cur TEXT NOT NULL DEFAULT '₹',
  unit TEXT NOT NULL DEFAULT 'Lakh',
  purse BIGINT NOT NULL DEFAULT 10000 CHECK (purse > 0),
  max_squad INTEGER NOT NULL DEFAULT 6 CHECK (max_squad BETWEEN 1 AND 50),
  increment BIGINT NOT NULL DEFAULT 25 CHECK (increment > 0),
  default_base BIGINT NOT NULL DEFAULT 50 CHECK (default_base >= 0),
  default_rating INTEGER NOT NULL DEFAULT 75 CHECK (default_rating BETWEEN 1 AND 100),
  order_mode TEXT NOT NULL DEFAULT 'listed' CHECK (order_mode IN ('listed', 'random')),
  formation_json JSONB,
  timer_duration_sec INTEGER NOT NULL DEFAULT 30 CHECK (timer_duration_sec BETWEEN 1 AND 600),
  updated_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS public.admin_accounts (
  id TEXT PRIMARY KEY,
  username TEXT UNIQUE NOT NULL,
  pin_hash TEXT NOT NULL,
  profile_id TEXT REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS public.teams (
  id TEXT PRIMARY KEY,
  auction_id TEXT NOT NULL REFERENCES public.auctions(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  short_code TEXT NOT NULL,
  color_index INTEGER NOT NULL DEFAULT 0,
  logo_url TEXT NOT NULL DEFAULT '',
  initial_purse BIGINT NOT NULL CHECK (initial_purse > 0),
  sort_order INTEGER NOT NULL DEFAULT 0,
  profile_id TEXT REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at BIGINT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_teams_auction_name_ci
  ON public.teams (auction_id, LOWER(name));

CREATE TABLE IF NOT EXISTS public.team_credentials (
  team_id TEXT PRIMARY KEY REFERENCES public.teams(id) ON DELETE CASCADE,
  pin_hash TEXT NOT NULL,
  pin_updated_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS public.players (
  id TEXT PRIMARY KEY,
  auction_id TEXT NOT NULL REFERENCES public.auctions(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT '',
  base_price BIGINT NOT NULL DEFAULT 50 CHECK (base_price >= 0),
  rating INTEGER NOT NULL DEFAULT 75 CHECK (rating BETWEEN 1 AND 100),
  image_url TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'active', 'sold', 'unsold', 'skipped')),
  sort_order INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS public.auction_sessions (
  id TEXT PRIMARY KEY,
  auction_id TEXT NOT NULL REFERENCES public.auctions(id) ON DELETE CASCADE,
  player_id TEXT NOT NULL REFERENCES public.players(id) ON DELETE CASCADE,
  lot_number INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'ready' CHECK (status IN ('ready', 'open', 'paused', 'closed', 'sold', 'unsold', 'skipped')),
  current_bid BIGINT NOT NULL DEFAULT 0 CHECK (current_bid >= 0),
  highest_team_id TEXT REFERENCES public.teams(id),
  opened_at BIGINT NOT NULL,
  closed_at BIGINT
);

CREATE TABLE IF NOT EXISTS public.bids (
  id TEXT PRIMARY KEY,
  auction_id TEXT NOT NULL REFERENCES public.auctions(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL REFERENCES public.auction_sessions(id) ON DELETE CASCADE,
  player_id TEXT NOT NULL REFERENCES public.players(id) ON DELETE CASCADE,
  team_id TEXT NOT NULL REFERENCES public.teams(id) ON DELETE CASCADE,
  amount BIGINT NOT NULL CHECK (amount >= 0),
  created_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS public.transactions (
  id TEXT PRIMARY KEY,
  auction_id TEXT NOT NULL REFERENCES public.auctions(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL REFERENCES public.auction_sessions(id) ON DELETE CASCADE,
  player_id TEXT UNIQUE NOT NULL REFERENCES public.players(id) ON DELETE CASCADE,
  team_id TEXT NOT NULL REFERENCES public.teams(id) ON DELETE CASCADE,
  price BIGINT NOT NULL CHECK (price >= 0),
  purchased_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS public.audit_logs (
  id TEXT PRIMARY KEY,
  auction_id TEXT NOT NULL REFERENCES public.auctions(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL,
  actor_role TEXT NOT NULL DEFAULT 'system',
  actor_id TEXT,
  message TEXT NOT NULL,
  meta_json JSONB,
  created_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS public.auth_sessions (
  token_hash TEXT PRIMARY KEY,
  role TEXT NOT NULL CHECK (role IN ('team', 'admin')),
  team_id TEXT REFERENCES public.teams(id) ON DELETE CASCADE,
  admin_id TEXT REFERENCES public.admin_accounts(id) ON DELETE CASCADE,
  profile_id TEXT REFERENCES public.profiles(id) ON DELETE CASCADE,
  created_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL,
  revoked BOOLEAN NOT NULL DEFAULT FALSE
);

CREATE TABLE IF NOT EXISTS public.auth_rate_limits (
  scope_key TEXT PRIMARY KEY,
  failures INTEGER NOT NULL,
  window_start BIGINT NOT NULL,
  locked_until BIGINT
);

-- 2. Performance Indexes
CREATE INDEX IF NOT EXISTS idx_auctions_active ON public.auctions(is_active) WHERE is_active = TRUE;
CREATE INDEX IF NOT EXISTS idx_teams_auction ON public.teams(auction_id, sort_order, created_at);
CREATE INDEX IF NOT EXISTS idx_players_auction ON public.players(auction_id, sort_order);
CREATE INDEX IF NOT EXISTS idx_sessions_auction ON public.auction_sessions(auction_id, lot_number);
CREATE INDEX IF NOT EXISTS idx_sessions_player ON public.auction_sessions(player_id);
CREATE INDEX IF NOT EXISTS idx_bids_session ON public.bids(session_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_bids_team ON public.bids(team_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_bids_auction ON public.bids(auction_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_tx_team ON public.transactions(team_id);
CREATE INDEX IF NOT EXISTS idx_tx_auction ON public.transactions(auction_id, purchased_at);
CREATE INDEX IF NOT EXISTS idx_audit_auction ON public.audit_logs(auction_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_auth_sessions_team ON public.auth_sessions(team_id) WHERE revoked = FALSE;

-- 3. Immutable Bid Ledger Trigger
CREATE OR REPLACE FUNCTION public.prevent_bid_mutation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  RAISE EXCEPTION 'Accepted bid history is immutable';
END;
$$;

DROP TRIGGER IF EXISTS bids_no_mutation ON public.bids;
CREATE TRIGGER bids_no_mutation
BEFORE UPDATE OR DELETE ON public.bids
FOR EACH ROW EXECUTE FUNCTION public.prevent_bid_mutation();

-- 4. Atomic Server-Side RPC Functions (service_role only)
CREATE OR REPLACE FUNCTION public.place_bid_atomic(
  p_team_id TEXT,
  p_expected_bid BIGINT,
  p_bid_id TEXT,
  p_event_id TEXT,
  p_now BIGINT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_auction public.auctions%ROWTYPE;
  v_settings public.auction_settings%ROWTYPE;
  v_lot public.auction_sessions%ROWTYPE;
  v_team public.teams%ROWTYPE;
  v_player public.players%ROWTYPE;
  v_next_amount BIGINT;
  v_squad_count INTEGER;
  v_spent BIGINT;
  v_remaining BIGINT;
BEGIN
  SELECT * INTO v_auction FROM public.auctions WHERE is_active = TRUE LIMIT 1 FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NO_AUCTION: No active auction found';
  END IF;
  IF v_auction.status <> 'live' THEN
    RAISE EXCEPTION 'AUCTION_NOT_LIVE: Auction is not live right now';
  END IF;
  IF v_auction.bidding_status <> 'open' OR v_auction.current_lot_id IS NULL THEN
    RAISE EXCEPTION 'BIDDING_CLOSED: Bidding is not currently open';
  END IF;

  SELECT * INTO v_settings FROM public.auction_settings WHERE auction_id = v_auction.id;
  SELECT * INTO v_lot FROM public.auction_sessions WHERE id = v_auction.current_lot_id FOR UPDATE;
  IF NOT FOUND OR v_lot.status <> 'open' THEN
    RAISE EXCEPTION 'LOT_NOT_OPEN: Current lot is not open for bidding';
  END IF;

  SELECT * INTO v_team FROM public.teams WHERE id = p_team_id AND auction_id = v_auction.id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'INVALID_TEAM: Authenticated team does not belong to this auction';
  END IF;

  SELECT * INTO v_player FROM public.players WHERE id = v_lot.player_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'PLAYER_MISSING: Current player not found';
  END IF;

  IF p_expected_bid IS NOT NULL AND p_expected_bid <> v_lot.current_bid THEN
    RAISE EXCEPTION 'STALE_BID: A competing bid was accepted first. Updated to latest bid.';
  END IF;

  IF v_lot.highest_team_id = v_team.id THEN
    RAISE EXCEPTION 'ALREADY_HIGHEST: Your team already holds the highest bid';
  END IF;

  IF v_lot.highest_team_id IS NOT NULL THEN
    v_next_amount := v_lot.current_bid + v_settings.increment;
  ELSE
    v_next_amount := v_player.base_price;
  END IF;

  SELECT COUNT(*)::INTEGER, COALESCE(SUM(price), 0)::BIGINT
  INTO v_squad_count, v_spent
  FROM public.transactions
  WHERE auction_id = v_auction.id AND team_id = v_team.id;

  IF v_squad_count >= v_settings.max_squad THEN
    RAISE EXCEPTION 'SQUAD_FULL: % has reached the max squad limit (%)', v_team.name, v_settings.max_squad;
  END IF;

  v_remaining := v_team.initial_purse - v_spent;
  IF v_remaining < v_next_amount THEN
    RAISE EXCEPTION 'INSUFFICIENT_PURSE: % has insufficient purse (%) for bid %', v_team.name, v_remaining, v_next_amount;
  END IF;

  INSERT INTO public.bids (id, auction_id, session_id, player_id, team_id, amount, created_at)
  VALUES (p_bid_id, v_auction.id, v_lot.id, v_player.id, v_team.id, v_next_amount, p_now);

  UPDATE public.auction_sessions
  SET current_bid = v_next_amount, highest_team_id = v_team.id
  WHERE id = v_lot.id;

  UPDATE public.auctions SET updated_at = p_now WHERE id = v_auction.id;

  INSERT INTO public.audit_logs (id, auction_id, event_type, actor_role, actor_id, message, meta_json, created_at)
  VALUES (
    p_event_id,
    v_auction.id,
    'bid',
    'bidder',
    v_team.id,
    v_team.name || ' bid ' || v_next_amount || ' for ' || v_player.name,
    jsonb_build_object('bidId', p_bid_id, 'teamId', v_team.id, 'playerId', v_player.id, 'amount', v_next_amount),
    p_now
  );

  RETURN jsonb_build_object(
    'bidId', p_bid_id,
    'amount', v_next_amount,
    'teamId', v_team.id,
    'teamName', v_team.name,
    'playerId', v_player.id
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.resolve_lot_atomic(
  p_resolution TEXT,
  p_purchase_id TEXT,
  p_event_id TEXT,
  p_now BIGINT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_auction public.auctions%ROWTYPE;
  v_settings public.auction_settings%ROWTYPE;
  v_lot public.auction_sessions%ROWTYPE;
  v_player public.players%ROWTYPE;
  v_team public.teams%ROWTYPE;
  v_squad_count INTEGER;
  v_spent BIGINT;
  v_reset_ms BIGINT;
BEGIN
  SELECT * INTO v_auction FROM public.auctions WHERE is_active = TRUE LIMIT 1 FOR UPDATE;
  IF NOT FOUND OR v_auction.current_lot_id IS NULL THEN
    RAISE EXCEPTION 'NO_ACTIVE_LOT: No player is currently on the block';
  END IF;

  SELECT * INTO v_settings FROM public.auction_settings WHERE auction_id = v_auction.id;
  SELECT * INTO v_lot FROM public.auction_sessions WHERE id = v_auction.current_lot_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'LOT_MISSING: Active lot not found';
  END IF;

  SELECT * INTO v_player FROM public.players WHERE id = v_lot.player_id;

  IF p_resolution = 'sold' THEN
    IF v_lot.highest_team_id IS NULL OR v_lot.current_bid <= 0 THEN
      RAISE EXCEPTION 'NO_BIDS: Cannot mark SOLD with no accepted bids';
    END IF;
    SELECT * INTO v_team FROM public.teams WHERE id = v_lot.highest_team_id;
    SELECT COUNT(*)::INTEGER, COALESCE(SUM(price), 0)::BIGINT
    INTO v_squad_count, v_spent
    FROM public.transactions
    WHERE auction_id = v_auction.id AND team_id = v_team.id;

    IF v_squad_count >= v_settings.max_squad THEN
      RAISE EXCEPTION 'SQUAD_FULL: % squad is full', v_team.name;
    END IF;
    IF v_team.initial_purse - v_spent < v_lot.current_bid THEN
      RAISE EXCEPTION 'INSUFFICIENT_PURSE: % has insufficient purse', v_team.name;
    END IF;

    INSERT INTO public.transactions (id, auction_id, session_id, player_id, team_id, price, purchased_at)
    VALUES (p_purchase_id, v_auction.id, v_lot.id, v_player.id, v_team.id, v_lot.current_bid, p_now);

    UPDATE public.players SET status = 'sold' WHERE id = v_player.id;
    UPDATE public.auction_sessions SET status = 'sold', closed_at = p_now WHERE id = v_lot.id;

    INSERT INTO public.audit_logs (id, auction_id, event_type, actor_role, message, meta_json, created_at)
    VALUES (
      p_event_id,
      v_auction.id,
      'sold',
      'admin',
      v_player.name || ' SOLD to ' || v_team.name || ' for ' || v_lot.current_bid,
      jsonb_build_object('playerId', v_player.id, 'teamId', v_team.id, 'price', v_lot.current_bid),
      p_now
    );
  ELSIF p_resolution = 'unsold' THEN
    UPDATE public.players SET status = 'unsold' WHERE id = v_player.id;
    UPDATE public.auction_sessions SET status = 'unsold', closed_at = p_now WHERE id = v_lot.id;

    INSERT INTO public.audit_logs (id, auction_id, event_type, actor_role, message, meta_json, created_at)
    VALUES (p_event_id, v_auction.id, 'unsold', 'admin', v_player.name || ' went UNSOLD', jsonb_build_object('playerId', v_player.id), p_now);
  ELSIF p_resolution = 'skipped' THEN
    UPDATE public.players SET status = 'skipped' WHERE id = v_player.id;
    UPDATE public.auction_sessions SET status = 'skipped', closed_at = p_now WHERE id = v_lot.id;

    INSERT INTO public.audit_logs (id, auction_id, event_type, actor_role, message, meta_json, created_at)
    VALUES (p_event_id, v_auction.id, 'skipped', 'admin', v_player.name || ' was skipped', jsonb_build_object('playerId', v_player.id), p_now);
  ELSE
    RAISE EXCEPTION 'INVALID_RESOLUTION: Invalid resolution';
  END IF;

  v_reset_ms := v_settings.timer_duration_sec * 1000;
  UPDATE public.auctions
  SET current_lot_id = NULL,
      bidding_status = 'idle',
      timer_remaining_ms = v_reset_ms,
      timer_started_at = NULL,
      timer_status = 'idle',
      updated_at = p_now
  WHERE id = v_auction.id;

  RETURN jsonb_build_object('ok', true, 'resolution', p_resolution);
END;
$$;

-- Restrict RPC functions exclusively to server-side service_role
REVOKE ALL ON FUNCTION public.prevent_bid_mutation() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.place_bid_atomic(TEXT, BIGINT, TEXT, TEXT, BIGINT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.resolve_lot_atomic(TEXT, TEXT, TEXT, BIGINT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.place_bid_atomic(TEXT, BIGINT, TEXT, TEXT, BIGINT) TO service_role;
GRANT EXECUTE ON FUNCTION public.resolve_lot_atomic(TEXT, TEXT, TEXT, BIGINT) TO service_role;

-- 5. Row Level Security (RLS) & Grants
REVOKE ALL ON TABLE
  public.profiles,
  public.admin_accounts,
  public.team_credentials,
  public.auth_sessions,
  public.auth_rate_limits
FROM PUBLIC, anon, authenticated;

REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE
  public.auctions,
  public.auction_settings,
  public.teams,
  public.players,
  public.auction_sessions,
  public.bids,
  public.transactions,
  public.audit_logs
FROM PUBLIC, anon, authenticated;

GRANT SELECT ON TABLE
  public.auctions,
  public.auction_settings,
  public.teams,
  public.players,
  public.auction_sessions,
  public.bids,
  public.transactions,
  public.audit_logs
TO anon, authenticated;

ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.auctions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.auction_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.admin_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.teams ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.team_credentials ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.players ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.auction_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.bids ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.transactions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.auth_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.auth_rate_limits ENABLE ROW LEVEL SECURITY;

-- Public read-only policies (never exposing credentials, PINs, or private sessions)
DROP POLICY IF EXISTS "Public read active auctions" ON public.auctions;
CREATE POLICY "Public read active auctions" ON public.auctions
  FOR SELECT TO anon, authenticated USING (is_active = TRUE);

DROP POLICY IF EXISTS "Public read auction settings" ON public.auction_settings;
CREATE POLICY "Public read auction settings" ON public.auction_settings
  FOR SELECT TO anon, authenticated USING (TRUE);

DROP POLICY IF EXISTS "Public read teams" ON public.teams;
CREATE POLICY "Public read teams" ON public.teams
  FOR SELECT TO anon, authenticated USING (TRUE);

DROP POLICY IF EXISTS "Public read players" ON public.players;
CREATE POLICY "Public read players" ON public.players
  FOR SELECT TO anon, authenticated USING (TRUE);

DROP POLICY IF EXISTS "Public read auction sessions" ON public.auction_sessions;
CREATE POLICY "Public read auction sessions" ON public.auction_sessions
  FOR SELECT TO anon, authenticated USING (TRUE);

DROP POLICY IF EXISTS "Public read bids" ON public.bids;
CREATE POLICY "Public read bids" ON public.bids
  FOR SELECT TO anon, authenticated USING (TRUE);

DROP POLICY IF EXISTS "Public read transactions" ON public.transactions;
CREATE POLICY "Public read transactions" ON public.transactions
  FOR SELECT TO anon, authenticated USING (TRUE);

DROP POLICY IF EXISTS "Public read non-security audit logs" ON public.audit_logs;
CREATE POLICY "Public read non-security audit logs" ON public.audit_logs
  FOR SELECT TO anon, authenticated USING (event_type <> 'security');

-- Note: profiles, admin_accounts, team_credentials, auth_sessions, auth_rate_limits have RLS enabled
-- with ZERO anon/authenticated policies, restricting them strictly to server-side service_role.

-- 6. Supabase Realtime Publication
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN
    CREATE PUBLICATION supabase_realtime;
  END IF;
END $$;

ALTER PUBLICATION supabase_realtime ADD TABLE
  public.auctions,
  public.auction_settings,
  public.teams,
  public.players,
  public.auction_sessions,
  public.bids,
  public.transactions,
  public.audit_logs;
