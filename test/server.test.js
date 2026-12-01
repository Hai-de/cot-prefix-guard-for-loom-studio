import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import {
  activate,
  createPrefixMatcher,
  modelWhitelisted,
  parsePrefixes,
  REQUIRED_STUDIO_GIT_COMMIT,
} from '../server.js'

const DEFAULTS = {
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
  retryPrompt: 'retry {{attempt}} due {{reason}} prefixes={{prefixes}}',
  syntheticAssistantContent: '',
  internalErrorPolicy: 'skip',
}

async function createHarness(overrides = {}) {
  const values = new Map(Object.entries({ ...DEFAULTS, ...overrides }))
  const notifications = []
  const logs = []
  let guard
  let storageError
  const controller = new AbortController()
  const configEntry = (key) => values.has(key) ? {
    id: `config-${key}`,
    packageId: 'cot-prefix-guard',
    scope: { kind: 'global' },
    key,
    value: values.get(key),
    version: 1,
    createdAt: 'now',
    updatedAt: 'now',
  } : null
  const ctx = {
    extension: {
      packageId: 'cot-prefix-guard', moduleId: 'server', instanceId: 'test-instance',
      runtime: 'server', version: '0.1.1', displayName: 'Test', directory: '/tmp/test',
    },
    storage: {
      configs: {
        get: async ({ scope, key }) => {
          if (storageError) throw storageError
          assert.deepEqual(scope, { kind: 'global' })
          return configEntry(key)
        },
        upsert: async ({ scope, key, value, expectedVersion }) => {
          assert.deepEqual(scope, { kind: 'global' })
          const current = configEntry(key)
          assert.equal(expectedVersion, current?.version)
          values.set(key, value)
          if (key === 'runtimeNotification') notifications.push(value)
          return configEntry(key)
        },
      },
    },
    tokens: {
      countText: async ({ text }) => ({
        baseTokens: text.length,
        estimatedTokens: text.length,
        basis: { encoding: 'o200k_base', implementation: 'gpt-tokenizer', implementationVersion: '4.0.0', algorithm: 'literal-text-v1', multiplier: 1 },
      }),
    },
    logger: {
      log(level, message, fields) { logs.push({ level, message, ...fields }) },
      info() {},
      warn() {},
      error() {},
    },
    diagnostics: { report() {} },
    lifecycle: { signal: controller.signal, onDispose() {} },
    agentAttempts: {
      registerGuard(value) {
        guard = value
        return { dispose: async () => {} }
      },
    },
  }
  await activate(ctx)
  return {
    controller,
    guard,
    logs,
    notifications,
    setStorageError(error) { storageError = error },
    context(overrides = {}) {
      return {
        attemptId: 'attempt-1', runId: 'run-1', agentSessionId: 'session-1',
        providerProfileId: 'profile-1', modelId: 'deepseek-chat', providerStep: 1,
        attempt: 1, delivery: 'stream', signal: controller.signal, ...overrides,
      }
    },
  }
}

test('refuses activation when the host lacks the Provider Attempt Guard extension point', async () => {
  await assert.rejects(activate({}), new RegExp(REQUIRED_STUDIO_GIT_COMMIT, 'u'))
  await assert.rejects(activate({ agentAttempts: {} }), /agent\.providerAttempts/u)
})

