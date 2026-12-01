const GUARD_ID_SUFFIX = 'reasoning-prefix'
const NOTIFICATION_KEY = 'runtimeNotification'
export const REQUIRED_STUDIO_GIT_COMMIT = 'aec36a9667d397a10e17a3d6f5c54d299cda8564'

const CONFIG_DEFAULTS = Object.freeze({
  enabled: true,
  notificationsEnabled: true,
  modelWhitelist: '',
  requiredPrefixes: '',
  ignoreLeadingWhitespace: true,
  caseSensitive: true,
  retainedTokenLimit: 64,
  minimumRetainedTokens: 64,
  maxAttempts: 2,
  decisionTimeoutMs: 5_000,
  retryPrompt: '上一次回答的思维链开头不符合要求：{{reason}}\n\n请重新生成，并确保 reasoning 以以下任意前缀开头：\n{{prefixes}}',
  syntheticAssistantContent: '',
  internalErrorPolicy: 'skip',
})

const CONFIG_KEYS = Object.freeze(Object.keys(CONFIG_DEFAULTS))
const CONFIG_LOAD_TIMEOUT_MS = 5_000
const NUMERIC_LIMITS = Object.freeze({
  retainedTokenLimit: [1, 4_096],
  minimumRetainedTokens: [0, 4_096],
  maxAttempts: [1, 10],
  decisionTimeoutMs: [100, 60_000],
})

export async function activate(ctx) {
  if (!ctx.agentAttempts || typeof ctx.agentAttempts.registerGuard !== 'function') {
    throw new Error(`思维链前缀门禁需要 Loom Studio Git ${REQUIRED_STUDIO_GIT_COMMIT} 或更新版本；当前宿主缺少 agent.providerAttempts 扩展点，插件拒绝启用。`)
  }
  const warned = new Set()
  const guardId = `${ctx.extension.packageId}/${GUARD_ID_SUFFIX}`
  const notify = createNotifier(ctx)
  logExtension(ctx, 'info', '思维链前缀门禁已激活', 'cot-prefix-guard.activated', {
    guardId,
    packageId: ctx.extension.packageId,
    moduleId: ctx.extension.moduleId,
    version: ctx.extension.version,
  })
  const registration = ctx.agentAttempts.registerGuard({
    id: guardId,
    create: context => createGuardSession(ctx, context, warned, notify),
  })
  let disposed = false
  ctx.lifecycle.onDispose(async () => {
    if (disposed) return
    disposed = true
    logExtension(ctx, 'info', '思维链前缀门禁已停止', 'cot-prefix-guard.disposed', { guardId })
    await registration.dispose?.()
  })
}

