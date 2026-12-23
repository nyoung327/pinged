# Pinged

Real-life GPS manhunt game + admin panel, running on Cloudflare Workers.

- `site/` = the game (`index.html`), the admin panel (`admin.html`), the guide people can find on Google (`manhunt.html`), the privacy page, app icons and link preview pictures, and `sw.js` (makes it open offline)
- `server/` = the server code (live games, players, stats, admin tools)
- `wrangler.toml` = tells Cloudflare how to run it

## First deploy (no Node needed)

1. On GitHub, make a new **private** repo called `pinged`.
2. Click **uploading an existing file**. Drag in everything inside the unzipped Pinged folder (`site`, `server`, `wrangler.toml`, `README.md`), not the folder itself. Commit to **main**.
3. Cloudflare dashboard, then **Workers & Pages**, then **Create**, then **Import a repository**. Pick `pinged`.
4. Leave **Root directory** empty. **Deploy command:** `npx wrangler deploy`. Click **Deploy**.
5. Open `https://pinged.<your-subdomain>.workers.dev/api/ping`. It should say `{"pinged":true,"build":10}`.

## Admin

- Open `/admin`, or on the home screen tap the red dot in the middle of the radar 5 times fast.
- The starting passcode is **67420**. Anyone who sees this file knows it, so **change it in Controls before you share Pinged**.
- Optional master key: in Cloudflare, go to the worker, then Settings, then Variables and Secrets, and add a secret named `ADMIN_KEY`.

## Updating later

1. In admin, go to **Controls** and turn **Update mode ON**.
2. Upload the changed files to the GitHub repo (main branch). Cloudflare redeploys on its own.
3. Check that `/api/ping` shows the new build number, then turn **Update mode OFF**.

When you change `site/index.html` in a new build, raise the number in all three places: `BUILD` in `server/src/index.js`, `BUILD` in `site/index.html`, and `CACHE` in `site/sw.js`.

## Getting found on Google

1. Best done after you have your own web address, so Google learns the right one.
2. Add the site in [Google Search Console](https://search.google.com/search-console), then submit `sitemap.xml` there.

Invite links look like `/j/ABC123`. Those pages tell Google to skip them.

## Install it like an app

- **Android (Chrome):** open the site and tap **Install the app** on the home screen of Pinged.
- **iPhone (Safari):** Share, then Add to Home Screen. The app shows these steps too. It keeps its own name and stats, separate from Safari.

## Getting into the App Store and Google Play

The installed web version has one real limit: **phones stop sharing GPS when the screen is locked or you switch apps**. Pocket mode works around it by keeping the screen on but black. A store app fixes it properly.

1. Play a few real games with this version first and fix what annoys people.
2. Wrap the site with [Capacitor](https://capacitorjs.com), which reuses this code, and add a background-location plugin.
3. You'll need a Google Play developer account and an Apple Developer account (both cost money), and a Mac or a cloud build service for iPhone.
4. Both stores review background location closely. Be ready to explain why the game needs it. The privacy page at `/privacy` is a starting point; update it when the app tracks in the background.
