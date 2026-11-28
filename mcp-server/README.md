# Swara Studio — Cloudflare-native Worker

This directory is the Cloudflare-native MCP and web studio entry point. It does **not** proxy to Google Cloud Run.

## Deploy

From the repository root:

```sh
cd mcp-server
npm ci
npx wrangler deploy
```

Deploy to the Cloudflare account which owns `ilakshya04-swara.workers.dev`. Check the account with `npx wrangler whoami` before deploying. The configured KV binding `AUDIO_KV` must exist in that account. The Worker expects a secret named `GEMINI_API_KEY`:

```sh
npx wrangler secret put GEMINI_API_KEY
```

Paste the key into Wrangler's local secure prompt. Never commit API keys to GitHub.

## Expected routes

- `GET /`: Swara Studio browser UI (native Worker, no Cloud Run)
- `GET /api/health`: Worker readiness, Gemini-secret presence, KV binding status
- `GET /api/voices`: Voice catalog
- `POST /api/tts/generate`: JSON with `script`, `voice`, `language`, `modelTier`, `style`, `speed`, `pitchRegister`, `emotionIntensity`. Returns a WAV URL.
- `GET /audio/:id.wav`: generated audio saved in KV for 24 hours
- `POST /mcp`: Streamable MCP request endpoint

## Smoke test

1. Visit the workers.dev root: confirm you see a UI, **not** `{"service":"Swara Studio","mcp":"/mcp"}`.
2. Visit `/api/health`; check `hasKey: true` and `storage: true`.
3. Visit `/api/voices`; confirm the catalog is present.
4. Generate a short sample in the UI; verify playable audio and a downloadable WAV.
5. Connect an MCP client to `/mcp` and call `list_voices`, then `generate_voiceover`.

## Scope and limitations

This is a browser front end for the Cloudflare-native MCP voice generator (single-speaker voiceovers), **not** a full port of the much larger Node/Express/FFmpeg React app. The existing native MCP `generate_dialogue` tool remains available. The source still uses Gemini for synthesis, and an HTTP 429 quota exhaustion must be solved in the Google API project; deploying cannot override Gemini limits. Audio is temporary and held in Workers KV, not a permanent asset archive.

The browser UI and API were added to the existing `swara-cloudflare-mcp` branch to avoid affecting the main Google Cloud Run application.