async function createGuardSession(ctx, context, warned, notify) {
  let config
  try {
    config = await loadConfig(ctx, context.signal)
  } catch (error) {
    logInternalError(ctx, context, error, 'load-config')
    // Settings may be unavailable; do not block every Agent Session because of it.
    return acceptSession()
  }

  if (!config.enabled) {
    warnOnce(ctx, warned, 'disabled',
      '思维链前缀门禁已启用模块，但设置中的检查开关为关闭；当前 Attempt 跳过。',
      'cot-prefix-guard.skipped', { reason: 'disabled', modelId: context.modelId })
    return acceptSession()
  }
  if (!modelWhitelisted(config.modelWhitelist, context)) {
    warnOnce(ctx, warned, `not-whitelisted:${context.providerProfileId}/${context.modelId}`,
      '当前模型不在思维链前缀门禁白名单；当前 Attempt 跳过。',
      'cot-prefix-guard.skipped', {
        reason: 'not-whitelisted',
        providerProfileId: context.providerProfileId,
        modelId: context.modelId,
        whitelistPatterns: parseWhitelist(config.modelWhitelist),
      })
    return acceptSession()
  }

  const prefixes = parsePrefixes(config.requiredPrefixes)
  const remainingAttempts = Math.max(0, config.maxAttempts - context.attempt)
  if (!prefixes.length) {
    warnOnce(ctx, warned, 'missing-prefixes',
      '思维链前缀门禁已匹配模型，但没有配置合法思维链开头；当前检查将跳过。',
      'cot-prefix-guard.missing_prefixes', { modelId: context.modelId })
    notify(config, {
      level: 'warning',
      message: `思维链前缀门禁已命中模型 ${context.modelId}，但未配置合法前缀，检查已跳过。`,
    })
    return acceptSession()
  }

  logExtension(ctx, 'info', '思维链前缀门禁开始检查', 'cot-prefix-guard.checking', {
    providerProfileId: context.providerProfileId,
    modelId: context.modelId,
    providerStep: context.providerStep,
    attempt: context.attempt,
    maxAttempts: config.maxAttempts,
    delivery: context.delivery,
    prefixCount: prefixes.length,
    retainedTokenLimit: config.retainedTokenLimit,
    minimumRetainedTokens: config.minimumRetainedTokens,
    remainingAttempts,
  })

  const matcher = createPrefixMatcher(prefixes, config)
  let observed = ''
  let accepted = false
  let mismatch
  let deferredForMinimumTokens = false
  let observedTokenCount

  function decide(text) {
    return matcher(text)
  }

  async function mismatchDecision() {
    const code = 'cot.prefix_mismatch'
    const message = 'reasoning 开头不符合配置的合法前缀。'
    if (config.minimumRetainedTokens > 0) {
      try {
        const tokens = await withDeadline(
          countTokens(ctx, observed, context.signal),
          config.decisionTimeoutMs,
          context.signal,
        )
        observedTokenCount = tokens
        if (tokens < config.minimumRetainedTokens) {
          deferredForMinimumTokens = true
          return { action: 'continue' }
        }
      } catch (error) {
        warnOnce(ctx, warned, 'minimum-token-check-failed',
          '计算最小 retained token 数失败；立即拒绝当前 Attempt。',
          'cot-prefix-guard.minimum_token_check_failed', { error: errorMessage(error) })
      }
    }
    return rejection(observed, code, message, context.signal)
  }

  async function rejection(text, code, message, signal) {
    const retainedReasoning = await retainReasoning(ctx, text, config, signal, warned)
    const retrySystemPrompt = context.attempt < config.maxAttempts
      ? renderRetryPrompt(config.retryPrompt, { reason: message, attempt: context.attempt, remainingAttempts, prefixes })
      : undefined
    const willRetry = Boolean(retrySystemPrompt)
    logExtension(ctx, 'warn', '思维链前缀检查拒绝当前 Attempt', 'cot-prefix-guard.rejected', {
      code,
      reason: message,
      providerProfileId: context.providerProfileId,
      modelId: context.modelId,
      providerStep: context.providerStep,
      attempt: context.attempt,
      maxAttempts: config.maxAttempts,
      remainingAttempts,
      delivery: context.delivery,
      observedCharacters: Array.from(text).length,
      retainedCharacters: retainedReasoning ? Array.from(retainedReasoning).length : 0,
      minimumRetainedTokens: config.minimumRetainedTokens,
      ...(observedTokenCount === undefined ? {} : { observedEstimatedTokens: observedTokenCount }),
      deferredForMinimumTokens,
      willRetry,
    })
    notify(config, {
      level: willRetry ? 'warning' : 'error',
      message: willRetry
        ? `思维链前缀不合规（${context.modelId}，Attempt ${context.attempt}/${config.maxAttempts}），已中止当前 Attempt 并准备重试。`
        : `思维链前缀不合规（${context.modelId}，共 ${context.attempt} 次 Attempt），当前 Run 已终止。`,
    })
    return {
      action: 'reject',
      rejection: {
        code,
        message,
        ...(retainedReasoning ? {
          retainedReasoning,
          syntheticAssistantContent: config.syntheticAssistantContent,
        } : {}),
        ...(retrySystemPrompt ? { retrySystemPrompt } : {}),
      },
    }
  }

  function internalErrorDecision(error, stage) {
    logInternalError(ctx, context, error, stage)
    if (config.internalErrorPolicy === 'reject') {
      notify(config, {
        level: 'error',
        message: `思维链前缀门禁内部错误（${context.modelId}），当前 Attempt 已终止。`,
      })
      return {
        action: 'reject',
        rejection: {
          code: 'cot.internal_error',
          message: `思维链前缀检查内部错误：${errorMessage(error)}`,
        },
      }
    }
    return { action: 'accept' }
  }

  function acceptedDecision() {
    accepted = true
    logExtension(ctx, 'info', '思维链前缀检查通过', 'cot-prefix-guard.accepted', {
      providerProfileId: context.providerProfileId,
      modelId: context.modelId,
      providerStep: context.providerStep,
      attempt: context.attempt,
      delivery: context.delivery,
      observedCharacters: Array.from(observed).length,
    })
    return { action: 'accept' }
  }

  return {
    async observe(event) {
      if (accepted) return { action: 'accept' }
      try {
        if (!event || event.type !== 'reasoning-delta' || typeof event.delta !== 'string')
          throw new Error('Invalid reasoning-delta event')
        observed += event.delta
        if (mismatch) return await mismatchDecision()
        const decision = decide(observed)
        if (decision === 'continue') return { action: 'continue' }
        if (decision === 'accept') return acceptedDecision()
        mismatch = { code: 'cot.prefix_mismatch' }
        return await mismatchDecision()
      } catch (error) {
        return internalErrorDecision(error, 'observe')
      }
    },

    async complete({ reasoning }) {
      if (accepted) return { action: 'accept' }
      try {
        if (typeof reasoning === 'string' && reasoning.length) observed = reasoning
        if (mismatch) {
          return await rejection(
            observed,
            mismatch.code,
            'reasoning 开头不符合配置的合法前缀。',
            context.signal,
          )
        }
        if (!observed.trim()) {
          return await rejection(
            observed,
            'cot.reasoning_missing',
            '白名单模型没有返回透明的 reasoning 内容。',
            context.signal,
          )
        }
        const decision = decide(observed)
        if (decision === 'accept') return acceptedDecision()
        return await rejection(
          observed,
          decision === 'continue' ? 'cot.prefix_incomplete' : 'cot.prefix_mismatch',
          decision === 'continue'
            ? 'reasoning 在形成完整的合法前缀前结束。'
            : 'reasoning 开头不符合配置的合法前缀。',
          context.signal,
        )
      } catch (error) {
        return internalErrorDecision(error, 'complete')
      }
    },
  }
}

