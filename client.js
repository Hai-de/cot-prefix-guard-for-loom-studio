const NOTIFICATION_KEY = 'runtimeNotification'

export function activate(ctx) {
  const activatedAt = Date.now()
  let lastNotificationId

  return ctx.configs.subscribe({ scope: { kind: 'global' } }, entries => {
    const entry = entries.find(item => item.key === NOTIFICATION_KEY)
    const notification = readNotification(entry?.value)
    if (!notification || notification.id === lastNotificationId) return
    lastNotificationId = notification.id
    if (Date.parse(notification.createdAt) < activatedAt) return
    void ctx.notifications.show({
      message: notification.message,
      level: notification.level,
    }).catch(error => {
      const data = { error: error instanceof Error ? error.message : String(error) }
      if (typeof ctx.logger.log === 'function') {
        ctx.logger.log('warn', '思维链前缀门禁通知发送失败', {
          event: 'cot-prefix-guard.notification_failed',
          data,
        })
      } else {
        ctx.logger.warn('思维链前缀门禁通知发送失败', { event: 'cot-prefix-guard.notification_failed', ...data })
      }
    })
  })
}

function readNotification(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  if (typeof value.id !== 'string' || !value.id) return undefined
  if (typeof value.createdAt !== 'string' || !Number.isFinite(Date.parse(value.createdAt))) return undefined
  if (typeof value.message !== 'string' || !value.message.trim()) return undefined
  if (!['info', 'success', 'warning', 'error'].includes(value.level)) return undefined
  return {
    id: value.id,
    createdAt: value.createdAt,
    message: value.message,
    level: value.level,
  }
}
