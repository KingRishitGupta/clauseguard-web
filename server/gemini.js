// Calls the AI from the server side. Keys come ONLY from Cloudflare secrets -
// never from code, never from the browser.
//
// Order of tries (so a busy AI rarely shows an error):
//   1. Google Gemini, main model        (GEMINI_MODEL, free tier)
//   2. Google Gemini, backup model(s)   (GEMINI_FALLBACK_MODELS, comma-separated, free tier)
//   3. Claude, ONLY if the ANTHROPIC_API_KEY secret is set (paid; remove the secret to switch it off)
import Anthropic from '@anthropic-ai/sdk';
import { ApiError } from './util.js';

const MODEL_DEFAULT = 'gemini-3.5-flash-lite';
const FALLBACK_DEFAULT = 'gemini-3.5-flash,gemini-2.5-flash';
const CLAUDE_MODEL_DEFAULT = 'claude-opus-5-5';
const TIMEOUT_MS = 45000;
const BUSY_MESSAGE = 'The free AI is busy right now. Please try again in a minute 🙏';

class TryNext extends Error {}

export function aiConfigured(env) {
  return Boolean(String(env.GEMINI_API_KEY || '').trim() || String(env.ANTHROPIC_API_KEY || '').trim());
}

export function claudeConfigured(env) {
  return Boolean(String(env.ANTHROPIC_API_KEY || '').trim());
}

function geminiModels(env) {
  const main = String(env.GEMINI_MODEL || MODEL_DEFAULT).trim();
  const backups = String(env.GEMINI_FALLBACK_MODELS ?? FALLBACK_DEFAULT)
    .split(',')
    .map((m) => m.trim())
    .filter(Boolean);
  return [...new Set([main, ...backups])];
}

async function callGeminiOnce(model, prompt, systemPrompt, env, maxOutputTokens) {
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  let response;
  try {
    response = await fetch(endpoint, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        // Sent as a header (not in the URL) so it never appears in logs.
        'x-goog-api-key': String(env.GEMINI_API_KEY).trim(),
      },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig: { responseMimeType: 'application/json', temperature: 0.2, maxOutputTokens },
      }),
    });
  } catch {
    throw new TryNext('Gemini did not answer in time.');
  } finally {
    clearTimeout(timer);
  }

  // Busy, rate-limited, model not available, or a server hiccup: try the next one.
  if ([404, 429, 500, 502, 503, 504].includes(response.status)) {
    throw new TryNext(`Gemini ${model} returned HTTP ${response.status}.`);
  }
  if (!response.ok) {
    // Do not pass Google's raw error text to visitors.
    throw new ApiError(502, `The AI service returned an error (HTTP ${response.status}).`);
  }
  const data = await response.json().catch(() => null);
  const text = data?.candidates?.[0]?.content?.parts?.map((part) => part.text || '').join('') || '';
  if (!text.trim()) throw new TryNext('Gemini returned an empty answer.');
  try {
    return parseJsonLoose(text);
  } catch {
    throw new TryNext('Gemini answer could not be read.');
  }
}

async function callClaude(prompt, systemPrompt, env) {
  const client = new Anthropic({ apiKey: String(env.ANTHROPIC_API_KEY).trim(), timeout: 60000, maxRetries: 1 });
  const request = {
    model: String(env.CLAUDE_MODEL || CLAUDE_MODEL_DEFAULT).trim(),
    max_tokens: 16000,
    output_config: { effort: 'low' },
    system: `${systemPrompt}\nReply with ONE valid JSON object and nothing else.`,
    messages: [{ role: 'user', content: prompt }],
  };
  let response;
  try {
    // Server-side fallback: if the model declines for safety reasons, the API retries on a fallback model.
    response = await client.beta.messages.create({ ...request, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' });
  } catch (error) {
    if (error instanceof Anthropic.BadRequestError && /anthropic-beta|fallbacks/i.test(error.message || '')) {
      response = await client.messages.create(request);
    } else {
      throw error;
    }
  }
  if (response.stop_reason === 'refusal') throw new ApiError(502, 'The AI could not answer this one. Please try another site.');
  const text = response.content
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('');
  return parseJsonLoose(text);
}

export async function callGeminiJson(prompt, systemPrompt, env, { maxOutputTokens = 4096 } = {}) {
  if (!aiConfigured(env)) {
    throw new ApiError(503, 'The AI is not set up yet (missing GEMINI_API_KEY secret).');
  }

  if (String(env.GEMINI_API_KEY || '').trim()) {
    for (const model of geminiModels(env)) {
      try {
        return await callGeminiOnce(model, prompt, systemPrompt, env, maxOutputTokens);
      } catch (error) {
        if (!(error instanceof TryNext)) throw error;
      }
    }
  }

  if (claudeConfigured(env)) {
    try {
      return await callClaude(prompt, systemPrompt, env);
    } catch (error) {
      if (error instanceof ApiError) throw error;
      if (error instanceof Anthropic.APIError) {
        // Never show provider error text to visitors.
        if (error.status === 401 || error.status === 403) throw new ApiError(502, 'The backup AI key is not working. Please tell the team.');
        throw new ApiError(503, BUSY_MESSAGE);
      }
      throw new ApiError(503, BUSY_MESSAGE);
    }
  }

  throw new ApiError(503, BUSY_MESSAGE);
}

export function parseJsonLoose(text) {
  let value = String(text || '').trim();
  if (value.startsWith('```')) {
    value = value.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  }
  try {
    return JSON.parse(value || '{}');
  } catch {
    const start = value.indexOf('{');
    const end = value.lastIndexOf('}');
    if (start !== -1 && end > start) {
      try {
        return JSON.parse(value.slice(start, end + 1));
      } catch {
        /* fall through */
      }
    }
    throw new ApiError(502, 'The AI reply could not be read. Please try again.');
  }
}
