// Model catalog + cost estimation.
//
// IMPORTANT: prices below are a bundled, approximate table (USD per 1M tokens). They are
// editable from Settings (stored in the settings table, key "pricing") and every cost in the
// UI is labelled as an estimate. A model that is not in the table gets `null` cost, and the UI
// shows "—" rather than inventing a number.

export const PROVIDERS = [
  {
    id: 'free',
    label: 'مجاني - بدون مفتاح',
    labelEn: 'Free - no key',
    needsKey: false,
    baseUrl: 'https://text.pollinations.ai/openai',
    isFree: true
  },
  { id: 'openai', label: 'OpenAI', needsKey: true, baseUrl: 'https://api.openai.com/v1' },
  { id: 'gemini', label: 'Google Gemini', needsKey: true, baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai' },
  { id: 'anthropic', label: 'Anthropic Claude', needsKey: true, baseUrl: 'https://api.anthropic.com/v1' },
  { id: 'deepseek', label: 'DeepSeek', needsKey: true, baseUrl: 'https://api.deepseek.com/v1' },
  { id: 'openrouter', label: 'OpenRouter', needsKey: true, baseUrl: 'https://openrouter.ai/api/v1' },
  { id: 'groq', label: 'Groq', needsKey: true, baseUrl: 'https://api.groq.com/openai/v1' },
  { id: 'custom', label: 'Custom (OpenAI-compatible)', needsKey: true, baseUrl: '' },
  { id: 'stub', label: 'Test stub (no API call)', needsKey: false, baseUrl: '', isStub: true }
];

// Default catalog. `free: true` marks models the provider advertises as free / free tier.
export const DEFAULT_CATALOG = {
  free: [{ id: 'openai', label: 'Free model (no key)', in: 0, out: 0, free: true }],
  openai: [
    { id: 'gpt-4o-mini', label: 'GPT-4o mini', in: 0.15, out: 0.6 },
    { id: 'gpt-4o', label: 'GPT-4o', in: 2.5, out: 10 },
    { id: 'gpt-4.1-mini', label: 'GPT-4.1 mini', in: 0.4, out: 1.6 },
    { id: 'gpt-4.1', label: 'GPT-4.1', in: 2, out: 8 }
  ],
  gemini: [
    { id: 'gemini-2.0-flash', label: 'Gemini 2.0 Flash', in: 0.1, out: 0.4, free: true },
    { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash', in: 0.3, out: 2.5, free: true },
    { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro', in: 1.25, out: 10 }
  ],
  anthropic: [
    { id: 'claude-3-5-haiku-latest', label: 'Claude 3.5 Haiku', in: 0.8, out: 4 },
    { id: 'claude-sonnet-4-5', label: 'Claude Sonnet 4.5', in: 3, out: 15 },
    { id: 'claude-opus-4-1', label: 'Claude Opus 4.1', in: 15, out: 75 }
  ],
  deepseek: [
    { id: 'deepseek-chat', label: 'DeepSeek Chat (V3)', in: 0.27, out: 1.1 },
    { id: 'deepseek-reasoner', label: 'DeepSeek Reasoner (R1)', in: 0.55, out: 2.19 }
  ],
  openrouter: [
    { id: 'meta-llama/llama-3.3-70b-instruct:free', label: 'Llama 3.3 70B (free)', in: 0, out: 0, free: true },
    { id: 'deepseek/deepseek-chat-v3-0324:free', label: 'DeepSeek V3 (free)', in: 0, out: 0, free: true },
    { id: 'google/gemini-2.0-flash-exp:free', label: 'Gemini 2.0 Flash exp (free)', in: 0, out: 0, free: true },
    { id: 'qwen/qwen-2.5-72b-instruct', label: 'Qwen 2.5 72B', in: 0.35, out: 0.4 },
    { id: 'anthropic/claude-3.5-sonnet', label: 'Claude 3.5 Sonnet (via OpenRouter)', in: 3, out: 15 }
  ],
  groq: [
    { id: 'llama-3.3-70b-versatile', label: 'Llama 3.3 70B Versatile', in: 0.59, out: 0.79 },
    { id: 'llama-3.1-8b-instant', label: 'Llama 3.1 8B Instant', in: 0.05, out: 0.08 }
  ],
  custom: [],
  stub: [
    { id: 'stub-fast', label: 'Stub: normal replies', in: 0, out: 0 },
    { id: 'stub-flaky', label: 'Stub: fails once (429) then works', in: 0, out: 0 },
    { id: 'stub-error', label: 'Stub: always fails (401)', in: 0, out: 0 }
  ]
};

export function mergeCatalog(pricingOverride) {
  const catalog = JSON.parse(JSON.stringify(DEFAULT_CATALOG));
  if (pricingOverride && typeof pricingOverride === 'object') {
    for (const [provider, models] of Object.entries(pricingOverride)) {
      if (!Array.isArray(models)) continue;
      catalog[provider] = models.map((m) => ({
        id: String(m.id || ''),
        label: String(m.label || m.id || ''),
        in: Number(m.in) || 0,
        out: Number(m.out) || 0,
        free: Boolean(m.free)
      }));
    }
  }
  return catalog;
}

export function priceFor(catalog, provider, model) {
  const list = catalog[provider] || [];
  const own = list.find((m) => m.id === model);
  if (own) return own;
  // A known model id behind a custom OpenAI-compatible endpoint is still priceable.
  for (const models of Object.values(catalog)) {
    const hit = models.find((m) => m.id === model);
    if (hit) return hit;
  }
  return null;
}

// Returns USD estimate or null when the model has no known price.
export function estimateCost(catalog, provider, model, usage) {
  if (!usage) return null;
  const p = priceFor(catalog, provider, model);
  if (!p) return null;
  const tin = Number(usage.input_tokens) || 0;
  const tout = Number(usage.output_tokens) || 0;
  if (p.in === 0 && p.out === 0) return 0;
  return (tin / 1e6) * p.in + (tout / 1e6) * p.out;
}
