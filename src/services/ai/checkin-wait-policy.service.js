'use strict';

const { AsyncLocalStorage } = require('node:async_hooks');
const { setTimeout: delay } = require('node:timers/promises');
const logger = require('../../lib/logger');

const context = new AsyncLocalStorage();
const CHECKIN_AI_ATTEMPT_MS = 180_000;

function checkinAiWaitEnabled() {
  return Boolean(context.getStore());
}

function reportCheckinQuestionStage(stage) {
  context.getStore()?.reportQuestionStage?.(stage);
}

function checkinAiWaitSignal() {
  return context.getStore()?.signal;
}

function isAiTimeout(error) {
  return ['AbortError', 'TimeoutError', 'RequestTimeoutError'].includes(error?.name) ||
    ['ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT'].includes(error?.code) ||
    ['ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT'].includes(error?.cause?.code) ||
    [408, 504, 522, 524].includes(error?.status);
}

// A slow provider is not an unclear patient answer. Keep the same AI task
// pending, while the HTTP caller polls the existing triage operation.
async function waitForCheckinAi(options, invoke) {
  const state = context.getStore();
  if (!state) return invoke(options);
  const signal = options.signal ? AbortSignal.any([state.signal, options.signal]) : state.signal;
  const timeoutMs = Math.max(CHECKIN_AI_ATTEMPT_MS, options.timeoutMs || 0);
  let attempt = 0;
  for (;;) {
    signal.throwIfAborted();
    await state.assertActive();
    try {
      const result = await invoke({ ...options, timeoutMs, maxRetries: 0, signal });
      signal.throwIfAborted();
      return result;
    } catch (error) {
      signal.throwIfAborted();
      if (!isAiTimeout(error)) throw error;
      logger.warn('checkin.ai_wait_retry', { attempt: ++attempt, model: options.model || 'default', timeoutMs });
      await delay(Math.min(5000, attempt * 1000), undefined, { signal });
    }
  }
}

async function withCheckinAiWait(work, assertActive, reportQuestionStage) {
  const controller = new AbortController();
  let checking = false;
  const check = async () => {
    controller.signal.throwIfAborted();
    try {
      await assertActive();
    } catch (error) {
      controller.abort(error);
      throw error;
    }
  };
  // Stop retries and an in-flight provider request when this phase is cancelled
  // or replaced, including when the app is no longer polling it.
  const timer = setInterval(async () => {
    if (checking || controller.signal.aborted) return;
    checking = true;
    try { await check(); } catch { /* propagated through the scoped signal */ }
    finally { checking = false; }
  }, 10000);
  timer.unref?.();
  try {
    return await context.run({ signal: controller.signal, assertActive: check, reportQuestionStage }, async () => {
      await check();
      const result = await work();
      await check();
      return result;
    });
  } finally {
    clearInterval(timer);
  }
}

module.exports = { CHECKIN_AI_ATTEMPT_MS, checkinAiWaitEnabled, checkinAiWaitSignal, isAiTimeout, reportCheckinQuestionStage, waitForCheckinAi, withCheckinAiWait };
