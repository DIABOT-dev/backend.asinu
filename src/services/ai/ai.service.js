'use strict';
const { assertAiConsent } = require('./ai-consent.service');

/**
 * Unified AI Service
 *
 * Centralized adapter for text-based AI tasks (Triage, Analysis, Memory extraction, R&D).
 * Routes calls to MedGemma or OpenAI based on environmental configuration.
 * Normalizes input/output structure to prevent tight coupling to specific vendor SDKs.
 */

const medgemmaProvider = require('./providers/medgemma');
const { getClinicalConfig } = require('./providers/clinical-config');
const { waitForCheckinAi } = require('./checkin-wait-policy.service');

// If MedGemma is configured but the provider flag was omitted, prefer the
// configured clinical endpoint. An implicit OpenAI fallback made production
// provider selection impossible to verify and could send clinical context to
// the wrong vendor.
const CLINICAL_PROVIDER = (
  process.env.AI_PROVIDER_CLINICAL ||
  (process.env.NINEROUTER_ENDPOINT
    ? '9router'
    : process.env.MEDGEMMA_ENDPOINT
      ? 'medgemma'
      : 'openai')
).toLowerCase();

/**
 * Call the configured text-based LLM.
 *
 * @param {Object} params
 *   - system: string (optional system prompt)
 *   - prompt: string (optional user prompt, used if messages is not defined)
 *   - messages: Array<{role: string, content: string}> (optional, full conversation messages)
 *   - temperature: number (optional)
 *   - maxTokens: number (optional)
 *   - jsonMode: boolean (optional, OpenAI only)
 * @returns {Promise<{ content: string, usage: Object, provider: string, model: string }>}
 */
async function callTextAi(params) {
  return waitForCheckinAi(params, callTextAiOnce);
}

async function callTextAiOnce({
  system,
  prompt,
  messages,
  preserveMessageRoles = false,
  model: requestedModel,
  temperature,
  maxTokens,
  jsonMode = false,
  provider,
  strictProvider = false,
  timeoutMs,
  maxRetries,
  signal,
}) {
  await assertAiConsent();
  const selectedProvider = String(provider || CLINICAL_PROVIDER).toLowerCase();
  // ─── 1. MedGemma Route ───────────────────────────────────────────────────
  if (
    ['medgemma', '9router'].includes(selectedProvider) &&
    medgemmaProvider.isConfigured(selectedProvider)
  ) {
    let finalPrompt = prompt || '';
    let finalSystem = system || '';

    // If messages array is provided, flatten it to a single prompt (MedGemma format)
    if (messages && messages.length > 0 && !preserveMessageRoles) {
      const systemMsg = messages.find((m) => m.role === 'system');
      if (systemMsg) {
        finalSystem = systemMsg.content;
      }

      const nonSystemMsgs = messages.filter((m) => m.role !== 'system');
      finalPrompt = nonSystemMsgs
        .map((m) => {
          const roleName = m.role === 'user' ? 'User' : 'Assistant';
          return `${roleName}: ${m.content}`;
        })
        .join('\n');
    }

    const res = await medgemmaProvider.callMedGemmaWithRetry(
      {
        system: finalSystem,
        provider: selectedProvider,
        prompt: finalPrompt,
        ...(preserveMessageRoles && messages ? { messages } : {}),
        ...(requestedModel ? { model: requestedModel } : {}),
        temperature: temperature !== undefined ? temperature : 0.3,
        maxTokens: maxTokens || 800,
        jsonMode,
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        ...(signal ? { signal } : {}),
      },
      maxRetries !== undefined ? { maxRetries } : undefined
    );

    return {
      content: res.reply,
      usage: res.meta?.tokens_used || { prompt: 0, completion: 0, total: 0 },
      provider: res.provider || selectedProvider,
      model: res.meta?.model || 'medgemma',
      finishReason: res.meta?.finish_reason || null,
      credits_remaining: res.meta?.credits_remaining || null,
    };
  }

  const routerSelected = getClinicalConfig({ provider: selectedProvider }).provider === '9router';
  if (
    selectedProvider === '9router' ||
    (selectedProvider === 'medgemma' && (strictProvider || routerSelected))
  ) {
    throw new Error(
      routerSelected
        ? '9Router endpoint, API key and model must be configured'
        : 'MEDGEMMA_ENDPOINT is not set'
    );
  }

  // ─── 2. OpenAI Route (Default / Fallback) ───────────────────────────────
  let openaiMessages = messages;
  if (preserveMessageRoles && messages && system)
    openaiMessages = [{ role: 'system', content: system }, ...messages];
  if (!openaiMessages) {
    openaiMessages = [
      ...(system ? [{ role: 'system', content: system }] : []),
      { role: 'user', content: String(prompt || '') },
    ];
  }

  const OpenAI = require('openai');
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) {
    throw new Error('OPENAI_API_KEY is not set in environment variables');
  }

  const model = requestedModel || process.env.OPENAI_MODEL || 'gpt-4o-mini';
  const client = new OpenAI({
    apiKey,
    ...(timeoutMs !== undefined ? { timeout: timeoutMs } : {}),
    ...(maxRetries !== undefined ? { maxRetries } : {}),
  });

  const response = await client.chat.completions.create(
    {
      model,
      messages: openaiMessages,
      temperature: temperature !== undefined ? temperature : 0.7,
      max_tokens: maxTokens || 500,
      ...(jsonMode && { response_format: { type: 'json_object' } }),
    },
    signal ? { signal } : undefined
  );

  const content = response.choices?.[0]?.message?.content || '';
  const usage = response.usage || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };

  return {
    content: content.trim(),
    usage: {
      prompt: usage.prompt_tokens,
      completion: usage.completion_tokens,
      total: usage.total_tokens,
    },
    provider: 'openai',
    model,
    finishReason: response.choices?.[0]?.finish_reason || null,
  };
}

module.exports = {
  callTextAi,
};
