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

Because the auction uses persistent SQLite transactions and live Server-Sent Events (`/api/events`), deploy it on a persistent Node/container host (such as **Railway**, **Render**, **Fly.io**, or a VPS with Docker):

```bash
docker build -t player-auction-desk .
docker run -d -p 3000:3000 -e ADMIN_PIN=your-secret-pin -v auction_data:/app/data player-auction-desk
```

> Note: Standard Vercel Serverless Functions use an ephemeral filesystem and cannot host persistent SQLite files or long-lived SSE streams without migrating storage to an external managed database (e.g., Postgres/Turso).
