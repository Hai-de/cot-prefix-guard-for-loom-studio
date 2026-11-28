import assert from 'node:assert/strict'
import test from 'node:test'
import { activate } from '../client.js'

function createHarness() {
  let handler
  const notifications = []
  const warnings = []
  const ctx = {
    configs: {
      subscribe(input, next) {
        assert.deepEqual(input, { scope: { kind: 'global' } })
        handler = next
        return { dispose() {} }
      },
    },
    notifications: {
      async show(input) { notifications.push(input) },
    },
    logger: {
      log(level, message, fields) { warnings.push({ level, message, ...fields }) },
      warn(message, data) { warnings.push({ level: 'warn', message, data }) },
    },
  }
  return { ctx, notifications, warnings, emit: entries => handler(entries) }
}

test('shows only fresh, deduplicated runtime notifications', async () => {
  const harness = createHarness()
  activate(harness.ctx)
  const stale = new Date(Date.now() - 10_000).toISOString()
  await harness.emit([{ key: 'runtimeNotification', value: {
    id: 'stale', createdAt: stale, level: 'warning', message: 'stale notification',
  } }])
  assert.deepEqual(harness.notifications, [])

  const fresh = { id: 'fresh', createdAt: new Date(Date.now() + 1_000).toISOString(), level: 'warning', message: 'prefix rejected' }
  await harness.emit([{ key: 'runtimeNotification', value: fresh }])
  assert.deepEqual(harness.notifications, [{ message: 'prefix rejected', level: 'warning' }])

  await harness.emit([{ key: 'runtimeNotification', value: fresh }])
  assert.equal(harness.notifications.length, 1)
})

test('ignores unrelated config entries and invalid notification payloads', async () => {
  const harness = createHarness()
  activate(harness.ctx)
  await harness.emit([{ key: 'requiredPrefixes', value: 'I will' }])
  await harness.emit([{ key: 'runtimeNotification', value: { id: 'bad', createdAt: new Date().toISOString(), level: 'unknown', message: '' } }])
  assert.deepEqual(harness.notifications, [])
})
