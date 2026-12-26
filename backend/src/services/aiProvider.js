/**
 * aiProvider.js — the only file in this backend that talks to an LLM endpoint.
 *
 * Deliberately SDK-free: plain global `fetch` (Node 18+), no npm install. The
 * alternative was four provider SDKs in the dependency tree of a 2 vCPU box.
 *
 * Design rules, copied from services/emailService.js because they are the right
 * ones and because this module is the same shape of hazard:
 *   1. Lazy. Nothing is read from env at require time. The API boots — and the
 *      test suite runs — with zero AI configuration.
 *   2. FAIL CLOSED. No key, placeholder key, or unknown provider => a typed
 *      `AI_NOT_CONFIGURED` error. Never a silent empty answer: an empty answer
 *      that looks like a generated question is worse than an error.
 *   3. Every request is bounded by an AbortController timeout. A provider that
 *      hangs would otherwise hold an Express request (and the tenant's money)
 *      open indefinitely.
 *   4. Non-2xx becomes a typed error carrying the status, and NEVER the API key.
 *      `fetch` errors are swallowed into `AI_NETWORK` with the message truncated.
 *   5. Usage is normalised to { prompt_tokens, completion_tokens } across all
 *      four providers, because the budget ledger in aiService.js has exactly one
 *      unit of account and ₹ estimates depend on it.
 *
 * Testability: `setFakeProvider(fn)` installs a stand-in for both `complete()`
 * and `transcribe()`. tests/ai.test.cjs uses it to capture prompts and to return
 * canned/malformed/timeout responses. There is no live-provider coverage here
 * because there is no API key on this machine — nothing in this file has been
 * exercised against a real model, and the request/response shapes below are
 * written from the published API contracts, not from observed traffic.
 */

'use strict';

// Same placeholder vocabulary as .env.example. Sending with one of these in place
// produces a confident-looking 401 later, so it is treated as "not configured".
const PLACEHOLDER_RE = /(change_me|changeme|replace_me|your_[a-z0-9_]+_here|xxxxx|sk-xxx+)/i;

/** Machine-readable error codes. Controllers switch on `err.code`, not on text. */
const AI_ERROR_CODES = Object.freeze({
  NOT_CONFIGURED: 'AI_NOT_CONFIGURED',
  TIMEOUT: 'AI_TIMEOUT',
  ABORTED: 'AI_ABORTED',
  NETWORK: 'AI_NETWORK',
  AUTH: 'AI_AUTH',
  RATE_LIMITED: 'AI_RATE_LIMITED',
  UNAVAILABLE: 'AI_PROVIDER_UNAVAILABLE',
  HTTP_ERROR: 'AI_HTTP_ERROR',
  BAD_RESPONSE: 'AI_BAD_RESPONSE',
  UNSUPPORTED: 'AI_UNSUPPORTED',
  RESPONSE_TOO_LARGE: 'AI_RESPONSE_TOO_LARGE',
});

class AiProviderError extends Error {
  constructor(code, message, meta = {}) {
    super(message);
    this.name = 'AiProviderError';
    this.code = code;
    this.status = meta.status ?? null;
    this.provider = meta.provider ?? null;
    this.model = meta.model ?? null;
    // Only used for logging/telemetry decisions; this module does NOT retry —
    // a retry is a second spend, and spend belongs to the budget layer.
    this.retryable = meta.retryable === true;
    if (typeof meta.timeoutMs === 'number') this.timeoutMs = meta.timeoutMs;
  }
}

function env(name, fallback = '') {
  const raw = process.env[name];
  return raw === undefined || raw === null || String(raw).trim() === '' ? fallback : String(raw).trim();
}