function acceptSession() {
  return {
    observe: () => ({ action: 'accept' }),
    complete: () => ({ action: 'accept' }),
  }
}

async function loadConfig(ctx, signal) {
  const entries = await withDeadline(Promise.all(CONFIG_KEYS.map(async key => {
    const entry = await ctx.storage.configs.get({ scope: { kind: 'global' }, key })
    return [key, entry?.value]
  })), CONFIG_LOAD_TIMEOUT_MS, signal)
  return sanitizeConfig(Object.fromEntries(entries))
}

function sanitizeConfig(raw) {
  const retainedTokenLimit = numericValue(raw.retainedTokenLimit, CONFIG_DEFAULTS.retainedTokenLimit, NUMERIC_LIMITS.retainedTokenLimit)
  const minimumRetainedTokens = Math.min(
    retainedTokenLimit,
    numericValue(raw.minimumRetainedTokens, CONFIG_DEFAULTS.minimumRetainedTokens, NUMERIC_LIMITS.minimumRetainedTokens),
  )
  return {
    enabled: booleanValue(raw.enabled, CONFIG_DEFAULTS.enabled),
    notificationsEnabled: booleanValue(raw.notificationsEnabled, CONFIG_DEFAULTS.notificationsEnabled),
    modelWhitelist: stringValue(raw.modelWhitelist, CONFIG_DEFAULTS.modelWhitelist),
    requiredPrefixes: stringValue(raw.requiredPrefixes, CONFIG_DEFAULTS.requiredPrefixes),
    ignoreLeadingWhitespace: booleanValue(raw.ignoreLeadingWhitespace, CONFIG_DEFAULTS.ignoreLeadingWhitespace),
    caseSensitive: booleanValue(raw.caseSensitive, CONFIG_DEFAULTS.caseSensitive),
    retainedTokenLimit,
    minimumRetainedTokens,
    maxAttempts: numericValue(raw.maxAttempts, CONFIG_DEFAULTS.maxAttempts, NUMERIC_LIMITS.maxAttempts),
    decisionTimeoutMs: numericValue(raw.decisionTimeoutMs, CONFIG_DEFAULTS.decisionTimeoutMs, NUMERIC_LIMITS.decisionTimeoutMs),
    retryPrompt: nonEmptyString(raw.retryPrompt) ?? CONFIG_DEFAULTS.retryPrompt,
    syntheticAssistantContent: stringValue(raw.syntheticAssistantContent, CONFIG_DEFAULTS.syntheticAssistantContent),
    internalErrorPolicy: raw.internalErrorPolicy === 'reject' ? 'reject' : 'skip',
  }
}

