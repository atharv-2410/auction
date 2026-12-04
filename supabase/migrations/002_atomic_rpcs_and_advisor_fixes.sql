-- Migration 002: select_lot_atomic, advisor fixes, FK covering indexes, and additional atomic RPCs

-- 1. Lot selection RPC
CREATE OR REPLACE FUNCTION public.select_lot_atomic(
  p_player_id TEXT,
  p_auto_open BOOLEAN,
  p_lot_id TEXT,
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
  v_cur_lot public.auction_sessions%ROWTYPE;
  v_chosen public.players%ROWTYPE;
  v_lot_count INTEGER;
  v_lot_status TEXT;
  v_bid_status TEXT;
  v_auc_status TEXT;
  v_reset_ms BIGINT;
BEGIN
  SELECT * INTO v_auction FROM public.auctions WHERE is_active = TRUE LIMIT 1 FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NO_AUCTION: No active auction found';
  END IF;

  SELECT * INTO v_settings FROM public.auction_settings WHERE auction_id = v_auction.id;

  IF v_auction.current_lot_id IS NOT NULL THEN
    SELECT * INTO v_cur_lot FROM public.auction_sessions WHERE id = v_auction.current_lot_id;
    IF FOUND AND v_cur_lot.status NOT IN ('sold', 'unsold', 'skipped') THEN
      RAISE EXCEPTION 'LOT_ACTIVE: Resolve the current player (SOLD, UNSOLD, or SKIP) before selecting the next player';
    END IF;
  END IF;

  IF p_player_id IS NOT NULL AND p_player_id <> '' THEN
    SELECT * INTO v_chosen FROM public.players WHERE id = p_player_id AND auction_id = v_auction.id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'PLAYER_NOT_FOUND: Player not found';
    END IF;
    IF v_chosen.status = 'sold' THEN
      RAISE EXCEPTION 'ALREADY_SOLD: Player is already sold';
    END IF;
  ELSE
    IF v_settings.order_mode = 'random' THEN
      SELECT * INTO v_chosen FROM public.players WHERE auction_id = v_auction.id AND status = 'pending' ORDER BY random() LIMIT 1;
    ELSE
      SELECT * INTO v_chosen FROM public.players WHERE auction_id = v_auction.id AND status = 'pending' ORDER BY sort_order ASC LIMIT 1;
    END IF;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'POOL_EMPTY: No pending players left in the pool';
    END IF;
  END IF;

  SELECT COUNT(*)::INTEGER INTO v_lot_count FROM public.auction_sessions WHERE auction_id = v_auction.id;
  v_lot_status := CASE WHEN p_auto_open THEN 'open' ELSE 'ready' END;
  v_bid_status := CASE WHEN p_auto_open THEN 'open' ELSE 'idle' END;
  v_auc_status := CASE WHEN p_auto_open THEN 'live' ELSE v_auction.status END;
  v_reset_ms := v_settings.timer_duration_sec * 1000;

  UPDATE public.players SET status = 'active' WHERE id = v_chosen.id;
  INSERT INTO public.auction_sessions (id, auction_id, player_id, lot_number, status, current_bid, highest_team_id, opened_at)
  VALUES (p_lot_id, v_auction.id, v_chosen.id, v_lot_count + 1, v_lot_status, 0, NULL, p_now);

  UPDATE public.auctions
  SET current_lot_id = p_lot_id,
      status = v_auc_status,
      bidding_status = v_bid_status,
      timer_remaining_ms = v_reset_ms,
      timer_started_at = NULL,
      timer_status = 'idle',
      updated_at = p_now
  WHERE id = v_auction.id;

  INSERT INTO public.audit_logs (id, auction_id, event_type, actor_role, message, meta_json, created_at)
  VALUES (
    p_event_id,
    v_auction.id,
    'lot',
    'admin',
    'On the block: ' || v_chosen.name || ' (' || COALESCE(NULLIF(v_chosen.role, ''), 'Player') || ', Base ' || v_chosen.base_price || ')',
    jsonb_build_object('lotId', p_lot_id, 'playerId', v_chosen.id),
    p_now
  );

  RETURN jsonb_build_object('lotId', p_lot_id, 'playerId', v_chosen.id);
END;
$$;

REVOKE ALL ON FUNCTION public.select_lot_atomic(TEXT, BOOLEAN, TEXT, TEXT, BIGINT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.select_lot_atomic(TEXT, BOOLEAN, TEXT, TEXT, BIGINT) TO service_role;

-- 2. Security and performance advisor fixes
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname = 'rls_auto_enable'
  ) THEN
    REVOKE ALL ON FUNCTION public.rls_auto_enable() FROM PUBLIC, anon, authenticated;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_admin_accounts_profile ON public.admin_accounts(profile_id);
CREATE INDEX IF NOT EXISTS idx_sessions_highest_team ON public.auction_sessions(highest_team_id);
CREATE INDEX IF NOT EXISTS idx_auth_sessions_admin ON public.auth_sessions(admin_id);
CREATE INDEX IF NOT EXISTS idx_auth_sessions_profile ON public.auth_sessions(profile_id);
CREATE INDEX IF NOT EXISTS idx_bids_player ON public.bids(player_id);
CREATE INDEX IF NOT EXISTS idx_teams_profile ON public.teams(profile_id);
CREATE INDEX IF NOT EXISTS idx_transactions_session ON public.transactions(session_id);

DO $$
DECLARE
  t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['profiles', 'admin_accounts', 'team_credentials', 'auth_sessions', 'auth_rate_limits']
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_policies
      WHERE schemaname = 'public' AND tablename = t AND policyname = 'deny_public_access'
    ) THEN
      EXECUTE format(
        'CREATE POLICY deny_public_access ON public.%I FOR ALL TO anon, authenticated USING (false) WITH CHECK (false)',
        t
      );
    END IF;
  END LOOP;
