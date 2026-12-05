# PIXORA AI Backend Proxy & Firebase Setup

> **SECURITY ALERT — REVOKE OLD HARDCODED KEY IMMEDIATELY**
> Previous versions of `index.html` contained a hardcoded API key (`DEFAULT_GEMINI_KEY`) exposed in client-side source code. Even though it has been completely removed from `index.html`, you **MUST immediately revoke / delete that old key** in Google AI Studio / Google Cloud Console (and audit billing/usage logs), then generate a fresh API key and store it **exclusively** as an encrypted Environment Variable / Secret on your backend proxy (never inside `index.html` or git).

This folder provides zero-exposure backend proxies so **all visitors** to PIXORA can use AI features without putting any API key inside `index.html`.

---

## CORS Policy (`ALLOWED_ORIGINS`)
- **Production (Required):** Always set `ALLOWED_ORIGINS` in `wrangler.toml` and Netlify Environment Variables to your exact production site domain(s), comma-separated (e.g. `https://pixora.workspace,https://www.pixora.workspace`). Cross-origin requests from unlisted domains are rejected with `HTTP 403`.
- **Local Testing Only (`*`):** Setting `ALLOWED_ORIGINS = "*"` is strictly for local development/testing (`localhost` / `127.0.0.1` / `file://`). **Never deploy `ALLOWED_ORIGINS = "*"` in production**, as any external website could abuse your proxy quota.

---

## Rate Limiting Architecture
1. **Cloudflare Workers Official Rate Limiting Binding (Primary — Production):**
   - `wrangler.toml` configures the native edge binding `[[ratelimits]]` (`name = "PIXORA_RATE_LIMITER"`, `limit = 30`, `period = 60` seconds).
   - `cloudflare-worker.js` invokes `await env.PIXORA_RATE_LIMITER.limit({ key: "pixora:" + ip })`, enforcing distributed rate limiting across Cloudflare's edge network without relying on volatile isolate memory.
   - Make sure `namespace_id` is a unique positive integer within your Cloudflare account.
2. **In-Memory `Map` Fallback (Local Dev / Netlify Functions):**
   - When `env.PIXORA_RATE_LIMITER` is not bound (such as local `wrangler dev`, Node tests, or Netlify serverless functions), the proxy automatically falls back to the in-memory sliding-window `Map` (`RATE_LIMIT_RPM`, default `30` req/min per IP). For high-traffic Netlify deployments, pair this with Netlify Edge Rate Limiting or Upstash Redis.

---

## Option 1: Deploy on Cloudflare Workers (Recommended)
1. Install Wrangler: `npm install -g wrangler`
2. Authenticate: `wrangler login`
3. Update `ALLOWED_ORIGINS` in `wrangler.toml` to your real production domain.
4. From this `proxy/` folder, add your freshly generated API key as an encrypted secret:
   ```bash
   wrangler secret put GEMINI_API_KEY
   ```
   (Optionally add `OPENAI_API_KEY` or `OPENROUTER_API_KEY`.)
5. Deploy:
   ```bash
   wrangler deploy
   ```
6. Copy the resulting Worker URL (for example `https://pixora-ai-proxy.<your-subdomain>.workers.dev`) and either:
   - Set it inside PIXORA via **⚙ إعدادات AI → Backend Proxy URL**, OR
   - Set `<script>window.PIXORA_CONFIG = { aiProxyUrl: 'https://pixora-ai-proxy.<your-subdomain>.workers.dev' };</script>` before the main script in `index.html` so it applies automatically for all visitors.

## Option 2: Deploy on Netlify Functions
1. Copy `cloudflare-worker.js` and `netlify-ai-proxy.mjs` into `netlify/functions/`.
2. Add `GEMINI_API_KEY` and `ALLOWED_ORIGINS` (your Netlify/custom domain, e.g. `https://pixora.workspace`) in Netlify → Site Configuration → Environment Variables.
3. PIXORA automatically targets `/api/ai` on same-origin Netlify deployments.

## Option 3: Firebase AI Logic + Firebase Auth / Firestore / Cloud Storage
Inside PIXORA:
- Open **⚙ إعدادات AI → Firebase AI Logic** to connect Gemini directly via Firebase AI Logic SDK (supports Gemini Developer API & Vertex AI backends + App Check).
- Open **الملف الشخصي والمزامنة (Profile & Sync)** to enter your `firebaseConfig` to enable:
  - **Firebase Auth** (Google / Email sign-in)
  - **Cloud Firestore** for chats and project metadata (PIXORA automatically enforces Firestore's 1 MB document limit by chunking large messages/rows into subcollections and offloading binary blobs to Cloud Storage)
  - **Firebase Cloud Storage** for uploaded images, PDFs, Excel files, and 3D exports.

## Dynamic Model Discovery (`ListModels`)
No model names are hardcoded in the proxy or UI. Calling `GET /models` queries the upstream provider's live `ListModels` endpoint and returns currently available models directly to PIXORA.