export function parsePrefixes(value) {
  return value.split(/\r?\n/u)
    .filter(line => line.trim().length > 0)
}

function parseWhitelist(value) {
  return value.split(/\r?\n/u)
    .map(line => line.trim())
    .filter(Boolean)
}

export function modelWhitelisted(value, context) {
  const patterns = parseWhitelist(value)
  if (!patterns.length) return false
  const candidates = [
    context.modelId,
    context.providerProfileId,
    `${context.providerProfileId}/${context.modelId}`,
  ].filter(candidate => typeof candidate === 'string' && candidate.length > 0)
  return patterns.some(pattern => {
    const expression = globExpression(pattern)
    return candidates.some(candidate => expression.test(candidate))
  })
}

function globExpression(pattern) {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/gu, '\\$&').replaceAll('*', '.*')
  return new RegExp(`^${escaped}$`, 'iu')
}

export function createPrefixMatcher(prefixes, options) {
  const normalizedPrefixes = prefixes
    .map(prefix => normalizeCandidate(prefix, options))
    .filter(Boolean)
  return text => {
    const normalized = normalizeCandidate(text, options)
    if (!normalized) return 'continue'
    let mayStillMatch = false
    for (const prefix of normalizedPrefixes) {
      if (normalized.startsWith(prefix)) return 'accept'
      if (prefix.startsWith(normalized)) mayStillMatch = true
    }
    return mayStillMatch ? 'continue' : 'reject'
  }
}

function normalizeCandidate(value, options) {
  let normalized = value
  if (options.ignoreLeadingWhitespace) normalized = normalized.replace(/^\s+/u, '')
  if (!options.caseSensitive) normalized = normalized.toLowerCase()
  return normalized
}

async function retainReasoning(ctx, text, config, signal, warned) {
  if (!text.trim()) return undefined
  try {
    return await withDeadline(
      truncateByTokens(ctx, text, config.retainedTokenLimit, signal),
      config.decisionTimeoutMs,
      signal,
    )
  } catch (error) {
    warnOnce(ctx, warned, 'retained-fallback',
      '计算 retained reasoning token 失败，使用字符回退并继续重试。',
      'cot-prefix-guard.retained_fallback', { error: errorMessage(error) })
    return Array.from(text).slice(0, Math.max(1, config.retainedTokenLimit * 4)).join('')
  }
}

async function countTokens(ctx, text, signal) {
  signal.throwIfAborted()
  const result = await ctx.tokens.countText({ text })
  if (!result || !Number.isSafeInteger(result.estimatedTokens) || result.estimatedTokens < 0)
    throw new Error('Token counter returned an invalid count')
  return result.estimatedTokens
}

