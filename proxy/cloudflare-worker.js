/**
 * PIXORA AI Backend Proxy — Cloudflare Worker
 *
 * Keeps API keys securely in Cloudflare Worker Environment Variables (Secrets)
 * so all visitors can use AI features without exposing keys in the browser.
 *
 * Required Secrets (configure via `wrangler secret put <NAME>`):
 *   - GEMINI_API_KEY       (Google AI Studio / Gemini Developer API key)
 *   - OPENAI_API_KEY       (Optional: OpenAI API key)
 *   - OPENROUTER_API_KEY   (Optional: OpenRouter API key)
 *
 * Optional Environment Variables (in wrangler.toml):
 *   - DEFAULT_PROVIDER     ("gemini" | "openai" | "openrouter", default: "gemini")
 *   - ALLOWED_ORIGINS      (comma-separated production domains; use "*" ONLY for local testing)
 *   - RATE_LIMIT_RPM       (fallback RPM per IP when Cloudflare Rate Limiting binding is absent, default: "30")
 *   - PIXORA_RATE_LIMITER  (official Cloudflare Rate Limiting binding via [[ratelimits]])
 *
 * Endpoints:
 *   GET  /health           -> Returns proxy availability & configured providers (no keys exposed)
 *   GET  /models           -> Queries live ListModels from upstream API (no hardcoded models)
 *   POST /generate         -> Proxies text + multimodal vision requests to upstream API
 */

// In-memory Map fallback (used only in local dev / Netlify when Cloudflare Rate Limiting binding is absent)
const ipBuckets = new Map();

function evaluateCors(request, env) {
  const origin = request.headers.get('Origin') || '';
  const allowedRaw = (env.ALLOWED_ORIGINS || '').trim();
  let allowOrigin = '';
  let originAllowed = true;

  if (allowedRaw === '*') {
    // Wildcard allowed ONLY when explicitly set for local testing
    allowOrigin = '*';
  } else if (allowedRaw) {
    const allowed = allowedRaw.split(',').map(s => s.trim()).filter(Boolean);
    if (!origin) {
      // Non-browser / same-origin server calls without Origin header
      allowOrigin = allowed[0] || '';
    } else if (allowed.includes(origin)) {
      allowOrigin = origin;
    } else {
      originAllowed = false;
    }
  } else if (origin) {
    // Fail closed if ALLOWED_ORIGINS is omitted on cross-origin browser requests
    originAllowed = false;
  }

  const headers = {
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Pixora-Client',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin'
  };
  if (allowOrigin) headers['Access-Control-Allow-Origin'] = allowOrigin;
  return { headers, originAllowed };
}

function jsonResponse(body, status, corsHeaders) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...corsHeaders
    }
  });
}

async function checkRateLimit(request, env) {
  const ip =
    request.headers.get('CF-Connecting-IP') ||
    request.headers.get('X-Forwarded-For')?.split(',')[0]?.trim() ||
    'unknown';

  // 1. Official Cloudflare Workers Rate Limiting Binding (distributed edge enforcement)
  if (env.PIXORA_RATE_LIMITER && typeof env.PIXORA_RATE_LIMITER.limit === 'function') {
    const outcome = await env.PIXORA_RATE_LIMITER.limit({ key: `pixora:${ip}` });
    return {
      allowed: !!outcome.success,
      retryAfterSec: 60,
      engine: 'cloudflare-binding'
    };
  }

  // 2. In-memory Map fallback (for local development or serverless runtimes without CF binding)
  const rpm = Math.max(5, parseInt(env.RATE_LIMIT_RPM || '30', 10) || 30);
  const now = Date.now();
  const windowStart = now - 60000;
  const entry = (ipBuckets.get(ip) || []).filter(ts => ts > windowStart);
  if (entry.length >= rpm) {
    return { allowed: false, retryAfterSec: Math.ceil((entry[0] + 60000 - now) / 1000), engine: 'memory-map-fallback' };
  }
  entry.push(now);
  ipBuckets.set(ip, entry);
  return { allowed: true, remaining: rpm - entry.length, engine: 'memory-map-fallback' };
}

function getConfiguredProviders(env) {
  const list = [];
  if (env.GEMINI_API_KEY) list.push('gemini');
  if (env.OPENAI_API_KEY) list.push('openai');
  if (env.OPENROUTER_API_KEY) list.push('openrouter');
  return list;
}

