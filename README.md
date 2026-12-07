# Player Auction Desk

A real-time, multi-device online player auction platform built with Node.js, **Supabase PostgreSQL** (`@supabase/supabase-js` + atomic PL/pgSQL RPCs), **Supabase Realtime**, Server-Sent Events (SSE) fallback, and vanilla HTML/CSS/JS — hosted on **Vercel**.

## Features
- **Team Selection & PIN Auth (`/`)**: Clickable team cards with server-verified `scrypt`-hashed PINs (default team PIN `1234`), rate limiting, and `HttpOnly` sessions backed by `auth_sessions` and `auth_rate_limits`. Supports both individual devices and shared-device team switching (`Switch Team / Log Out`).
- **Individual Team Dashboard (`/`)**: Live purse tracking, squad list, current player on the block, synchronized countdown timer, atomic **PLACE BID** action (`place_bid_atomic` RPC), private team bidding history, and live standings.
- **Public Live Auction Display (`/display`)**: Read-only TV/projector display updated via Supabase Realtime with player info, highest bid/team, countdown timer, SOLD/UNSOLD banners, recent bids, and team purse leaderboard.
- **Admin Control Desk (`/admin`)**: PIN-protected administrator panel (default admin PIN `12345678`) for auction lifecycle (`Start`, `Pause`, `Resume`), player/company lot controls (`Next`, `Start/Pause/Resume/Close Bidding`, `SOLD`, `UNSOLD`, `Skip`, plus **Place Bid for Team**), synchronized timer controls, team & PIN management, 25-company default pool + bulk `₹ Cr` import, immutable bid ledger, and team formation/ranking analysis.

## Environment Variables

Copy [`.env.example`](./.env.example) to `.env` for local development and set these variables in **Vercel → Project Settings → Environment Variables**:

```env
SUPABASE_URL=https://tvniecmjodqlehmttlfm.supabase.co
SUPABASE_PUBLISHABLE_KEY=your_supabase_publishable_key
SUPABASE_SECRET_KEY=your_supabase_secret_key
```

> **Security:** Keep `SUPABASE_SECRET_KEY` strictly on the server (`.env` / Vercel Server Environment Variables). Never expose it in frontend code or `public/` files. Only `SUPABASE_URL` and `SUPABASE_PUBLISHABLE_KEY` are served to the browser via `GET /api/config` for read-only **Supabase Realtime** subscriptions under Row Level Security (RLS).

## Running Locally

Requires **Node.js >= 22.5** (tested on Node 24).

```bash
npm start
```

- Team Portal: `http://localhost:3000/`
- Public Display: `http://localhost:3000/display`
- Admin Desk: `http://localhost:3000/admin`

## Running Tests

```bash
# Offline unit & integration suite (mocked Supabase)
npm test

# Live end-to-end verification against Supabase (requires SUPABASE_SECRET_KEY in .env)
npm run test:live
```

## Production Deployment (Vercel + Supabase)

This repository is configured for Vercel via [`vercel.json`](./vercel.json) (`outputDirectory: "public"` + [`api/server.js`](./api/server.js) serverless API router):

1. Apply the SQL migrations in [`supabase/migrations/`](./supabase/migrations) to your Supabase project.
2. In the **Vercel Dashboard → Project Settings → Environment Variables**, configure:
   - `SUPABASE_URL`
   - `SUPABASE_PUBLISHABLE_KEY`
   - `SUPABASE_SECRET_KEY`
3. Deploy to Vercel (`vercel --prod` or push to your connected GitHub repository).
4. Verify `/api/health` returns `{"ok":true,"mode":"vercel","storage":"supabase","ephemeral":false}`.
