# miyami-proxy-worker

Signed proxy for Miyami native stream and MangaPill reader assets.

- `GET /health` — liveness probe
- `GET /proxy?url=&referer=&exp=&sig=` — HMAC-signed upstream fetch (injects `Referer`/`Range`)
- `GET /resolve?url=&exp=&sig=` — resolves redirect/landing pages to a signed `/proxy` URL

Env: `PROXY_KEY` (HMAC secret, matches Miyami's `PROXY_KEY`), `MIYAMI_ORIGINS` (comma-separated UI origins), optional `PROXY_HOSTS` (extra allowlisted hosts; base list is in `src/index.js`).

Cloudflare Worker entry: `src/index.js` (`wrangler deploy`). Node/Coolify entry: `server.mjs` (Dockerfile, listens on `$PORT` or `3000`).

## Deployments

- **Cloudflare Workers edge:** `npx wrangler deploy` → `https://miyami-proxy.k41946688.workers.dev` (`workers_dev = true`; upload secret once with `npx wrangler secret put PROXY_KEY`). Same-origin routes for `movies.chetanbuilds.tech/proxy*` and `/resolve*` are prepared (commented) in `wrangler.toml`; uncomment and redeploy once zone `chetanbuilds.tech` is available to the logged-in Cloudflare account (currently a different account owns the zone).
- **Coolify same-origin fallback (stopped 2026-12-24):** app `ukprwquk1b0yimhtfqmzrvmt` is stopped and no longer exposed; same-origin `/proxy` + `/resolve` on `movies.chetanbuilds.tech` return 404. Restart it only if a same-origin fallback is needed; `workers.dev` is the active edge endpoint used by Coolify prod/preview and local `.env.local`/`.dev.vars`.
- MangaPill reader pages/covers now go through Miyami's own same-origin AVIF routes (`/api/manga/page/...`, `/api/manga/cover/.../cover.avif`); this Worker's main consumer is HdHub native streams (`PROXY_BASE_URL` in Miyami).

