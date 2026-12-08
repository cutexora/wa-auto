import { readFileSync } from 'node:fs';

const AI_TIMEOUT_MS = 6000;
const AI_TOTAL_TIMEOUT_MS = 12000;
const AI_OPENING = 'Arre baby, aa gaye tum? Main na tumhara hi wait kar rahi thi 💕';

function loadPersona() {
  try {
    const text = readFileSync(new URL('./persona.md', import.meta.url), 'utf8');
    const start = text.indexOf('<!-- AI_PROMPT_START -->');
    const end = text.indexOf('<!-- AI_PROMPT_END -->');
    if (start !== -1 && end > start) {
      return text.slice(start + '<!-- AI_PROMPT_START -->'.length, end).trim();
    }
    return text.trim();
  } catch {
    return 'You are Anaya, a warm Hinglish girlfriend character. Reply in short Roman Hinglish, one sentence, maximum 20 words. If asked if you are AI, say it is roleplay. Never ask for sensitive information.';
  }
}

const AI_PROMPT = loadPersona();

const AI_PROVIDERS = [
  {
    name: 'ovh',
    url: 'https://oai.endpoints.kepler.ai.cloud.ovh.net/v1/chat/completions',
    model: 'gpt-oss-20b'
  },
  {
    name: 'free-ai',
    url: 'https://api.free.ai/v1/chat/completions',
    model: 'qwen3-8b'
  },
  {
    name: 'kilo',
    url: 'https://api.kilo.ai/api/gateway/chat/completions',
    model: 'nvidia/nemotron-3.5-lightning:free'
  },
  {
    name: 'llm7',
    url: 'https://api.llm7.io/v1/chat/completions',
    model: 'gpt-oss:20b'
  },
  {
    name: 'pollinations',
    url: 'https://text.pollinations.ai/openai',
    model: 'openai-fast'
  }
];

const providerState = new Map();
let lastGood = '';

function providerOrder() {
  const preferred = AI_PROVIDERS.find(provider => provider.name === lastGood);
  const ordered = preferred
    ? [preferred, ...AI_PROVIDERS.filter(provider => provider.name !== lastGood)]
    : AI_PROVIDERS;
  const now = Date.now();
  const ready = ordered.filter(provider => (providerState.get(provider.name)?.until || 0) <= now);
  return ready.length ? ready : ordered;
}

function buildPrompt(greeting) {
  if (greeting) {
    return AI_PROMPT + '\nThis is the first message of this chat. You may use the first-message greeting once, then reply to the user.';
  }
  return AI_PROMPT + '\nThis is not the first message of this chat. Do not use or repeat the first-message greeting. Reply directly and contextually to the latest user message.';
}

function cleanReply(value, greeting) {
  let text = String(value || '').replace(/```/g, '').replace(/\r/g, '').trim();
  if (!greeting) {
    text = text.split(AI_OPENING).join('').trim();
  }
  const line = text.split('\n').find(Boolean) || '';
  const normalized = line.replace(/^assistant:\s*/i, '').replace(/\s+/g, ' ').trim();
  if (greeting) return normalized.slice(0, 300);
  const first = normalized.split(/(?<=[.!?])\s+/)[0] || normalized;
  return first.slice(0, 300);
}

function markFailure(provider, error) {
  const message = error?.message || String(error);
  const cooldown = /http_(402|429)/.test(message) ? 60000 : 15000;
  providerState.set(provider.name, { until: Date.now() + cooldown, message });
}

function markSuccess(provider) {
  lastGood = provider.name;
  providerState.delete(provider.name);
}

function timeoutSignal(ms) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  return { signal: controller.signal, clear: () => clearTimeout(timer) };
}

async function requestProvider(provider, messages, timeoutMs) {
  const t = timeoutSignal(timeoutMs);
  try {
    const response = await fetch(provider.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Referer': 'https://whatsapp.local'
      },
      body: JSON.stringify({
        model: provider.model,
        messages,
        temperature: 0.6,
        max_tokens: 180
      }),
      signal: t.signal
    });
    if (!response.ok) throw new Error(provider.name + '_http_' + response.status);
    const data = await response.json();
    const reply = String(data?.choices?.[0]?.message?.content || '').replace(/```/g, '').replace(/\r/g, '').trim();
    if (!reply) throw new Error(provider.name + '_empty_reply');
    return reply;
  } finally {
    t.clear();
  }
}

export async function aiReply(text, options = {}) {
  const greeting = Boolean(options.greeting);
  const history = Array.isArray(options.history) ? options.history.slice(-8) : [];
  const messages = [
    { role: 'system', content: buildPrompt(greeting) },
    ...history.map(item => ({
      role: item.role === 'assistant' ? 'assistant' : 'user',
      content: String(item.content || '').slice(0, 1000)
    })),
    { role: 'user', content: String(text || '').slice(0, 1000) }
  ];
  const errors = [];
  const deadline = Date.now() + AI_TOTAL_TIMEOUT_MS;
  for (const provider of providerOrder()) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      errors.push('total_timeout');
      break;
    }
    try {
      const reply = await requestProvider(provider, messages, Math.min(AI_TIMEOUT_MS, remaining));
      const cleaned = cleanReply(reply, greeting);
      if (!cleaned) throw new Error(provider.name + '_empty_after_clean');
      markSuccess(provider);
      return cleaned;
    } catch (e) {
      markFailure(provider, e);
      errors.push(e?.message || String(e));
    }
  }
  throw new Error(errors.join(' | ') || 'ai_failed');
}
