# Pinged

Real-life GPS manhunt game + admin panel, running on Cloudflare Workers.

- `site/` = the game (`index.html`) and the admin panel (`admin.html`)
- `server/` = the server code (live games, players, stats, admin tools)
- `wrangler.toml` = tells Cloudflare how to run it

## First deploy (no Node needed)

1. On GitHub, make a new **private** repo called `pinged`.
2. Click **uploading an existing file**. Drag in everything inside the unzipped Pinged folder (`site`, `server`, `wrangler.toml`, `README.md`), not the folder itself. Commit to **main**.
3. Cloudflare dashboard, then **Workers & Pages**, then **Create**, then **Import a repository**. Pick `pinged`.
4. Leave **Root directory** empty. **Deploy command:** `npx wrangler deploy`. Click **Deploy**.
5. Open `https://pinged.<your-subdomain>.workers.dev/api/ping`. It should say `{"pinged":true,"build":2}`.

## Admin

- Open `/admin`, or on the home screen tap the red dot in the middle of the radar 5 times fast.
- The starting passcode is **67420**. You can change it in **Controls**.
- Optional master key: in Cloudflare, go to the worker, then Settings, then Variables and Secrets, and add a secret named `ADMIN_KEY`.

## Updating later

1. In admin, go to **Controls** and turn **Update mode ON**.
2. Upload the changed files to the GitHub repo (main branch). Cloudflare redeploys on its own.
3. Check that `/api/ping` shows the new build number, then turn **Update mode OFF**.