function envNum(name, fallback) {
  const n = Number(env(name));
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function looksLikePlaceholder(value) {
  return typeof value === 'string' && value !== '' && PLACEHOLDER_RE.test(value);
}

/**
 * Provider catalogue. `chatPath` / `audioPath` are appended to the base URL, so
 * an OpenAI-compatible gateway (Azure, Bedrock-style tunnels, a university
 * proxy) is `openai_compatible` + AI_BASE_URL with nothing else to change.
 */
const PROVIDERS = Object.freeze({
  openai: {
    label: 'OpenAI',
    defaultBaseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4o-mini',
    chatPath: '/chat/completions',
    audioPath: '/audio/transcriptions',
    defaultTimeoutMs: 30000,
    defaultTemperature: 0.2,
    supportsJsonMode: true,
  },
  openai_compatible: {
    label: 'OpenAI-compatible gateway',
    // No default on purpose: pointing generation at an unknown host is worse
    // than refusing to start. configProblem() reports it.
    defaultBaseUrl: '',
    defaultModel: '',
    chatPath: '/chat/completions',
    audioPath: '/audio/transcriptions',
    defaultTimeoutMs: 30000,
    defaultTemperature: 0.2,
    supportsJsonMode: true,
  },
  anthropic: {
    label: 'Anthropic',
    defaultBaseUrl: 'https://api.anthropic.com/v1',
    defaultModel: 'claude-sonnet-4-20250514',
    chatPath: '/messages',
    audioPath: null,
    defaultTimeoutMs: 45000,
    defaultTemperature: 0.2,
    supportsJsonMode: false,
  },
  gemini: {
    label: 'Google Gemini',
    defaultBaseUrl: 'https://generativelanguage.googleapis.com',
    defaultModel: 'gemini-2.5-flash',
    chatPath: '/v1beta/models/:model:generateContent',
    audioPath: '/v1beta/models/:model:generateContent',
    defaultTimeoutMs: 45000,
    defaultTemperature: 0.2,
    supportsJsonMode: true,
  },
});

function resolveConfig(tenantId = 1) {
  const tid = Number(tenantId) || 1;
  const entry = tenantRuntimeKeys.get(tid) || null;
  const requested = ((entry && entry.provider) || env('AI_PROVIDER') || 'openai').toLowerCase();
  const provider = Object.prototype.hasOwnProperty.call(PROVIDERS, requested) ? requested : null;
  const spec = provider ? PROVIDERS[provider] : null;
  return {
    provider,
    providerRaw: requested,
    label: spec ? spec.label : null,
    apiKey: (entry && entry.key) || env('AI_API_KEY'),
    baseUrl: (env('AI_BASE_URL') || (spec ? spec.defaultBaseUrl : '')).replace(/\/+$/, ''),
    model: env('AI_MODEL') || (spec ? spec.defaultModel : ''),
    temperature: env('AI_TEMPERATURE') === '' ? (spec ? spec.defaultTemperature : 0.2) : Number(env('AI_TEMPERATURE')),
    maxOutputTokens: envNum('AI_MAX_OUTPUT_TOKENS', 2000),
    timeoutMs: envNum('AI_TIMEOUT_MS', spec ? spec.defaultTimeoutMs : 30000),
    maxResponseBytes: envNum('AI_MAX_RESPONSE_BYTES', 512 * 1024),
    supportsJsonMode: spec ? spec.supportsJsonMode : false,
    spec,
  };
}

/** Human-readable reason the module cannot be used, or null when it can. */
function configProblem(cfg = resolveConfig()) {
  if (!cfg.provider) {
    return `AI_PROVIDER='${cfg.providerRaw}' is not one of ${Object.keys(PROVIDERS).join(', ')}`;
  }
  if (!cfg.apiKey) return 'AI_API_KEY is not set';
  if (looksLikePlaceholder(cfg.apiKey)) return 'AI_API_KEY still holds a CHANGE_ME-style placeholder';
  if (!cfg.baseUrl) return 'AI_BASE_URL is required for the openai_compatible provider';
  if (!/^https?:\/\//i.test(cfg.baseUrl)) return 'AI_BASE_URL must be an http(s) URL';
  if (!cfg.model) return 'AI_MODEL is not set (required for the openai_compatible provider)';
  if (!Number.isFinite(cfg.temperature) || cfg.temperature < 0 || cfg.temperature > 1.5) {
    return 'AI_TEMPERATURE must be a number between 0 and 1.5';
  }
  return null;
}

function isConfigured(tenantId = 1) {
  return configProblem(resolveConfig(tenantId)) === null;
}

// ── DB-managed keys (admin UI) ─────────────────────────────────────────────────
// Keys are stored per-tenant in memory (`tenantRuntimeKeys`) so saving or
// deleting a key in one coaching tenant never overwrites another tenant's key.

const tenantRuntimeKeys = new Map();

function setRuntimeKey(key, provider = null, tenantId = 1) {
  const tid = Number(tenantId) || 1;
  const cleanKey = key && String(key).trim() ? String(key).trim() : null;
  const cleanProvider = provider && Object.hasOwn(PROVIDERS, provider) ? provider : null;
  if (!cleanKey) {
    tenantRuntimeKeys.delete(tid);
    return;
  }
  tenantRuntimeKeys.set(tid, { key: cleanKey, provider: cleanProvider });
}

function clearRuntimeKey(tenantId = 1) {
  if (tenantId === null) {
    tenantRuntimeKeys.clear();
    return;
  }
  tenantRuntimeKeys.delete(Number(tenantId) || 1);
}

function runtimeSource(tenantId = 1) {
  const entry = tenantRuntimeKeys.get(Number(tenantId) || 1);
  return entry && entry.key ? 'database' : (env('AI_API_KEY') ? 'env' : 'none');
}

async function loadDbKeys(pool, tenantId = 1) {
  const tid = Number(tenantId) || 1;
  try {
    const r = await pool.query(
      `SELECT key, value FROM system_settings
        WHERE tenant_id = $1 AND key IN ('ai_api_key', 'ai_api_provider')`,
      [tid]
    );
    const row = Object.fromEntries(r.rows.map((x) => [x.key, x.value]));
    if (row.ai_api_key && !looksLikePlaceholder(row.ai_api_key)) {
      setRuntimeKey(row.ai_api_key, row.ai_api_provider || null, tid);
      console.log(`🤖 [AI] provider key loaded from database (tenant ${tid})`);
      return true;
    }
  } catch (err) {
    console.warn('⚠️ [AI] DB key load skipped:', err.message);
  }
  return false;
}

/** Never return a full key to any client. 'sk-abc…wxyz' shape. */
function maskApiKey(key) {
  const k = String(key || '');
  if (k.length <= 8) return k ? '••••' : '';
  return `${k.slice(0, 3)}…${k.slice(-4)}`;
}

// ── test seam ────────────────────────────────────────────────────────────────

let fake = null;

/**
 * Install a stand-in provider: `fn({ kind, payload, config })` ->
 *   { text, usage: { prompt_tokens, completion_tokens }, model? }      (complete)
 *   { text, segments, duration_seconds, usage? }                       (transcribe)
 * or THROW (an AiProviderError-shaped error is passed through untouched).
 * Awaitable returns are supported. Call clearFakeProvider() in teardown so a
 * leaked fake can never make production code look covered.
 */
function setFakeProvider(fn) {
  if (typeof fn !== 'function') throw new TypeError('setFakeProvider expects a function');
  fake = fn;
}
function clearFakeProvider() { fake = null; }
function hasFakeProvider() { return fake !== null; }

// ── wire formats ─────────────────────────────────────────────────────────────

function buildChatRequest(cfg, { messages, system, json, temperature, maxTokens, model }) {
  const useModel = model || cfg.model;
  const useTemperature = Number.isFinite(temperature) ? temperature : cfg.temperature;
  const useMaxTokens = maxTokens || cfg.maxOutputTokens;

  if (cfg.provider === 'anthropic') {
    // Anthropic takes `system` as a top-level string and requires max_tokens.
    const body = {
      model: useModel,
      max_tokens: useMaxTokens,
      temperature: useTemperature,
      messages: messages.map((m) => ({ role: m.role, content: m.content })),
    };
    if (system) body.system = system;
    return {
      url: `${cfg.baseUrl}${PROVIDERS.anthropic.chatPath}`,
      init: {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': cfg.apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify(body),
      },
      parse: parseAnthropicChat,
      model: useModel,
    };
  }

  if (cfg.provider === 'gemini') {
    // Key goes in a HEADER, not the query string: a URL ends up in access logs,
    // an Authorization header usually does not.
    const contents = messages.map((m) => ({
      role: m.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: m.content }],
    }));
    const generationConfig = { temperature: useTemperature, maxOutputTokens: useMaxTokens };
    if (json && PROVIDERS.gemini.supportsJsonMode) generationConfig.responseMimeType = 'application/json';
    const body = { contents, generationConfig };
    if (system) body.systemInstruction = { parts: [{ text: system }] };
    return {
      url: `${cfg.baseUrl}/v1beta/models/${encodeURIComponent(useModel)}:generateContent`,
      init: {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': cfg.apiKey },
        body: JSON.stringify(body),
      },
      parse: parseGeminiChat,
      model: useModel,
    };
  }

  // openai + openai_compatible share a wire format. System goes in as its own
  // turn — dropping it here would send the guardrail instructions to the model
  // as "the user said", which is the one thing a prompt injection can exploit.
  const chatMessages = system ? [{ role: 'system', content: system }].concat(messages) : messages;
  const body = {
    model: useModel,
    messages: chatMessages,
    temperature: useTemperature,
    max_tokens: useMaxTokens,
  };
  if (json && cfg.supportsJsonMode) body.response_format = { type: 'json_object' };
  return {
    url: `${cfg.baseUrl}${cfg.spec.chatPath}`,
    init: {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.apiKey}` },
      body: JSON.stringify(body),
    },
    parse: parseOpenaiChat,
    model: useModel,
  };
}

function parseOpenaiChat(data) {
  const choice = Array.isArray(data?.choices) ? data.choices[0] : null;
  const text = choice?.message?.content;
  if (typeof text !== 'string') return { error: 'no choices[0].message.content in the response' };
  return {
    text,
    usage: {
      prompt_tokens: Number(data?.usage?.prompt_tokens) || 0,
      completion_tokens: Number(data?.usage?.completion_tokens) || 0,
    },
    finish_reason: choice?.finish_reason ?? null,
  };
}

function parseAnthropicChat(data) {
  const parts = Array.isArray(data?.content) ? data.content : [];
  const text = parts.filter((p) => p && p.type === 'text' && typeof p.text === 'string').map((p) => p.text).join('');
  if (!text) return { error: 'no text block in the response' };
  return {
    text,
    usage: {
      prompt_tokens: Number(data?.usage?.input_tokens) || 0,
      completion_tokens: Number(data?.usage?.output_tokens) || 0,
    },
    finish_reason: data?.stop_reason ?? null,
  };
}

function parseGeminiChat(data) {
  const parts = data?.candidates?.[0]?.content?.parts;
  const text = Array.isArray(parts) ? parts.map((p) => (typeof p?.text === 'string' ? p.text : '')).join('') : '';
  if (!text) return { error: 'no candidates[0].content.parts text in the response' };
  return {
    text,
    usage: {
      prompt_tokens: Number(data?.usageMetadata?.promptTokenCount) || 0,
      completion_tokens: Number(data?.usageMetadata?.candidatesTokenCount) || 0,
    },
    finish_reason: data?.candidates?.[0]?.finishReason ?? null,
  };
}

function statusToCode(status) {
  if (status === 401 || status === 403) return AI_ERROR_CODES.AUTH;
  if (status === 429) return AI_ERROR_CODES.RATE_LIMITED;
  if (status >= 500) return AI_ERROR_CODES.UNAVAILABLE;
  return AI_ERROR_CODES.HTTP_ERROR;
}

/** Read the body with a byte ceiling so a broken/surprising endpoint cannot
 *  OOM the box. Returns text; throws AiProviderError on oversize. */
async function readBodyCapped(res, maxBytes, cfg) {
  if (typeof res.text !== 'function') return '';
  const text = await res.text();
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    throw new AiProviderError(AI_ERROR_CODES.RESPONSE_TOO_LARGE,
      `Provider response is ${Buffer.byteLength(text, 'utf8')} bytes, over the ${maxBytes} byte cap`,
      { provider: cfg.provider, model: cfg.model, status: res.status });
  }
  return text;
}

async function httpPostJson(cfg, request, label) {
  const ctrl = new AbortController();
  // Deliberately NOT unref()'d (which is what emailService.js does for its race
  // guard): an unref'd watchdog lets a quiet process exit while a request is
  // still open, so the awaiter never resolves and no ledger row is ever written.
  // The timer is cleared in `finally`, so it cannot outlive the request it bounds.
  const timer = setTimeout(() => ctrl.abort(), cfg.timeoutMs);

  let res;
  let raw;
  try {
    res = await fetch(request.url, { ...request.init, signal: ctrl.signal });
    raw = await readBodyCapped(res, cfg.maxResponseBytes, cfg);
  } catch (err) {
    if (err instanceof AiProviderError) throw err;
    if (ctrl.signal.aborted) {
      throw new AiProviderError(AI_ERROR_CODES.TIMEOUT,
        `AI ${label} timed out after ${cfg.timeoutMs}ms (${cfg.provider}/${cfg.model})`,
        { provider: cfg.provider, model: cfg.model, timeoutMs: cfg.timeoutMs, retryable: true });
    }
    // fetch's own failures are TypeError/AbortError with useful-but-noisy text.
    throw new AiProviderError(AI_ERROR_CODES.NETWORK,
      `AI ${label} network failure: ${String(err && err.message).slice(0, 200)}`,
      { provider: cfg.provider, model: cfg.model, retryable: true });
  } finally {
    clearTimeout(timer);
  }

  if (!res.ok) {
    // Body is truncated and never contains the key; the key is a header.
    const snippet = String(raw || '').replace(/\s+/g, ' ').slice(0, 300);
    throw new AiProviderError(statusToCode(res.status),
      `AI ${label} returned HTTP ${res.status}${snippet ? `: ${snippet}` : ''}`,
      { status: res.status, provider: cfg.provider, model: cfg.model,
        retryable: res.status === 429 || res.status >= 500 });
  }

  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new AiProviderError(AI_ERROR_CODES.BAD_RESPONSE,
      `AI ${label} returned a non-JSON body: ${String(raw).replace(/\s+/g, ' ').slice(0, 200)}`,
      { provider: cfg.provider, model: cfg.model });
  }
  return data;
}

/**
 * complete() — one chat/text call. Returns { text, usage, model, provider,
 * finish_reason }. Throws AiProviderError; never returns a half-answer.
 *
 * opts.messages takes precedence, otherwise [{role:'user', content: user}] with
 * opts.system as the system turn — the guardrail layer always passes a scrubbed
 * `user` string, so callers cannot smuggle a pre-built message array past it
 * except deliberately (transcription summaries do not).
 */
async function complete(opts = {}, cfgOverride = null) {
  const cfg = cfgOverride || resolveConfig(opts.tenantId || 1);

  if (fake) {
    const out = await fake({ kind: 'complete', opts, payload: buildChatRequest(cfg, normalize(opts)), config: cfg });
    return normalizeCompletion(out, cfg);
  }

  const problem = configProblem(cfg);
  if (problem) {
    throw new AiProviderError(AI_ERROR_CODES.NOT_CONFIGURED,
      `AI provider is not configured: ${problem}`, { provider: cfg.provider, model: cfg.model });
  }

  const request = buildChatRequest(cfg, normalize(opts));
  const data = await httpPostJson(cfg, request, 'completion');
  const parsed = request.parse(data);
  if (parsed.error) {
    throw new AiProviderError(AI_ERROR_CODES.BAD_RESPONSE,
      `AI completion unusable — ${parsed.error}`, { provider: cfg.provider, model: request.model });
  }
  return normalizeCompletion({ ...parsed, model: request.model }, cfg);
}

function normalize(opts) {
  const messages = Array.isArray(opts.messages) && opts.messages.length
    ? opts.messages
    : [{ role: 'user', content: String(opts.user ?? opts.prompt ?? '') }];
  return { messages, system: opts.system, json: opts.json === true,
    temperature: opts.temperature, maxTokens: opts.maxTokens, model: opts.model };
}

function normalizeCompletion(out, cfg) {
  if (!out || typeof out !== 'object') {
    throw new AiProviderError(AI_ERROR_CODES.BAD_RESPONSE, 'AI provider returned nothing', { provider: cfg.provider });
  }
  if (typeof out.text !== 'string') {
    throw new AiProviderError(AI_ERROR_CODES.BAD_RESPONSE,
      'AI provider returned a response without text', { provider: cfg.provider, model: out.model || cfg.model });
  }
  const usage = out.usage || {};
  return {
    text: out.text,
    model: out.model || cfg.model,
    provider: out.provider || cfg.provider,
    usage: {
      prompt_tokens: Math.max(0, Number(usage.prompt_tokens) || 0),
      completion_tokens: Math.max(0, Number(usage.completion_tokens) || 0),
      audio_minutes: Math.max(0, Number(usage.audio_minutes) || 0),
    },
    finish_reason: out.finish_reason ?? null,
  };
}

/**
 * transcribe() — audio in, text + segments out. Only the OpenAI-style providers
 * are wired; Anthropic has no STT endpoint, and Gemini audio goes through the
 * same generateContent path with an inline_data part, which is NOT implemented
 * here because nothing has been tested against it. Callers get AI_UNSUPPORTED
 * instead of a confident wrong request.
 */
async function transcribe(opts = {}, cfgOverride = null) {
  const cfg = cfgOverride || resolveConfig(opts.tenantId || 1);
  const audioPath = cfg.spec ? cfg.spec.audioPath : null;

  if (fake) {
    const out = await fake({ kind: 'transcribe', opts, config: cfg });
    const text = typeof out?.text === 'string' ? out.text : '';
    return {
      text,
      segments: Array.isArray(out?.segments) ? out.segments : null,
      language: out?.language || opts.language || 'en',
      duration_seconds: Number(out?.duration_seconds) || null,
      model: out?.model || opts.model || cfg.model,
      provider: cfg.provider,
      usage: {
        prompt_tokens: Number(out?.usage?.prompt_tokens) || 0,
        completion_tokens: Number(out?.usage?.completion_tokens) || 0,
        audio_minutes: Number(out?.usage?.audio_minutes) || (Number(out?.duration_seconds) || 0) / 60,
      },
    };
  }

  const problem = configProblem(cfg);
  if (problem) {
    throw new AiProviderError(AI_ERROR_CODES.NOT_CONFIGURED,
      `AI provider is not configured: ${problem}`, { provider: cfg.provider, model: cfg.model });
  }
  if (!audioPath) {
    throw new AiProviderError(AI_ERROR_CODES.UNSUPPORTED,
      `Transcription is not supported by provider '${cfg.provider}'. Set AI_PROVIDER=openai (or whisper/gemini via an OpenAI-compatible gateway).`,
      { provider: cfg.provider });
  }

  const fs = require('fs');
  const filePath = opts.filePath;
  if (!filePath || !fs.existsSync(filePath)) {
    throw new AiProviderError(AI_ERROR_CODES.BAD_RESPONSE,
      `Transcription source file is missing: ${String(filePath).slice(0, 200)}`, { provider: cfg.provider });
  }
  // Stream the audio from disk instead of buffering it: a 60-minute lecture used
  // to be read fully into a Buffer (a heap spike on the box that can least afford
  // it) before upload. openAsBlob is file-backed and lazy, and undici streams it
  // while serializing the multipart body.
  const fileBlob = await fs.openAsBlob(filePath);
  const form = new FormData();
  form.append('model', opts.model || env('AI_TRANSCRIBE_MODEL') || 'whisper-1');
  form.append('file', fileBlob, opts.fileName || require('path').basename(filePath));
  if (opts.language) form.append('language', opts.language);
  form.append('response_format', 'verbose_json');
  if (opts.prompt) form.append('prompt', String(opts.prompt).slice(0, 224));

  const ctrl = new AbortController();
  // Same reasoning as httpPostJson: the watchdog stays ref'd so a long upload can
  // always be bounded, and it is cleared in `finally`.
  const timer = setTimeout(() => ctrl.abort(), Math.max(cfg.timeoutMs, envNum('AI_TRANSCRIBE_TIMEOUT_MS', 120000)));
  let res;
  let raw;
  const url = `${cfg.baseUrl}${audioPath}`;
  try {
    res = await fetch(url, {
      method: 'POST',
      // NOTE: no content-type header — FormData sets its own boundary.
      headers: { authorization: `Bearer ${cfg.apiKey}` },
      body: form,
      signal: ctrl.signal,
    });
    raw = await readBodyCapped(res, cfg.maxResponseBytes, cfg);
  } catch (err) {
    if (err instanceof AiProviderError) throw err;
    if (ctrl.signal.aborted) {
      throw new AiProviderError(AI_ERROR_CODES.TIMEOUT, 'AI transcription timed out',
        { provider: cfg.provider, retryable: true });
    }
    throw new AiProviderError(AI_ERROR_CODES.NETWORK,
      `AI transcription network failure: ${String(err && err.message).slice(0, 200)}`,
      { provider: cfg.provider, retryable: true });
  } finally {
    clearTimeout(timer);
  }

  if (!res.ok) {
    throw new AiProviderError(statusToCode(res.status),
      `AI transcription returned HTTP ${res.status}: ${String(raw).replace(/\s+/g, ' ').slice(0, 300)}`,
      { status: res.status, provider: cfg.provider, retryable: res.status === 429 || res.status >= 500 });
  }

  let data;
  try { data = JSON.parse(raw); } catch {
    throw new AiProviderError(AI_ERROR_CODES.BAD_RESPONSE, 'AI transcription returned a non-JSON body',
      { provider: cfg.provider });
  }
  return {
    text: typeof data.text === 'string' ? data.text : '',
    segments: Array.isArray(data.segments) ? data.segments : null,
    language: data.language || opts.language || 'en',
    duration_seconds: Number(data.duration) || null,
    model: data.model || form.get('model'),
    provider: cfg.provider,
    usage: {
      prompt_tokens: 0,
      completion_tokens: 0,
      // Whisper bills per minute of audio. Providers that omit it get the actual
      // media duration so the ledger is never zero for a 60-minute lecture.
      audio_minutes: Number(data.usage?.audio_minutes) || (Number(data.duration) || 0) / 60,
    },
  };
}

module.exports = {
  AI_ERROR_CODES,
  AiProviderError,
  PROVIDERS,
  resolveConfig,
  configProblem,
  isConfigured,
  complete,
  transcribe,
  setFakeProvider,
  clearFakeProvider,
  hasFakeProvider,
  setRuntimeKey,
  clearRuntimeKey,
  runtimeSource,
  loadDbKeys,
  maskApiKey,
  // Exported for tests that assert the exact wire shape of each adapter.
  _internals: { buildChatRequest, parseOpenaiChat, parseAnthropicChat, parseGeminiChat, statusToCode },
};