END $$;

-- 3. Lifecycle, timer, settings, team creation, and round reset atomic RPCs
CREATE OR REPLACE FUNCTION public.lifecycle_atomic(
  p_action TEXT,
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
  v_rem BIGINT;
  v_tstatus TEXT;
  v_next_bid_status TEXT;
BEGIN
  SELECT * INTO v_auction FROM public.auctions WHERE is_active = TRUE LIMIT 1 FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NO_AUCTION: No active auction found';
  END IF;

  IF p_action = 'start_auction' THEN
    UPDATE public.auctions SET status = 'live', updated_at = p_now WHERE id = v_auction.id;
    INSERT INTO public.audit_logs (id, auction_id, event_type, actor_role, message, meta_json, created_at)
    VALUES (p_event_id, v_auction.id, 'lifecycle', 'admin', 'Auction started by admin', NULL, p_now);

  ELSIF p_action = 'pause_auction' THEN
    v_rem := v_auction.timer_remaining_ms;
    v_tstatus := v_auction.timer_status;
    IF v_tstatus = 'running' AND v_auction.timer_started_at IS NOT NULL THEN
      v_rem := GREATEST(0, v_rem - (p_now - v_auction.timer_started_at));
      v_tstatus := CASE WHEN v_rem = 0 THEN 'expired' ELSE 'paused' END;
    END IF;
    v_next_bid_status := CASE WHEN v_auction.bidding_status = 'open' THEN 'paused' ELSE v_auction.bidding_status END;
    UPDATE public.auctions
    SET status = 'paused',
        bidding_status = v_next_bid_status,
        timer_remaining_ms = v_rem,
        timer_started_at = NULL,
        timer_status = v_tstatus,
        updated_at = p_now
    WHERE id = v_auction.id;
    IF v_auction.current_lot_id IS NOT NULL AND v_auction.bidding_status = 'open' THEN
      UPDATE public.auction_sessions SET status = 'paused' WHERE id = v_auction.current_lot_id;
    END IF;
    INSERT INTO public.audit_logs (id, auction_id, event_type, actor_role, message, meta_json, created_at)
    VALUES (p_event_id, v_auction.id, 'lifecycle', 'admin', 'Auction paused by admin', NULL, p_now);

  ELSIF p_action = 'resume_auction' THEN
    UPDATE public.auctions SET status = 'live', updated_at = p_now WHERE id = v_auction.id;
    INSERT INTO public.audit_logs (id, auction_id, event_type, actor_role, message, meta_json, created_at)
    VALUES (p_event_id, v_auction.id, 'lifecycle', 'admin', 'Auction resumed by admin', NULL, p_now);

  ELSIF p_action = 'start_bidding' THEN
    IF v_auction.current_lot_id IS NULL THEN
      RAISE EXCEPTION 'NO_PLAYER: Select a player first';
    END IF;
    UPDATE public.auctions SET status = 'live', bidding_status = 'open', updated_at = p_now WHERE id = v_auction.id;
    UPDATE public.auction_sessions SET status = 'open' WHERE id = v_auction.current_lot_id;
    INSERT INTO public.audit_logs (id, auction_id, event_type, actor_role, message, meta_json, created_at)
    VALUES (p_event_id, v_auction.id, 'bidding', 'admin', 'Bidding opened', jsonb_build_object('lotId', v_auction.current_lot_id), p_now);

  ELSIF p_action = 'pause_bidding' THEN
    IF v_auction.current_lot_id IS NULL THEN
      RAISE EXCEPTION 'NO_PLAYER: No active player';
    END IF;
    v_rem := v_auction.timer_remaining_ms;
    v_tstatus := v_auction.timer_status;
    IF v_tstatus = 'running' AND v_auction.timer_started_at IS NOT NULL THEN
      v_rem := GREATEST(0, v_rem - (p_now - v_auction.timer_started_at));
      v_tstatus := CASE WHEN v_rem = 0 THEN 'expired' ELSE 'paused' END;
    END IF;
    UPDATE public.auctions
    SET bidding_status = 'paused',
        timer_remaining_ms = v_rem,
        timer_started_at = NULL,
        timer_status = v_tstatus,
        updated_at = p_now
    WHERE id = v_auction.id;
    UPDATE public.auction_sessions SET status = 'paused' WHERE id = v_auction.current_lot_id;
    INSERT INTO public.audit_logs (id, auction_id, event_type, actor_role, message, meta_json, created_at)
    VALUES (p_event_id, v_auction.id, 'bidding', 'admin', 'Bidding paused', jsonb_build_object('lotId', v_auction.current_lot_id), p_now);

  ELSIF p_action = 'resume_bidding' THEN
    IF v_auction.current_lot_id IS NULL THEN
      RAISE EXCEPTION 'NO_PLAYER: No active player';
    END IF;
    UPDATE public.auctions SET status = 'live', bidding_status = 'open', updated_at = p_now WHERE id = v_auction.id;
    UPDATE public.auction_sessions SET status = 'open' WHERE id = v_auction.current_lot_id;
    INSERT INTO public.audit_logs (id, auction_id, event_type, actor_role, message, meta_json, created_at)
    VALUES (p_event_id, v_auction.id, 'bidding', 'admin', 'Bidding resumed', jsonb_build_object('lotId', v_auction.current_lot_id), p_now);

  ELSIF p_action = 'close_bidding' THEN
    IF v_auction.current_lot_id IS NULL THEN
      RAISE EXCEPTION 'NO_PLAYER: No active player';
    END IF;
    v_rem := v_auction.timer_remaining_ms;
    v_tstatus := v_auction.timer_status;
    IF v_tstatus = 'running' AND v_auction.timer_started_at IS NOT NULL THEN
      v_rem := GREATEST(0, v_rem - (p_now - v_auction.timer_started_at));
      v_tstatus := CASE WHEN v_rem = 0 THEN 'expired' ELSE 'paused' END;
    END IF;
    UPDATE public.auctions
    SET bidding_status = 'closed',
        timer_remaining_ms = v_rem,
        timer_started_at = NULL,
        timer_status = v_tstatus,
        updated_at = p_now
    WHERE id = v_auction.id;
    UPDATE public.auction_sessions SET status = 'closed' WHERE id = v_auction.current_lot_id;
    INSERT INTO public.audit_logs (id, auction_id, event_type, actor_role, message, meta_json, created_at)
    VALUES (p_event_id, v_auction.id, 'bidding', 'admin', 'Bidding closed — awaiting admin decision', jsonb_build_object('lotId', v_auction.current_lot_id), p_now);

  ELSE
    RAISE EXCEPTION 'UNKNOWN_ACTION: Unknown lifecycle action';
  END IF;

  RETURN jsonb_build_object('ok', true);
END;
$$;

CREATE OR REPLACE FUNCTION public.timer_action_atomic(
  p_action TEXT,
  p_duration_sec INTEGER,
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
  v_sec INTEGER;
  v_rem BIGINT;
  v_next_status TEXT;
BEGIN
  SELECT * INTO v_auction FROM public.auctions WHERE is_active = TRUE LIMIT 1 FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NO_AUCTION: No active auction found';
  END IF;
  SELECT * INTO v_settings FROM public.auction_settings WHERE auction_id = v_auction.id FOR UPDATE;

  IF p_action = 'configure' THEN
    v_sec := GREATEST(1, LEAST(600, COALESCE(p_duration_sec, 30)));
    UPDATE public.auction_settings SET timer_duration_sec = v_sec, updated_at = p_now WHERE auction_id = v_auction.id;
    IF v_auction.timer_status = 'idle' THEN
      UPDATE public.auctions SET timer_remaining_ms = v_sec * 1000, updated_at = p_now WHERE id = v_auction.id;
    ELSE
      UPDATE public.auctions SET updated_at = p_now WHERE id = v_auction.id;
    END IF;

  ELSIF p_action = 'start' THEN
    v_rem := CASE
      WHEN v_auction.timer_status = 'paused' AND v_auction.timer_remaining_ms > 0 THEN v_auction.timer_remaining_ms
      ELSE v_settings.timer_duration_sec * 1000
    END;
    UPDATE public.auctions
    SET timer_remaining_ms = v_rem, timer_started_at = p_now, timer_status = 'running', updated_at = p_now
    WHERE id = v_auction.id;

  ELSIF p_action = 'pause' THEN
    IF v_auction.timer_status = 'running' AND v_auction.timer_started_at IS NOT NULL THEN
      v_rem := GREATEST(0, v_auction.timer_remaining_ms - (p_now - v_auction.timer_started_at));
      v_next_status := CASE WHEN v_rem = 0 THEN 'expired' ELSE 'paused' END;
      UPDATE public.auctions
      SET timer_remaining_ms = v_rem, timer_started_at = NULL, timer_status = v_next_status, updated_at = p_now
      WHERE id = v_auction.id;
    END IF;

  ELSIF p_action = 'resume' THEN
    IF v_auction.timer_status <> 'paused' OR v_auction.timer_remaining_ms <= 0 THEN
      RAISE EXCEPTION 'TIMER_NOT_PAUSED: Timer is not paused with remaining time';
    END IF;
    UPDATE public.auctions
    SET timer_started_at = p_now, timer_status = 'running', updated_at = p_now
    WHERE id = v_auction.id;

  ELSIF p_action = 'reset' THEN
    UPDATE public.auctions
    SET timer_remaining_ms = v_settings.timer_duration_sec * 1000, timer_started_at = NULL, timer_status = 'idle', updated_at = p_now
    WHERE id = v_auction.id;

  ELSE
    RAISE EXCEPTION 'INVALID_TIMER_ACTION: Unknown timer action';
  END IF;

  RETURN jsonb_build_object('ok', true);
END;
$$;

CREATE OR REPLACE FUNCTION public.update_settings_atomic(
  p_title TEXT,
  p_cur TEXT,
  p_unit TEXT,
  p_purse BIGINT,
  p_max_squad INTEGER,
  p_increment BIGINT,
  p_default_base BIGINT,
  p_default_rating INTEGER,
  p_order_mode TEXT,
  p_formation_json JSONB,
  p_clear_formation BOOLEAN,
  p_timer_duration_sec INTEGER,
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
  v_title TEXT;
  v_cur TEXT;
  v_unit TEXT;
  v_purse BIGINT;
  v_max_squad INTEGER;
  v_increment BIGINT;
  v_default_base BIGINT;
  v_default_rating INTEGER;
  v_order_mode TEXT;
  v_formation JSONB;
  v_timer_sec INTEGER;
  v_next_timer_ms BIGINT;
BEGIN
  SELECT * INTO v_auction FROM public.auctions WHERE is_active = TRUE LIMIT 1 FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NO_AUCTION: No active auction found';
  END IF;
  SELECT * INTO v_settings FROM public.auction_settings WHERE auction_id = v_auction.id FOR UPDATE;

  v_title := COALESCE(NULLIF(BTRIM(p_title), ''), v_auction.title);
  v_cur := COALESCE(LEFT(p_cur, 8), v_settings.cur);
  v_unit := COALESCE(LEFT(p_unit, 16), v_settings.unit);
  v_purse := GREATEST(1, COALESCE(p_purse, v_settings.purse));
  v_max_squad := GREATEST(1, LEAST(50, COALESCE(p_max_squad, v_settings.max_squad)));
  v_increment := GREATEST(1, COALESCE(p_increment, v_settings.increment));
  v_default_base := GREATEST(0, COALESCE(p_default_base, v_settings.default_base));
  v_default_rating := GREATEST(1, LEAST(100, COALESCE(p_default_rating, v_settings.default_rating)));
  v_order_mode := CASE WHEN p_order_mode IN ('listed', 'random') THEN p_order_mode ELSE v_settings.order_mode END;
  v_formation := CASE WHEN p_clear_formation THEN NULL WHEN p_formation_json IS NOT NULL THEN p_formation_json ELSE v_settings.formation_json END;
  v_timer_sec := GREATEST(1, LEAST(600, COALESCE(p_timer_duration_sec, v_settings.timer_duration_sec)));
  v_next_timer_ms := CASE WHEN v_auction.timer_status = 'idle' THEN v_timer_sec * 1000 ELSE v_auction.timer_remaining_ms END;

  UPDATE public.auctions
  SET title = v_title, timer_remaining_ms = v_next_timer_ms, updated_at = p_now
  WHERE id = v_auction.id;

  UPDATE public.auction_settings
  SET cur = v_cur, unit = v_unit, purse = v_purse, max_squad = v_max_squad,
      increment = v_increment, default_base = v_default_base, default_rating = v_default_rating,
      order_mode = v_order_mode, formation_json = v_formation, timer_duration_sec = v_timer_sec,
      updated_at = p_now
  WHERE auction_id = v_auction.id;

  IF p_purse IS NOT NULL AND v_purse <> v_settings.purse THEN
    UPDATE public.teams SET initial_purse = v_purse WHERE auction_id = v_auction.id;
  END IF;

  RETURN jsonb_build_object('ok', true);
END;
$$;

CREATE OR REPLACE FUNCTION public.create_team_atomic(
  p_team_id TEXT,
  p_profile_id TEXT,
  p_name TEXT,
  p_short_code TEXT,
  p_color_index INTEGER,
  p_initial_purse BIGINT,
  p_pin_hash TEXT,
  p_event_id TEXT,
  p_event_message TEXT,
  p_actor_role TEXT,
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
  v_count INTEGER;
  v_dup TEXT;
  v_code TEXT;
  v_color INTEGER;
  v_purse BIGINT;
BEGIN
  SELECT * INTO v_auction FROM public.auctions WHERE is_active = TRUE LIMIT 1 FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NO_AUCTION: No active auction found';
  END IF;
  SELECT * INTO v_settings FROM public.auction_settings WHERE auction_id = v_auction.id;

  SELECT COUNT(*)::INTEGER INTO v_count FROM public.teams WHERE auction_id = v_auction.id;
  IF v_count >= 20 THEN
    RAISE EXCEPTION 'MAX_TEAMS: Maximum 20 teams supported';
  END IF;

  SELECT id INTO v_dup FROM public.teams WHERE auction_id = v_auction.id AND LOWER(name) = LOWER(p_name) LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'DUPLICATE_TEAM: A team with this name already exists';
  END IF;

  v_code := COALESCE(NULLIF(BTRIM(p_short_code), ''), 'T' || (v_count + 1));
  v_color := ABS(COALESCE(p_color_index, v_count)) % 12;
  v_purse := GREATEST(1, COALESCE(p_initial_purse, v_settings.purse));

  INSERT INTO public.profiles (id, role, display_name, team_id, avatar_url, created_at, updated_at)
  VALUES (p_profile_id, 'bidder', p_name, p_team_id, '', p_now, p_now);

  INSERT INTO public.teams (id, auction_id, name, short_code, color_index, logo_url, initial_purse, sort_order, profile_id, created_at)
  VALUES (p_team_id, v_auction.id, p_name, v_code, v_color, '', v_purse, v_count, p_profile_id, p_now);

  INSERT INTO public.team_credentials (team_id, pin_hash, pin_updated_at)
  VALUES (p_team_id, p_pin_hash, p_now);

  UPDATE public.auctions SET updated_at = p_now WHERE id = v_auction.id;

  INSERT INTO public.audit_logs (id, auction_id, event_type, actor_role, actor_id, message, meta_json, created_at)
  VALUES (p_event_id, v_auction.id, 'team', COALESCE(p_actor_role, 'system'), p_team_id, p_event_message, jsonb_build_object('teamId', p_team_id), p_now);

  RETURN jsonb_build_object('teamId', p_team_id, 'teamName', p_name, 'shortCode', v_code, 'colorIndex', v_color);
END;
$$;

CREATE OR REPLACE FUNCTION public.reset_auction_atomic(
  p_new_auction_id TEXT,
  p_event_id TEXT,
  p_now BIGINT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_old public.auctions%ROWTYPE;
  v_settings public.auction_settings%ROWTYPE;
  v_reset_ms BIGINT;
  v_t RECORD;
  v_new_team_id TEXT;
  v_new_prof_id TEXT;
  v_p RECORD;
BEGIN
  SELECT * INTO v_old FROM public.auctions WHERE is_active = TRUE LIMIT 1 FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NO_AUCTION: No active auction found';
  END IF;
  SELECT * INTO v_settings FROM public.auction_settings WHERE auction_id = v_old.id;

  v_reset_ms := v_settings.timer_duration_sec * 1000;

  UPDATE public.auctions
  SET is_active = FALSE, status = 'completed', bidding_status = 'closed', updated_at = p_now
  WHERE id = v_old.id;

  INSERT INTO public.auctions (
    id, title, is_active, status, bidding_status, timer_remaining_ms, timer_started_at, timer_status, current_lot_id, created_at, updated_at
  ) VALUES (
    p_new_auction_id, v_old.title, TRUE, 'setup', 'idle', v_reset_ms, NULL, 'idle', NULL, p_now, p_now
  );

  INSERT INTO public.auction_settings (
    auction_id, cur, unit, purse, max_squad, increment, default_base, default_rating, order_mode, formation_json, timer_duration_sec, updated_at
  ) VALUES (
    p_new_auction_id, v_settings.cur, v_settings.unit, v_settings.purse, v_settings.max_squad, v_settings.increment,
    v_settings.default_base, v_settings.default_rating, v_settings.order_mode, v_settings.formation_json, v_settings.timer_duration_sec, p_now
  );

  FOR v_t IN
    SELECT t.*, tc.pin_hash, tc.pin_updated_at
    FROM public.teams t
    JOIN public.team_credentials tc ON tc.team_id = t.id
    WHERE t.auction_id = v_old.id
    ORDER BY t.sort_order ASC
  LOOP
    v_new_team_id := 'tm_' || substr(md5(random()::text || clock_timestamp()::text || v_t.id), 1, 12);
    v_new_prof_id := 'prof_' || v_new_team_id;

    INSERT INTO public.profiles (id, role, display_name, team_id, avatar_url, created_at, updated_at)
    VALUES (v_new_prof_id, 'bidder', v_t.name, v_new_team_id, v_t.logo_url, p_now, p_now);

    INSERT INTO public.teams (id, auction_id, name, short_code, color_index, logo_url, initial_purse, sort_order, profile_id, created_at)
    VALUES (v_new_team_id, p_new_auction_id, v_t.name, v_t.short_code, v_t.color_index, v_t.logo_url, v_t.initial_purse, v_t.sort_order, v_new_prof_id, p_now);

    INSERT INTO public.team_credentials (team_id, pin_hash, pin_updated_at)
    VALUES (v_new_team_id, v_t.pin_hash, v_t.pin_updated_at);
  END LOOP;

  UPDATE public.auth_sessions SET revoked = TRUE WHERE role = 'team';

  FOR v_p IN
    SELECT * FROM public.players WHERE auction_id = v_old.id ORDER BY sort_order ASC
  LOOP
    INSERT INTO public.players (id, auction_id, name, role, base_price, rating, image_url, status, sort_order)
    VALUES (
      'pl_' || substr(md5(random()::text || clock_timestamp()::text || v_p.id), 1, 12),
      p_new_auction_id, v_p.name, v_p.role, v_p.base_price, v_p.rating, v_p.image_url, 'pending', v_p.sort_order
    );
  END LOOP;

  INSERT INTO public.audit_logs (id, auction_id, event_type, actor_role, message, meta_json, created_at)
  VALUES (
    p_event_id, p_new_auction_id, 'system', 'admin',
    'New auction round started (previous bid history preserved)',
    jsonb_build_object('previousAuctionId', v_old.id), p_now
  );

  RETURN jsonb_build_object('newAuctionId', p_new_auction_id);
END;
$$;

REVOKE ALL ON FUNCTION public.lifecycle_atomic(TEXT, TEXT, BIGINT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.timer_action_atomic(TEXT, INTEGER, BIGINT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.update_settings_atomic(TEXT, TEXT, TEXT, BIGINT, INTEGER, BIGINT, BIGINT, INTEGER, TEXT, JSONB, BOOLEAN, INTEGER, BIGINT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.create_team_atomic(TEXT, TEXT, TEXT, TEXT, INTEGER, BIGINT, TEXT, TEXT, TEXT, TEXT, BIGINT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.reset_auction_atomic(TEXT, TEXT, BIGINT) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.lifecycle_atomic(TEXT, TEXT, BIGINT) TO service_role;
GRANT EXECUTE ON FUNCTION public.timer_action_atomic(TEXT, INTEGER, BIGINT) TO service_role;
GRANT EXECUTE ON FUNCTION public.update_settings_atomic(TEXT, TEXT, TEXT, BIGINT, INTEGER, BIGINT, BIGINT, INTEGER, TEXT, JSONB, BOOLEAN, INTEGER, BIGINT) TO service_role;
GRANT EXECUTE ON FUNCTION public.create_team_atomic(TEXT, TEXT, TEXT, TEXT, INTEGER, BIGINT, TEXT, TEXT, TEXT, TEXT, BIGINT) TO service_role;
GRANT EXECUTE ON FUNCTION public.reset_auction_atomic(TEXT, TEXT, BIGINT) TO service_role;

GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;

GRANT ALL PRIVILEGES ON TABLE
  public.profiles,
  public.auctions,
  public.auction_settings,
  public.admin_accounts,
  public.teams,
  public.team_credentials,
  public.players,
  public.auction_sessions,
  public.bids,
  public.transactions,
  public.audit_logs,
  public.auth_sessions,
  public.auth_rate_limits
TO service_role;
