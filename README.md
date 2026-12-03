# Player Auction Desk

A real-time, multi-device online player auction platform built with Node.js, SQLite (`node:sqlite`), Server-Sent Events (SSE), and vanilla HTML/CSS/JS.

## Features
- **Team Selection & PIN Auth (`/`)**: Clickable team cards with server-verified `scrypt`-hashed PINs, rate limiting, and `HttpOnly` sessions. Supports both individual devices (phones/laptops) and shared-device team switching (`Switch Team / Log Out`).
- **Individual Team Dashboard (`/`)**: Live purse tracking, squad list, current player on the block, synchronized countdown timer, atomic **PLACE BID** button, private team bidding history, and live standings.
- **Public Live Auction Display (`/display`)**: Read-only TV/projector display with player info, highest bid/team, countdown timer, SOLD/UNSOLD banners, recent bids, and team purse leaderboard.
- **Admin Control Desk (`/admin`)**: PIN-protected administrator panel for auction lifecycle (`Start`, `Pause`, `Resume`), player/lot controls (`Next`, `Start/Pause/Resume/Close Bidding`, `SOLD`, `UNSOLD`, `Skip`), synchronized timer controls, team & PIN management, 110-player pool + bulk `₹ Cr` import, immutable bid ledger, and team formation/ranking result analysis.

## Running Locally

Requires **Node.js >= 22.5** (tested on Node 24).

```bash
npm start
```

On first launch, a SQLite database is created at `data/auction.db` with 10 teams and 110 cricket players. Initial generated Admin and Team PINs are printed once in the server console and written to `.initial-pins.txt` (gitignored). You can also set `ADMIN_PIN=yourpin` in the environment before starting.

- Team Portal: `http://localhost:3000/`
- Public Display: `http://localhost:3000/display`
- Admin Desk: `http://localhost:3000/admin`

## Running Tests

```bash
npm test
```

## Production Deployment

### Option 1: Vercel (Serverless + Managed Postgres)
This repository is Vercel-ready via [`vercel.json`](./vercel.json) (`outputDirectory: "public"` + [`api/server.js`](./api/server.js) serverless router):
1. Import the GitHub repo in the [Vercel Dashboard](https://vercel.com/new) (Framework Preset: **Other**).
2. Add a **Neon Postgres** (or any Postgres) database from **Vercel Marketplace Storage** so `DATABASE_URL` / `DATABASE_URL_POOLED` / `POSTGRES_URL` is configured across all serverless invocations.
3. Set `ADMIN_PIN` in Project **Environment Variables** (e.g., a 6-digit PIN).
4. Redeploy. All phones/laptops share atomic Postgres transactions and DB-backed SSE live updates.

### Option 2: Persistent Node / Docker Host (Railway, Render, Fly.io, VPS)

```bash
docker build -t player-auction-desk .
docker run -d -p 3000:3000 -e ADMIN_PIN=your-secret-pin -v auction_data:/app/data player-auction-desk
```
