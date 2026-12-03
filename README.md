# Player Auction Desk

A single-file website to run a player auction. Set the number of teams, purse, squad size, bid increment, player list, and player ratings (1–100), then bid, sell, track squads, and view result analysis based on player rankings and overall team formation. Results and analysis can be copied as CSV. Data is saved in each visitor's own browser.

## Deploy on Vercel

This project is configured for zero-build static deployment via [`vercel.json`](./vercel.json).

### Option 1: Vercel CLI
1. Install or run the Vercel CLI from this folder:
   ```bash
   npx vercel
   ```
2. Follow the prompts to log in and link/create a project (keep the default root directory `./` and no build command).
3. Deploy to production:
   ```bash
   npx vercel --prod
   ```

### Option 2: Git + Vercel Dashboard
1. Push this folder (`index.html`, `vercel.json`, `.gitignore`, `README.md`) to a GitHub, GitLab, or Bitbucket repository.
2. In the [Vercel Dashboard](https://vercel.com/new), import the repository.
3. Keep **Framework Preset** as **Other**, leave **Build Command** empty, and click **Deploy**.

## Publish on GitHub Pages
1. Create a new repository and upload `index.html` and this `README.md`.
2. Go to Settings > Pages.
3. Under Build and deployment, choose "Deploy from a branch", pick `main` and `/ (root)`, then Save.
4. After a minute the site is live at `https://<your-username>.github.io/<repo-name>/`. Share that link.
