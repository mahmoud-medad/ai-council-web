// Provider layer: one client for every supported API.
//
// - OpenAI, DeepSeek, OpenRouter, Groq and Gemini (OpenAI-compatible endpoint) go through the
//   same /chat/completions code path.
// - Anthropic uses its native /v1/messages streaming API.
// - "stub" is a local, clearly labelled test provider: no network call, no key, used to prove
//   the orchestration end to end. It is never presented as a real model.
//
// Every failure is thrown as ProviderError with a status/code so the UI can show it.

import { PROVIDERS } from './pricing.js';

export class ProviderError extends Error {
  constructor(message, { provider, model, status, code, retryable = false, detail = '' } = {}) {
    super(message);
    this.name = 'ProviderError';
    this.provider = provider;
    this.model = model;
    this.status = status || null;
    this.code = code || 'provider_error';
    this.retryable = Boolean(retryable);
    this.detail = detail;
  }
  toJSON() {
    return {
      message: this.message,
      provider: this.provider,
      model: this.model,
      status: this.status,
      code: this.code,
      retryable: this.retryable,
      detail: this.detail
    };
  }
}

export function providerMeta(id) {
  return PROVIDERS.find((p) => p.id === id) || null;
}

const RETRY_STATUS = new Set([402, 408, 409, 425, 429, 500, 502, 503, 504, 529]);

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new ProviderError('interrupted', { code: 'aborted' }));
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(t);
        reject(new ProviderError('interrupted', { code: 'aborted' }));
      },
      { once: true }
    );
  });
}

async function readError(res) {
  let body = '';
  try {
    body = await res.text();
  } catch {
    /* ignore */
  }
  let msg = body;
  try {
    const parsed = JSON.parse(body);
    msg =
      parsed?.error?.message ||
      parsed?.message ||
      parsed?.error?.type ||
      (typeof parsed?.error === 'string' ? parsed.error : '') ||
      body;
  } catch {
    /* keep raw */
  }
  return { message: String(msg || res.statusText || 'request failed').slice(0, 800), raw: body.slice(0, 2000) };
}

/**
 * Stream a chat completion.
 * @returns {Promise<{text:string, usage:{input_tokens:number, output_tokens:number}, finishReason:string|null}>}
 */
export async function streamChat(opts) {
  const { provider } = opts;
  if (provider === 'stub') {
    const { stubStream } = await import('./stub.js');
    return stubStream(opts);
  }
  const meta = providerMeta(provider);
  if (!meta) throw new ProviderError(`Unknown provider: ${provider}`, { provider, model: opts.model, code: 'unknown_provider' });
  if (meta.needsKey && !opts.apiKey) {
    throw new ProviderError(
      `No API key configured for ${meta.label}. Add one in Settings → API keys.`,
      { provider, model: opts.model, code: 'missing_key', status: 401 }
    );
  }
  if (provider === 'anthropic') return anthropicStream(opts, meta);
  return openAiCompatStream(opts, meta);
}

function baseUrlFor(opts, meta) {
  const base = (opts.baseUrl || meta.baseUrl || '').replace(/\/+$/, '');
  if (!base) {
    throw new ProviderError('This provider needs a base URL (Settings → API keys).', {
      provider: opts.provider,
      model: opts.model,
      code: 'missing_base_url'
    });
  }
  return base;
}

async function openAiCompatStream(opts, meta) {
  const { model, apiKey, messages, temperature, maxTokens, signal, onDelta } = opts;
  const url = `${baseUrlFor(opts, meta)}/chat/completions`;
  const headers = { 'content-type': 'application/json' };
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;
  if (opts.provider === 'openrouter') {
    headers['HTTP-Referer'] = opts.referer || 'http://localhost:8787';
    headers['X-Title'] = 'AI Council';
  }
  const bodyFor = (withUsage) => {
    const body = {
      model,
      messages,
      temperature: typeof temperature === 'number' ? temperature : 0.7,
      stream: true
    };
    if (maxTokens) body.max_tokens = maxTokens;
    if (withUsage) body.stream_options = { include_usage: true };
    return JSON.stringify(body);
  };

  let res = await fetchWithRetry(url, { method: 'POST', headers, body: bodyFor(true), signal, provider: opts.provider, model });
  if (res.status === 400) {
    // Some OpenAI-compatible servers reject stream_options. Retry once without it.
    const err = await readError(res.clone ? res.clone() : res);
    if (/stream_options|include_usage|unrecognized|unknown field/i.test(err.message)) {
      res = await fetchWithRetry(url, { method: 'POST', headers, body: bodyFor(false), signal, provider: opts.provider, model });
    } else {
      throw new ProviderError(err.message, {
        provider: opts.provider,
        model,
        status: 400,
        code: 'bad_request',
        detail: err.raw
      });
    }
  }
  if (!res.ok) {
    const err = await readError(res);
    throw new ProviderError(err.message, {
      provider: opts.provider,
      model,
      status: res.status,
      code: httpCode(res.status),
      retryable: RETRY_STATUS.has(res.status),
      detail: err.raw
    });
  }

  let text = '';
  let usage = { input_tokens: 0, output_tokens: 0 };
  let finishReason = null;
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buf.indexOf('\n\n')) !== -1) {
      const chunk = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      for (const line of chunk.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('data:')) continue;
        const data = trimmed.slice(5).trim();
        if (!data || data === '[DONE]') continue;
        let json;
        try {
          json = JSON.parse(data);
        } catch {
          continue;
        }
        if (json.error) {
          throw new ProviderError(json.error.message || 'provider error', {
            provider: opts.provider,
            model,
            code: 'stream_error',
            detail: JSON.stringify(json.error).slice(0, 1000)
          });
        }
        const delta = json.choices?.[0]?.delta?.content;
        if (delta) {
          text += delta;
          onDelta?.(delta);
        }
        const fr = json.choices?.[0]?.finish_reason;
        if (fr) finishReason = fr;
        if (json.usage) {
          usage = {
            input_tokens: json.usage.prompt_tokens || json.usage.input_tokens || 0,
            output_tokens: json.usage.completion_tokens || json.usage.output_tokens || 0
          };
        }
      }
    }
  }
  return { text, usage, finishReason };
}