test('manifest declares the global Provider Attempt Guard capability and settings', async () => {
  const manifest = JSON.parse(await readFile(new URL('../manifest.json', import.meta.url), 'utf8'))
  assert.equal(manifest.id, 'cot-prefix-guard')
  assert.equal(manifest.version, '0.1.1')
  assert.equal(manifest.modules[0].runtime, 'server')
  assert.equal(manifest.modules[0].capabilities['agent.providerAttempts'], true)
  assert.ok(manifest.contributes.settings.some(setting => setting.id === 'modelWhitelist'))
  assert.ok(manifest.contributes.settings.some(setting => setting.id === 'requiredPrefixes'))
  assert.ok(manifest.contributes.settings.some(setting => setting.id === 'retryPrompt'))
  assert.ok(manifest.contributes.settings.some(setting => setting.id === 'maxAttempts'))
  assert.ok(manifest.contributes.settings.some(setting => setting.id === 'syntheticAssistantContent'))
  assert.ok(manifest.contributes.settings.some(setting => setting.id === 'notificationsEnabled'))
  assert.ok(manifest.contributes.settings.some(setting => setting.id === 'minimumRetainedTokens' && setting.default === 64))
  assert.equal(manifest.modules.find(module => module.id === 'client').capabilities['ui.notify'], true)
  assert.ok(manifest.contributes.settings.every(setting => (setting.scope ?? 'global') === 'global'))
  assert.ok(manifest.contributes.settings.every(setting => setting.saveMode === 'manual'))
})

test('matches model whitelist patterns against profile, model and combined identity', () => {
  assert.equal(modelWhitelisted('deepseek-*', { providerProfileId: 'p', modelId: 'deepseek-chat' }), true)
  assert.equal(modelWhitelisted('profile-1/*', { providerProfileId: 'profile-1', modelId: 'm' }), true)
  assert.equal(modelWhitelisted('profile-1', { providerProfileId: 'profile-1', modelId: 'm' }), true)
  assert.equal(modelWhitelisted('other-*', { providerProfileId: 'profile-1', modelId: 'm' }), false)
  assert.equal(modelWhitelisted('', { providerProfileId: 'profile-1', modelId: 'm' }), false)
})

test('matches literal prefixes incrementally and supports case/whitespace options', () => {
  const matcher = createPrefixMatcher(['i WILL'], {
    ignoreLeadingWhitespace: true,
    caseSensitive: false,
  })
  assert.equal(matcher('  I '), 'continue')
  assert.equal(matcher('  I will now'), 'accept')
  assert.equal(matcher('  I can'), 'reject')
  assert.deepEqual(parsePrefixes('I will\n\n我正在专注任务\n'), ['I will', '我正在专注任务'])
})

test('rejects an invalid streaming prefix, retains a token-limited slice and renders retry prompt', async () => {
  const harness = await createHarness({
    modelWhitelist: '*',
    requiredPrefixes: 'I will',
    retainedTokenLimit: 3,
    maxAttempts: 2,
  })
  assert.ok(harness.guard)
  const session = await harness.guard.create(harness.context({ attempt: 1 }))
  assert.deepEqual(await session.observe({ type: 'reasoning-delta', reasoningId: 'r', delta: 'I ' }), { action: 'continue' })
  const reject = await session.observe({ type: 'reasoning-delta', reasoningId: 'r', delta: 'can' })
  assert.equal(reject.action, 'reject')
  assert.equal(reject.rejection.code, 'cot.prefix_mismatch')
  assert.equal(reject.rejection.retainedReasoning, 'I c')
  assert.match(reject.rejection.retrySystemPrompt, /retry 1/u)
  assert.match(reject.rejection.retrySystemPrompt, /I will/u)
})

test('defers a streaming mismatch until the minimum retained token count is collected', async () => {
  const harness = await createHarness({
    modelWhitelist: '*',
    requiredPrefixes: 'I will',
    retainedTokenLimit: 10,
    minimumRetainedTokens: 5,
    maxAttempts: 2,
  })
  const session = await harness.guard.create(harness.context({ delivery: 'stream' }))
  assert.deepEqual(await session.observe({ type: 'reasoning-delta', reasoningId: 'r', delta: 'No' }), { action: 'continue' })
  assert.deepEqual(await session.observe({ type: 'reasoning-delta', reasoningId: 'r', delta: 'pe' }), { action: 'continue' })
  const reject = await session.observe({ type: 'reasoning-delta', reasoningId: 'r', delta: '!' })
  assert.equal(reject.action, 'reject')
  assert.equal(reject.rejection.retainedReasoning, 'Nope!')
  assert.equal(reject.rejection.code, 'cot.prefix_mismatch')
  const rejectionLog = harness.logs.find(item => item.event === 'cot-prefix-guard.rejected')
  assert.equal(rejectionLog?.data?.deferredForMinimumTokens, true)
  assert.equal(rejectionLog?.data?.minimumRetainedTokens, 5)
  assert.equal(rejectionLog?.data?.observedEstimatedTokens, 5)
})