async function truncateByTokens(ctx, text, limit, signal) {
  if (await countTokens(ctx, text, signal) <= limit) return text
  const points = Array.from(text)
  let low = 0
  let high = points.length
  while (low < high) {
    const middle = Math.ceil((low + high) / 2)
    const tokens = await countTokens(ctx, points.slice(0, middle).join(''), signal)
    if (tokens <= limit) low = middle
    else high = middle - 1
  }
  return points.slice(0, low).join('')
}

function renderRetryPrompt(template, values) {
  const indexed = /\{\{prefixes(?:\[(\d+)\]|\.(\d+))\}\}/gu
  return template
    .replace(indexed, (placeholder, bracketIndex, dotIndex) => {
      const index = Number(bracketIndex ?? dotIndex)
      return values.prefixes[index] ?? placeholder
    })
    .replaceAll('{{prefixesNumbered}}', values.prefixes.map((prefix, index) => `${index}: ${prefix}`).join('\n'))
    .replaceAll('{{reason}}', values.reason)
    .replaceAll('{{attempt}}', String(values.attempt))
    .replaceAll('{{remainingAttempts}}', String(values.remainingAttempts))
    .replaceAll('{{prefixes}}', values.prefixes.join('\n'))
    .trim()
}

function booleanValue(value, fallback) {
  return typeof value === 'boolean' ? value : fallback
}

function stringValue(value, fallback) {
  return typeof value === 'string' ? value : fallback
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() ? value : undefined
}

function numericValue(value, fallback, [minimum, maximum]) {
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value)) return fallback
  return Math.min(maximum, Math.max(minimum, value))
}

function logExtension(ctx, level, message, event, data = {}) {
  if (typeof ctx.logger?.log === 'function') {
    ctx.logger.log(level, message, { event, data })
    return
  }
  const write = ctx.logger?.[level] ?? ctx.logger?.info
  write?.(message, { event, ...data })
}

function warnOnce(ctx, warned, key, message, event, data) {
  if (warned.has(key)) return
  warned.add(key)
  logExtension(ctx, 'warn', message, event, data)
}

function logInternalError(ctx, context, error, stage) {
  logExtension(ctx, 'warn', '思维链前缀门禁内部错误', 'cot-prefix-guard.internal_error', {
    stage,
    providerProfileId: context.providerProfileId,
    modelId: context.modelId,
    providerStep: context.providerStep,
    attempt: context.attempt,
    error: errorMessage(error),
  })
}

function createNotifier(ctx) {
  let sequence = 0
  let queue = Promise.resolve()
  return (config, notification) => {
    if (!config?.notificationsEnabled) return
    queue = queue.then(async () => {
      const current = await ctx.storage.configs.get({ scope: { kind: 'global' }, key: NOTIFICATION_KEY })
      await ctx.storage.configs.upsert({
        scope: { kind: 'global' },
        key: NOTIFICATION_KEY,
        value: {
          id: `${Date.now().toString(36)}-${++sequence}`,
          createdAt: new Date().toISOString(),
          level: notification.level,
          message: notification.message,
        },
        ...(current ? { expectedVersion: current.version } : {}),
      })
    }).catch(error => {
      logExtension(ctx, 'warn', '思维链前缀门禁通知写入失败', 'cot-prefix-guard.notification_failed', {
        error: errorMessage(error),
      })
    })
  }
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

function abortError(reason) {
  const error = new Error(typeof reason === 'string' ? reason : 'Aborted')
  error.name = 'AbortError'
  return error
}

function withDeadline(work, timeoutMs, signal) {
  return new Promise((resolve, reject) => {
    let settled = false
    let timer
    const cleanup = () => {
      if (timer) clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
    const finish = (callback, value) => {
      if (settled) return
      settled = true
      cleanup()
      callback(value)
    }
    const onAbort = () => finish(reject, abortError(signal?.reason))
    if (signal?.aborted) {
      onAbort()
      return
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    timer = setTimeout(() => finish(reject, new Error(`思维链前缀检查超时（${timeoutMs} ms）`)), timeoutMs)
    timer.unref?.()
    Promise.resolve(work).then(
      value => finish(resolve, value),
      error => finish(reject, error),
    )
  })
}