async function anthropicStream(opts, meta) {
  const { model, apiKey, messages, temperature, maxTokens, signal, onDelta } = opts;
  const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
  const rest = messages
    .filter((m) => m.role !== 'system')
    .map((m) => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: m.content }));
  const url = `${baseUrlFor(opts, meta)}/messages`;
  const res = await fetchWithRetry(
    url,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        'anthropic-dangerous-direct-browser-access': 'true'
      },
      body: JSON.stringify({
        model,
        max_tokens: maxTokens || 1024,
        temperature: typeof temperature === 'number' ? temperature : 0.7,
        system: system || undefined,
        messages: rest.length ? rest : [{ role: 'user', content: '...' }],
        stream: true
      }),
      signal,
      provider: opts.provider,
      model
    }
  );
  if (!res.ok) {
    const err = await readError(res);
    throw new ProviderError(err.message, {
      provider: opts.provider,
      model,
      status: res.status,
      code: httpCode(res.status),
      retryable: RETRY_STATUS.has(res.status),
      detail: err.raw
    });
  }
  let text = '';
  const usage = { input_tokens: 0, output_tokens: 0 };
  let finishReason = null;
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buf.indexOf('\n\n')) !== -1) {
      const chunk = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      let eventName = '';
      let dataLine = '';
      for (const line of chunk.split('\n')) {
        if (line.startsWith('event:')) eventName = line.slice(6).trim();
        else if (line.startsWith('data:')) dataLine += line.slice(5).trim();
      }
      if (!dataLine) continue;
      let json;
      try {
        json = JSON.parse(dataLine);
      } catch {
        continue;
      }
      const type = json.type || eventName;
      if (type === 'content_block_delta' && json.delta?.text) {
        text += json.delta.text;
        onDelta?.(json.delta.text);
      } else if (type === 'message_start' && json.message?.usage) {
        usage.input_tokens = json.message.usage.input_tokens || 0;
      } else if (type === 'message_delta') {
        if (json.usage?.output_tokens) usage.output_tokens = json.usage.output_tokens;
        if (json.delta?.stop_reason) finishReason = json.delta.stop_reason;
      } else if (type === 'error') {
        throw new ProviderError(json.error?.message || 'anthropic stream error', {
          provider: opts.provider,
          model,
          code: 'stream_error',
          detail: JSON.stringify(json.error || {}).slice(0, 1000)
        });
      }
    }
  }
  return { text, usage, finishReason };
}

function httpCode(status) {
  if (status === 401 || status === 403) return 'auth_error';
  if (status === 404) return 'model_not_found';
  if (status === 429) return 'rate_limited';
  if (status >= 500) return 'provider_unavailable';
  return 'provider_error';
}

async function fetchWithRetry(url, { method, headers, body, signal, provider, model, attempts = 3 }) {
  let lastErr = null;
  for (let i = 0; i < attempts; i += 1) {
    let res;
    try {
      res = await fetch(url, { method, headers, body, signal });
    } catch (err) {
      if (signal?.aborted) throw new ProviderError('interrupted', { provider, model, code: 'aborted' });
      lastErr = new ProviderError(`Network error: ${err.message}`, {
        provider,
        model,
        code: 'network_error',
        retryable: true
      });
      if (i < attempts - 1) {
        await sleep(400 * 2 ** i, signal);
        continue;
      }
      throw lastErr;
    }
    if (res.ok || !RETRY_STATUS.has(res.status)) return res;
    const retryAfter = Number(res.headers.get('retry-after')) || 0;
    const err = await readError(res);
    const bodyWait = (() => {
      const m = /retry after (\d+)s/i.exec(`${err.message} ${err.raw}`);
      return m ? Number(m[1]) * 1000 : 0;
    })();
    lastErr = new ProviderError(err.message, {
      provider,
      model,
      status: res.status,
      code: httpCode(res.status),
      retryable: true,
      detail: err.raw
    });
    if (i < attempts - 1) {
      await sleep(Math.min(65000, retryAfter * 1000 || bodyWait || 500 * 2 ** i), signal);
      continue;
    }
    throw lastErr;
  }
  throw lastErr || new ProviderError('request failed', { provider, model });
}

// Small non-streaming call used by "Test key".
export async function testKey({ provider, apiKey, baseUrl, model }) {
  const meta = providerMeta(provider);
  if (!meta) throw new ProviderError('Unknown provider', { provider, code: 'unknown_provider' });
  if (provider === 'stub') return { ok: true, message: 'Stub provider needs no key.' };
  let text = '';
  const res = await streamChat({
    provider,
    apiKey,
    baseUrl,
    model: model || (provider === 'anthropic' ? 'claude-3-5-haiku-latest' : provider === 'gemini' ? 'gemini-2.0-flash' : 'gpt-4o-mini'),
    messages: [{ role: 'user', content: 'Reply with the single word: ok' }],
    maxTokens: 16,
    temperature: 0,
    onDelta: (d) => {
      text += d;
    }
  });
  return { ok: true, message: `Replied: ${(res.text || text).slice(0, 80)}` };
}