test('rejects with the evidence collected so far when the stream ends before the minimum token count', async () => {
  const harness = await createHarness({
    modelWhitelist: '*',
    requiredPrefixes: 'I will',
    retainedTokenLimit: 10,
    minimumRetainedTokens: 5,
  })
  const session = await harness.guard.create(harness.context({ delivery: 'stream' }))
  assert.deepEqual(await session.observe({ type: 'reasoning-delta', reasoningId: 'r', delta: 'No' }), { action: 'continue' })
  const reject = await session.complete({ reasoning: '' })
  assert.equal(reject.action, 'reject')
  assert.equal(reject.rejection.retainedReasoning, 'No')
  assert.equal(reject.rejection.code, 'cot.prefix_mismatch')
})

test('renders the remaining Attempt macro for the next retry', async () => {
  const harness = await createHarness({
    modelWhitelist: '*',
    requiredPrefixes: 'I will',
    minimumRetainedTokens: 0,
    maxAttempts: 5,
    retryPrompt: 'current={{attempt}} remaining={{remainingAttempts}}',
  })
  const session = await harness.guard.create(harness.context({ attempt: 2, delivery: 'stream' }))
  const reject = await session.observe({ type: 'reasoning-delta', reasoningId: 'r', delta: 'Nope' })
  assert.equal(reject.action, 'reject')
  assert.match(reject.rejection.retrySystemPrompt, /current=2/u)
  assert.match(reject.rejection.retrySystemPrompt, /remaining=3/u)
  const rejectionLog = harness.logs.find(item => item.event === 'cot-prefix-guard.rejected')
  assert.equal(rejectionLog?.data?.remainingAttempts, 3)
})

test('returns the configured synthetic assistant content together with retained reasoning', async () => {
  const harness = await createHarness({
    modelWhitelist: '*',
    requiredPrefixes: 'I will',
    retainedTokenLimit: 3,
    syntheticAssistantContent: ' ',
  })
  const session = await harness.guard.create(harness.context({ delivery: 'complete' }))
  const reject = await session.complete({ reasoning: 'I can' })
  assert.equal(reject.action, 'reject')
  assert.equal(reject.rejection.retainedReasoning, 'I c')
  assert.equal(reject.rejection.syntheticAssistantContent, ' ')
})

test('renders zero-based indexed and numbered prefix placeholders', async () => {
  const harness = await createHarness({
    modelWhitelist: '*',
    requiredPrefixes: 'First\nSecond',
    retryPrompt: 'zero={{prefixes[0]}} one={{prefixes.1}} numbered={{prefixesNumbered}}',
    maxAttempts: 2,
  })
  const session = await harness.guard.create(harness.context({ delivery: 'complete' }))
  const reject = await session.complete({ reasoning: 'Nope' })
  assert.equal(reject.action, 'reject')
  assert.match(reject.rejection.retrySystemPrompt, /zero=First/u)
  assert.match(reject.rejection.retrySystemPrompt, /one=Second/u)
  assert.match(reject.rejection.retrySystemPrompt, /0: First/u)
  assert.match(reject.rejection.retrySystemPrompt, /1: Second/u)
})

test('does not ask for another retry when the total Attempt limit is reached', async () => {
  const harness = await createHarness({
    modelWhitelist: '*',
    requiredPrefixes: 'I will',
    retainedTokenLimit: 3,
    maxAttempts: 2,
  })
  const session = await harness.guard.create(harness.context({ attempt: 2, delivery: 'complete' }))
  const reject = await session.complete({ reasoning: 'I can' })
  assert.equal(reject.action, 'reject')
  assert.equal(reject.rejection.code, 'cot.prefix_mismatch')
  assert.equal('retrySystemPrompt' in reject.rejection, false)
  assert.equal(reject.rejection.retainedReasoning, 'I c')
})

