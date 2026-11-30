# QBIT AI Relay

`api.qbit.uno` is a small WebSocket relay between QBIT Web and QBIT Extension.

The relay does **not** call an AI provider, store prompts, or contain provider credentials. The extension remains responsible for using the existing signed-in provider tab and returning its answer.

## Message flow

1. QBIT Web creates a random, one-use room ID and 256-bit token.
2. QBIT Web asks the installed QBIT Extension to join that room.
3. Both clients connect to `wss://api.qbit.uno/ws` with the same room token.
4. The relay forwards the prompt to the extension and the extension's response back to QBIT Web.
5. The room expires after five minutes and its token is deleted.

The token is a short-lived capability, not an account credential. Do not log WebSocket query strings.

## Deploy

This service uses Cloudflare Workers and a Durable Object. It is not a Node server and does not need an always-on machine.

1. Add `qbit.uno` to a Cloudflare account and make the zone active there. The route in `wrangler.toml` requires Cloudflare to manage the `api.qbit.uno` hostname.
2. Install Wrangler and authenticate with `wrangler login`.
3. From this directory run `wrangler deploy`.
4. Verify `https://api.qbit.uno/health` returns `{"service":"QBIT AI Relay","status":"ok","version":1}`.
5. Keep the route on HTTPS; the browser and extension connect over WSS.

If the domain's DNS is still hosted only at Donweb, the Worker route will not become active just by adding a CNAME. The zone/DNS must first be configured for Cloudflare, preserving the existing QBIT website records.

## Local syntax check

`node --check api/worker.js`

The web app keeps a direct extension bridge as a compatibility fallback until the relay is deployed.
