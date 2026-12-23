# miyami-proxy-worker

Signed proxy for Miyami native stream and MangaPill reader assets.

- `GET /health` — liveness probe
- `GET /proxy?url=&referer=&exp=&sig=` — HMAC-signed upstream fetch (injects `Referer`/`Range`)
- `GET /resolve?url=&exp=&sig=` — resolves redirect/landing pages to a signed `/proxy` URL

Env: `PROXY_KEY` (HMAC secret, matches Miyami's `PROXY_KEY`), `MIYAMI_ORIGINS` (comma-separated UI origins), optional `PROXY_HOSTS` (extra allowlisted hosts; base list is in `src/index.js`).

Cloudflare Worker entry: `src/index.js` (`wrangler deploy`). Node/Coolify entry: `server.mjs` (Dockerfile, listens on `$PORT` or `3000`).