test('complete mode accepts valid prefixes and rejects missing transparent reasoning on whitelisted models', async () => {
  const harness = await createHarness({
    modelWhitelist: '*',
    requiredPrefixes: 'I will\n我正在专注任务',
  })
  const valid = await harness.guard.create(harness.context({ delivery: 'complete' }))
  assert.deepEqual(await valid.complete({ reasoning: 'I will check the weather.' }), { action: 'accept' })

  const missing = await harness.guard.create(harness.context({ delivery: 'complete' }))
  const reject = await missing.complete({ reasoning: '' })
  assert.equal(reject.action, 'reject')
  assert.equal(reject.rejection.code, 'cot.reasoning_missing')
})

test('skips checking when disabled, model is not whitelisted or no prefixes are configured', async () => {
  const disabled = await createHarness({ enabled: false, modelWhitelist: '*', requiredPrefixes: 'I will' })
  assert.deepEqual(await (await disabled.guard.create(disabled.context())).complete({ reasoning: 'I can' }), { action: 'accept' })

  const notWhitelisted = await createHarness({ modelWhitelist: 'other-*', requiredPrefixes: 'I will' })
  assert.deepEqual(await (await notWhitelisted.guard.create(notWhitelisted.context())).complete({ reasoning: 'I can' }), { action: 'accept' })

  const noPrefixes = await createHarness({ modelWhitelist: '*' })
  assert.deepEqual(await (await noPrefixes.guard.create(noPrefixes.context())).complete({ reasoning: 'I can' }), { action: 'accept' })
  assert.ok(noPrefixes.logs.some(item => item.event === 'cot-prefix-guard.missing_prefixes'))
})

test('writes a notification config entry when a guard rejects', async () => {
  const harness = await createHarness({
    modelWhitelist: '*',
    requiredPrefixes: 'I will',
    notificationsEnabled: true,
    maxAttempts: 2,
  })
  const session = await harness.guard.create(harness.context({ delivery: 'complete' }))
  await session.complete({ reasoning: 'I can' })
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(harness.notifications.length, 1)
  assert.equal(harness.notifications[0].level, 'warning')
  assert.match(harness.notifications[0].message, /deepseek-chat/u)
  assert.match(harness.notifications[0].message, /Attempt 1\/2/u)
})

test('does not write notifications when notification setting is disabled', async () => {
  const harness = await createHarness({
    modelWhitelist: '*',
    requiredPrefixes: 'I will',
    notificationsEnabled: false,
  })
  const session = await harness.guard.create(harness.context({ delivery: 'complete' }))
  await session.complete({ reasoning: 'I can' })
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.deepEqual(harness.notifications, [])
})

test('applies the configured internal error policy after settings load', async () => {
  const harness = await createHarness({
    modelWhitelist: '*',
    requiredPrefixes: 'I will',
    internalErrorPolicy: 'reject',
  })
  const session = await harness.guard.create(harness.context())
  const decision = await session.observe({ type: 'reasoning-delta', reasoningId: 'r', delta: 42 })
  assert.equal(decision.action, 'reject')
  assert.equal(decision.rejection.code, 'cot.internal_error')
})

test('uses skip when settings cannot be loaded', async () => {
  const harness = await createHarness({ modelWhitelist: '*', requiredPrefixes: 'I will' })
  harness.setStorageError(new Error('settings unavailable'))
  const session = await harness.guard.create(harness.context())
  assert.deepEqual(await session.complete({ reasoning: 'I can' }), { action: 'accept' })
  assert.ok(harness.logs.some(item => item.event === 'cot-prefix-guard.internal_error'))
})