function resolveProvider(requested, env) {
  const configured = getConfiguredProviders(env);
  if (requested && configured.includes(requested)) return requested;
  const def = (env.DEFAULT_PROVIDER || 'gemini').toLowerCase();
  if (configured.includes(def)) return def;
  return configured[0] || null;
}

async function listUpstreamModels(provider, env) {
  if (provider === 'gemini') {
    const resp = await fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=100', {
      headers: { 'x-goog-api-key': env.GEMINI_API_KEY }
    });
    if (!resp.ok) {
      const err = await resp.json().catch(() => ({}));
      throw new Error(err.error?.message || `Gemini ListModels HTTP ${resp.status}`);
    }
    const data = await resp.json();
    return (data.models || [])
      .filter(m => Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes('generateContent'))
      .map(m => ({
        id: String(m.name || '').replace(/^models\//, ''),
        name: m.displayName || String(m.name || '').replace(/^models\//, ''),
        provider: 'gemini',
        inputTokenLimit: m.inputTokenLimit || null,
        outputTokenLimit: m.outputTokenLimit || null,
        vision: true
      }));
  }

  if (provider === 'openai') {
    const resp = await fetch('https://api.openai.com/v1/models', {
      headers: { 'Authorization': `Bearer ${env.OPENAI_API_KEY}` }
    });
    if (!resp.ok) {
      const err = await resp.json().catch(() => ({}));
      throw new Error(err.error?.message || `OpenAI ListModels HTTP ${resp.status}`);
    }
    const data = await resp.json();
    return (data.data || [])
      .map(m => ({
        id: m.id,
        name: m.id,
        provider: 'openai',
        vision: /gpt-4|gpt-5|o1|o3|o4|omni/i.test(m.id)
      }))
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  if (provider === 'openrouter') {
    const resp = await fetch('https://openrouter.ai/api/v1/models', {
      headers: { 'Authorization': `Bearer ${env.OPENROUTER_API_KEY}` }
    });
    if (!resp.ok) {
      const err = await resp.json().catch(() => ({}));
      throw new Error(err.error?.message || `OpenRouter ListModels HTTP ${resp.status}`);
    }
    const data = await resp.json();
    return (data.data || []).slice(0, 120).map(m => ({
      id: m.id,
      name: m.name || m.id,
      provider: 'openrouter',
      contextLength: m.context_length || null,
      vision: Array.isArray(m.architecture?.input_modalities)
        ? m.architecture.input_modalities.includes('image')
        : /vision|gemini|gpt-4o|claude-3|claude-4/i.test(m.id)
    }));
  }

  throw new Error('Unsupported or unconfigured provider');
}

async function runGeneration(provider, model, payload, env) {
  const { prompt, systemInstruction, images = [], responseMimeType = 'application/json', temperature = 0.2 } = payload;

  // Dynamically resolve a model from ListModels if caller did not specify one
  let activeModel = (model || '').trim();
  if (!activeModel) {
    const liveModels = await listUpstreamModels(provider, env);
    if (!liveModels.length) throw new Error(`No models returned by ${provider} ListModels`);
    const preferred = liveModels.find(m => /flash|mini/i.test(m.id)) || liveModels[0];
    activeModel = preferred.id;
  }

  if (provider === 'gemini') {
    const parts = [{ text: prompt }];
    for (const img of images) {
      if (img && img.data && img.mimeType) {
        parts.push({ inline_data: { mime_type: img.mimeType, data: img.data } });
      }
    }
    const body = {
      contents: [{ parts }],
      generationConfig: { temperature }
    };
    if (responseMimeType === 'application/json') {
      body.generationConfig.responseMimeType = 'application/json';
    }
    if (systemInstruction) {
      body.systemInstruction = { parts: [{ text: systemInstruction }] };
    }

    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(activeModel)}:generateContent`;
    const resp = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': env.GEMINI_API_KEY
      },
      body: JSON.stringify(body)
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      throw new Error(data.error?.message || `Gemini API HTTP ${resp.status}`);
    }
    const text = data.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('') || '';
    return {
      text,
      model: activeModel,
      provider: 'gemini',
      usage: data.usageMetadata || null
    };
  }

  if (provider === 'openai' || provider === 'openrouter') {
    const isOpenRouter = provider === 'openrouter';
    const endpoint = isOpenRouter
      ? 'https://openrouter.ai/api/v1/chat/completions'
      : 'https://api.openai.com/v1/chat/completions';
    const apiKey = isOpenRouter ? env.OPENROUTER_API_KEY : env.OPENAI_API_KEY;

    const userContent = [{ type: 'text', text: prompt }];
    for (const img of images) {
      if (img && img.data && img.mimeType) {
        userContent.push({
          type: 'image_url',
          image_url: { url: `data:${img.mimeType};base64,${img.data}` }
        });
      }
    }

    const messages = [];
    if (systemInstruction) messages.push({ role: 'system', content: systemInstruction });
    messages.push({ role: 'user', content: userContent });

    const reqBody = { model: activeModel, messages, temperature };
    if (responseMimeType === 'application/json') {
      reqBody.response_format = { type: 'json_object' };
    }

    const headers = {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`
    };
    if (isOpenRouter) {
      headers['HTTP-Referer'] = 'https://pixora.workspace';
      headers['X-Title'] = 'PIXORA Workspace';
    }

    const resp = await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify(reqBody) });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      throw new Error(data.error?.message || `${provider} API HTTP ${resp.status}`);
    }
    const text = data.choices?.[0]?.message?.content || '';
    return {
      text,
      model: data.model || activeModel,
      provider,
      usage: data.usage || null
    };
  }

  throw new Error('Unsupported provider');
}

