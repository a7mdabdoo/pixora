/**
 * PIXORA AI Backend Proxy — Netlify Function (Node 18+ / ESM)
 *
 * Place in `netlify/functions/ai-proxy.mjs` (or map `/api/ai/*` -> `/.netlify/functions/ai-proxy/:splat` in netlify.toml).
 * Configure Environment Variables in Netlify Site Settings:
 *   - GEMINI_API_KEY
 *   - OPENAI_API_KEY (optional)
 *   - OPENROUTER_API_KEY (optional)
 *   - DEFAULT_PROVIDER (default: "gemini")
 *   - ALLOWED_ORIGINS (set to your site domain, e.g. "https://pixora.workspace"; never "*" in production)
 */

import worker from './cloudflare-worker.js';

export default async (request) => {
  // Prefer explicit ALLOWED_ORIGINS, then Netlify's automatic site URL, then production domain placeholder (never "*")
  const allowedOrigins = process.env.ALLOWED_ORIGINS || process.env.URL || 'https://pixora.workspace';
  const env = {
    GEMINI_API_KEY: process.env.GEMINI_API_KEY || '',
    OPENAI_API_KEY: process.env.OPENAI_API_KEY || '',
    OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY || '',
    DEFAULT_PROVIDER: process.env.DEFAULT_PROVIDER || 'gemini',
    ALLOWED_ORIGINS: allowedOrigins,
    RATE_LIMIT_RPM: process.env.RATE_LIMIT_RPM || '30'
  };
  return worker.fetch(request, env);
};

export const config = {
  path: ['/api/ai', '/api/ai/*']
};
