-- Migration 003: Composite performance indexes and single-round-trip state snapshot RPC

CREATE INDEX IF NOT EXISTS idx_auth_sessions_active
  ON public.auth_sessions (token_hash, expires_at)
  WHERE revoked = FALSE;

CREATE INDEX IF NOT EXISTS idx_sessions_auction_closed
  ON public.auction_sessions (auction_id, closed_at DESC, opened_at DESC)
  WHERE status IN ('sold', 'unsold', 'skipped');

CREATE INDEX IF NOT EXISTS idx_players_auction_pending
  ON public.players (auction_id, sort_order)
  WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS idx_audit_auction_nonsec
  ON public.audit_logs (auction_id, created_at DESC)
  WHERE event_type <> 'security';

CREATE OR REPLACE FUNCTION public.get_state_snapshot(
  p_token_hash TEXT,
  p_scope TEXT,
  p_now BIGINT,
  p_bids_limit INTEGER DEFAULT 50
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_ses RECORD;
  v_has_ses BOOLEAN := FALSE;
  v_ses_refreshed BOOLEAN := FALSE;
  v_ses_expires BIGINT := NULL;
  v_ses_role TEXT := 'public';
  v_ses_team_id TEXT := NULL;
  v_ses_admin_id TEXT := NULL;
  v_ses_team_name TEXT := NULL;
  v_ses_team_code TEXT := NULL;
  v_ses_team_color INTEGER := NULL;
  v_auction public.auctions%ROWTYPE;
  v_settings public.auction_settings%ROWTYPE;
  v_teams JSONB;
  v_players JSONB;
  v_transactions JSONB;
  v_recent_events JSONB;
  v_current_lot JSONB := NULL;
  v_lot_bids JSONB := '[]'::jsonb;
  v_last_closed_lot JSONB := NULL;
  v_my_bids JSONB := '[]'::jsonb;
  v_all_bids JSONB := '[]'::jsonb;
  v_limit INTEGER := GREATEST(1, LEAST(200, COALESCE(p_bids_limit, 50)));
BEGIN
  IF p_token_hash IS NOT NULL AND p_token_hash <> '' AND COALESCE(p_scope, '') <> 'public' THEN
    SELECT s.token_hash, s.role, s.team_id, s.admin_id, s.profile_id, s.expires_at
    INTO v_ses
    FROM public.auth_sessions s
    WHERE s.token_hash = p_token_hash
      AND s.revoked = FALSE
      AND s.expires_at > p_now
    LIMIT 1;

    IF FOUND THEN
      IF (p_scope IS NULL OR p_scope = '' OR v_ses.role = p_scope)
         AND NOT (v_ses.role = 'team' AND v_ses.team_id IS NULL) THEN
        v_has_ses := TRUE;
        v_ses_role := v_ses.role;
        v_ses_team_id := v_ses.team_id;
        v_ses_admin_id := v_ses.admin_id;
        v_ses_expires := v_ses.expires_at;

        IF (v_ses.expires_at - p_now) < 21600000 THEN
          v_ses_expires := p_now + 43200000;
          UPDATE public.auth_sessions
          SET expires_at = v_ses_expires
          WHERE token_hash = v_ses.token_hash;
          v_ses_refreshed := TRUE;
        END IF;

        IF v_ses_team_id IS NOT NULL THEN
          SELECT name, short_code, color_index
          INTO v_ses_team_name, v_ses_team_code, v_ses_team_color
          FROM public.teams
          WHERE id = v_ses_team_id
          LIMIT 1;
        END IF;
      END IF;
    END IF;
  END IF;

  SELECT * INTO v_auction FROM public.auctions WHERE is_active = TRUE LIMIT 1;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NO_AUCTION: No active auction found';
  END IF;

  SELECT * INTO v_settings FROM public.auction_settings WHERE auction_id = v_auction.id LIMIT 1;

  SELECT COALESCE(jsonb_agg(row_to_json(t)), '[]'::jsonb)
  INTO v_teams
  FROM (
    SELECT id, auction_id, name, short_code, color_index, logo_url, initial_purse, sort_order, created_at
    FROM public.teams
    WHERE auction_id = v_auction.id
    ORDER BY sort_order ASC, created_at ASC
  ) t;

  SELECT COALESCE(jsonb_agg(row_to_json(p)), '[]'::jsonb)
  INTO v_players
  FROM (
    SELECT id, auction_id, name, role, base_price, rating, image_url, status, sort_order
    FROM public.players
    WHERE auction_id = v_auction.id
    ORDER BY sort_order ASC
  ) p;

  SELECT COALESCE(jsonb_agg(row_to_json(tx)), '[]'::jsonb)
  INTO v_transactions
  FROM (
    SELECT id, session_id, player_id, team_id, price, purchased_at
    FROM public.transactions
    WHERE auction_id = v_auction.id
    ORDER BY purchased_at ASC
  ) tx;

  SELECT COALESCE(jsonb_agg(row_to_json(ev)), '[]'::jsonb)
  INTO v_recent_events
  FROM (
    SELECT id, event_type, message, created_at
    FROM public.audit_logs
    WHERE auction_id = v_auction.id AND event_type <> 'security'
    ORDER BY created_at DESC
    LIMIT 15
  ) ev;

  IF v_auction.current_lot_id IS NOT NULL THEN
    SELECT row_to_json(l)::jsonb
    INTO v_current_lot
    FROM (
      SELECT id, auction_id, player_id, lot_number, status, current_bid, highest_team_id, opened_at, closed_at
      FROM public.auction_sessions
      WHERE id = v_auction.current_lot_id
      LIMIT 1
    ) l;

    IF v_current_lot IS NOT NULL THEN
      SELECT COALESCE(jsonb_agg(row_to_json(lb)), '[]'::jsonb)
      INTO v_lot_bids
      FROM (
        SELECT id, team_id, amount, created_at
        FROM public.bids
        WHERE session_id = v_auction.current_lot_id
        ORDER BY created_at DESC
        LIMIT 12
      ) lb;
    END IF;
  ELSE
    SELECT row_to_json(cl)::jsonb
    INTO v_last_closed_lot
    FROM (
      SELECT id, status, current_bid, highest_team_id, player_id, closed_at, opened_at
      FROM public.auction_sessions
      WHERE auction_id = v_auction.id
        AND status IN ('sold', 'unsold', 'skipped')
      ORDER BY closed_at DESC, opened_at DESC
      LIMIT 1
    ) cl;
  END IF;

  IF v_ses_role = 'team' AND v_ses_team_id IS NOT NULL THEN
    SELECT COALESCE(jsonb_agg(row_to_json(mb)), '[]'::jsonb)
    INTO v_my_bids
    FROM (
      SELECT b.id, b.session_id, b.player_id, b.amount, b.created_at,
             s.status AS lot_status, s.highest_team_id AS lot_highest_team_id
      FROM public.bids b
      JOIN public.auction_sessions s ON s.id = b.session_id
      WHERE b.auction_id = v_auction.id AND b.team_id = v_ses_team_id
      ORDER BY b.created_at DESC
      LIMIT 50
    ) mb;
  END IF;

  IF v_ses_role = 'admin' THEN
    SELECT COALESCE(jsonb_agg(row_to_json(ab)), '[]'::jsonb)
    INTO v_all_bids
    FROM (
      SELECT id, session_id, player_id, team_id, amount, created_at
      FROM public.bids
      WHERE auction_id = v_auction.id
      ORDER BY created_at DESC
      LIMIT v_limit
    ) ab;
  END IF;

  RETURN jsonb_build_object(
    'session', CASE
      WHEN v_has_ses THEN jsonb_build_object(
        'authenticated', TRUE,
        'refreshed', v_ses_refreshed,
        'role', v_ses_role,
        'team_id', v_ses_team_id,
        'admin_id', v_ses_admin_id,
        'expires_at', v_ses_expires,
        'team_name', v_ses_team_name,
        'team_short_code', v_ses_team_code,
        'team_color_index', v_ses_team_color
      )
      ELSE jsonb_build_object('authenticated', FALSE, 'refreshed', FALSE, 'role', 'public')
    END,
    'auction', row_to_json(v_auction)::jsonb,
    'settings', COALESCE(row_to_json(v_settings)::jsonb, '{}'::jsonb),
    'teams', v_teams,
    'players', v_players,
    'transactions', v_transactions,
    'recentEvents', v_recent_events,
    'currentLot', v_current_lot,
    'lotBids', v_lot_bids,
    'lastClosedLot', v_last_closed_lot,
    'myBids', v_my_bids,
    'allBids', v_all_bids
  );
END;
$$;

REVOKE ALL ON FUNCTION public.get_state_snapshot(TEXT, TEXT, BIGINT, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_state_snapshot(TEXT, TEXT, BIGINT, INTEGER) TO service_role;