export default {
  async fetch(request, env) {
    const { headers: cors, originAllowed } = evaluateCors(request, env);
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: originAllowed ? 204 : 403, headers: cors });
    }
    if (!originAllowed) {
      return jsonResponse({ ok: false, error: 'Origin not allowed by ALLOWED_ORIGINS policy.' }, 403, cors);
    }

    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const configured = getConfiguredProviders(env);

    if (request.method === 'GET' && (path.endsWith('/health') || path === '/')) {
      return jsonResponse({
        ok: configured.length > 0,
        service: 'pixora-ai-proxy',
        runtime: 'cloudflare-worker',
        rateLimiter: env.PIXORA_RATE_LIMITER ? 'cloudflare-binding' : 'memory-map-fallback',
        providers: configured,
        defaultProvider: resolveProvider(null, env)
      }, 200, cors);
    }

    const rate = await checkRateLimit(request, env);
    if (!rate.allowed) {
      return jsonResponse(
        { ok: false, error: `Rate limit exceeded (${rate.engine}). Retry after ${rate.retryAfterSec}s.` },
        429,
        { ...cors, 'Retry-After': String(rate.retryAfterSec) }
      );
    }

    if (request.method === 'GET' && path.endsWith('/models')) {
      const requestedProvider = (url.searchParams.get('provider') || '').toLowerCase();
      const provider = resolveProvider(requestedProvider, env);
      if (!provider) {
        return jsonResponse({ ok: false, error: 'No AI provider API key is configured in Worker Secrets.' }, 503, cors);
      }
      try {
        const models = await listUpstreamModels(provider, env);
        return jsonResponse({ ok: true, provider, count: models.length, models }, 200, cors);
      } catch (err) {
        return jsonResponse({ ok: false, provider, error: err.message || 'ListModels failed' }, 502, cors);
      }
    }

    if (request.method === 'POST' && path.endsWith('/generate')) {
      let body;
      try {
        body = await request.json();
      } catch (_) {
        return jsonResponse({ ok: false, error: 'Invalid JSON request body.' }, 400, cors);
      }

      if (!body || typeof body.prompt !== 'string' || !body.prompt.trim()) {
        return jsonResponse({ ok: false, error: 'Missing required field: prompt.' }, 400, cors);
      }

      const provider = resolveProvider((body.provider || '').toLowerCase(), env);
      if (!provider) {
        return jsonResponse({ ok: false, error: 'No AI provider API key configured on proxy server.' }, 503, cors);
      }

      try {
        const result = await runGeneration(provider, body.model, body, env);
        return jsonResponse({ ok: true, ...result }, 200, cors);
      } catch (err) {
        return jsonResponse({ ok: false, provider, error: err.message || 'Upstream AI call failed' }, 502, cors);
      }
    }

    return jsonResponse({ ok: false, error: 'Route not found. Use GET /health, GET /models, or POST /generate.' }, 404, cors);
  }
};
