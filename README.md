# 思维链前缀门禁

Loom Studio 的全局 Provider Attempt Guard 插件。它只检查 Provider 原生透明 reasoning 的开头，不解析 Assistant 正文中的推理标记。

## 工作方式

1. 插件按模型白名单匹配当前 Provider Profile / Model；
2. 流式 Attempt 收到 `reasoning-delta` 时进行增量字面前缀匹配；
3. 完整模式 Attempt 在 Provider 返回后检查 reasoning 开头；
4. 合法前缀最终匹配后立即放行；
5. 明确不匹配时进入拒绝候选；若当前已观察 token 少于 `minimumRetainedTokens`，会继续收集 reasoning，达到阈值后再中止当前 Attempt；
6. 若还有 Attempt 配额，使用配置的重试提示词重新请求；
7. 只把已收到 reasoning 的前 N 个 token（`retainedTokenLimit`）作为 `retainedReasoning` 保存，并由宿主回填到下一请求的 synthetic assistant `reasoning_content`；
8. synthetic assistant 的 `content` 使用设置中的 sentinel；为空时发送空字符串；
9. Attempt 配额耗尽时省略 `retrySystemPrompt`，当前 Run 以拒绝错误结束。

插件不注入首次请求提示。首次请求按当前消息原样发送；如果模型没有按要求输出思维链开头，第一次检查会拒绝并触发带提示词的重试。

## 模型白名单

设置项 `modelWhitelist` 每行一个 glob 模式，匹配以下任一值：

- `modelId`
- `providerProfileId`
- `providerProfileId/modelId`

示例：

```text
deepseek-*
provider-profile-id/*
my-provider/my-model
```

白名单为空时，Guard 对所有模型直接放行。白名单模型没有返回透明 reasoning 时，会按 `cot.reasoning_missing` 拒绝当前 Attempt。

示例配置：

```text
modelWhitelist:
deepseek-*
requiredPrefixes:
I will
我正在专注任务
maxAttempts: 2
retainedTokenLimit: 256
minimumRetainedTokens: 64
```

## 判定窗口与保留上限

- `minimumRetainedTokens`：检测到前缀不匹配后，至少继续收集多少 reasoning token 再中止当前 Attempt。默认 `64`，设为 `0` 表示发现不匹配立即中止。
- `retainedTokenLimit`：最终写入 Transcript 并回填到重试请求的最大 reasoning token 数。

多级截断关系：

```text
Provider 已输出 reasoning
  -> 至少收集到 minimumRetainedTokens（除非 Provider 提前结束）
  -> 最多保留 retainedTokenLimit
  -> 写入 synthetic assistant reasoning_content
```

`minimumRetainedTokens` 会被自动限制为不超过 `retainedTokenLimit`。增大最小收集量会让失败的 Attempt 多生成一些 reasoning，因此会增加延迟和 Provider 费用，尤其是在 `maxAttempts` 较大时。

## 合法前缀

设置项 `requiredPrefixes` 每行一个精确字面前缀。只要 reasoning 开头匹配任意一行即通过。

示例：

```text
I will
我正在专注任务
[analysis]
```

插件不会自动补全 `<思维链>` 之类的标签，也不会修改 Provider 返回的 reasoning 结构。若需要标签语义，请把标签文本本身写入 requiredPrefixes 和模型提示词。

## 设置

本插件所有设置项都使用手动保存：编辑后字段旁会出现“保存”按钮，点击后才写入，不会在输入过程中自动提交，也不会因自动保存刷新导致输入框失去焦点。

扩展管理页的 Settings 页提供：

- 启用/关闭检查；
- 发送拦截通知；
- 模型白名单；
- 合法前缀列表；
- 是否忽略开头空白；
- 是否区分大小写；
- retained reasoning token 上限；
- 判定失败后最少收集的 reasoning token 数；
- 最大 Attempt 总数；
- 插件判定超时；
- synthetic assistant content sentinel；
- 重试系统提示词模板；
- 插件内部错误策略。

重试提示词支持占位符：

- `{{reason}}`：本次拒绝原因；
- `{{attempt}}`：当前 Attempt 序号；
- `{{remainingAttempts}}`：当前 Attempt 失败后，剩余还可尝试的 Attempt 数，等于 `maxAttempts - attempt`；
- `{{prefixes}}`：全部合法前缀，按配置顺序换行；
- `{{prefixesNumbered}}`：带 0 起始行号的全部前缀；
- `{{prefixes[0]}}`：第一条合法前缀；
- `{{prefixes[1]}}`：第二条合法前缀；
- `{{prefixes.1}}` 是 `{{prefixes[1]}}` 的等价写法。

行号从 0 开始，与配置中的行顺序一致。

例如配置：

```text
requiredPrefixes:
I will
我正在专注任务
```

可以写：

```text
第一条合法开头是：{{prefixes[0]}}
第二条合法开头是：{{prefixes[1]}}

全部合法开头：
{{prefixesNumbered}}
```

宿主的请求结构为：synthetic assistant 消息携带 retained `reasoning_content` 与 sentinel `content`，随后一条 system 消息携带重试提示词。

## 日志与通知

Server Module 会写入结构化扩展日志，事件包括：

- `cot-prefix-guard.activated`
- `cot-prefix-guard.disposed`
- `cot-prefix-guard.skipped`
- `cot-prefix-guard.checking`
- `cot-prefix-guard.accepted`
- `cot-prefix-guard.rejected`
- `cot-prefix-guard.internal_error`
- `cot-prefix-guard.notification_failed`

如果当前模型不在白名单或前缀配置为空，日志会记录跳过原因，便于确认插件是否被调用。

拦截/重试/最终终止通知通过 Client Module 发送：

1. 启用扩展的 `client` 模块；
2. 授予 `ui.notify` capability；
3. 保持设置项“发送拦截通知”开启。

通知通过 package-owned config key `runtimeNotification` 从 Server Module 传给 Client Module，不会写入模型上下文。通知只针对拒绝/重试和最终终止；正常通过只写日志，不弹通知。

## 限制

- 只支持 Provider 原生 transparent reasoning；
- 不支持正文推理标记、加密 reasoning 或隐藏 reasoning；
- 完整模式只能在 Provider 完整返回后检查，无法提前停止生成或计费；
- 首次请求不会自动注入格式提示；
- 插件对全局所有匹配的 Agent Session 生效；
- retained reasoning 由宿主回填为 OpenAI-compatible 请求中的 assistant `reasoning_content`；`content` 使用配置的 sentinel，空字符串表示不设置额外正文；其他 Provider 的 reasoning block 签名/格式暂未覆盖；
- 不补全任何标签或思维链语法，保留内容完全由已接收 reasoning 的 token 截断结果决定。

## 开发与验证

```sh
npm test
```

插件是独立目录，可由 Loom Studio 以 dev-link / 全局扩展目录加载；宿主不会代为安装依赖或构建。
