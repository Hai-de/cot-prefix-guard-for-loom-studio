# `cot-prefix-guard` 插件职责

状态：最终版本 0.1.1，暂停更新。本文记录插件在通用 Provider Attempt Guard 扩展点之上承担的策略、实现和验证责任；不再承诺后续兼容性更新。

通用 Runtime 只负责提供能力：把 Provider 原生透明 reasoning 交给 Guard、接受 `continue / accept / reject` 决策、中止当前 Attempt、执行重试并保存 Guard 明确提供的 retained reasoning。Runtime 不替插件决定规则、重试次数、超时、截断长度、异常策略或提示词内容。

当前实现落点：`manifest.json`（capability 与设置声明）、`server.js`（Guard、匹配、最小收集窗口、token 截断、重试和错误策略）、`test/server.test.js`（本地规则与设置行为测试）。

## 1. 插件声明与注册

插件需要：

- 提供合法的 Extension Package Manifest；
- 所有设置项使用 `saveMode: "manual"`，让客户端设置表单仅在用户点击保存时提交；
- 声明 Server Module capability `agent.providerAttempts`；
- 使用全局安装，不使用 Timeline participation；
- 在 Server Module 激活时通过 `ctx.agentAttempts.registerGuard()` 注册 Guard；
- 在所有 Session 生效的全局范围内正确隔离每次 Guard 会话状态；
- 在模块 dispose 时停止自己的定时器、请求、缓存和异步任务；
- 对自己的注册 ID、配置版本和诊断负责。

## 2. Provider 原生透明思维链的边界

插件需要明确：

- 只处理 Provider 原生 reasoning；
- 不支持 Assistant 正文里的 `<analysis>`、`<thought>` 等推理标记；
- Provider 不返回 reasoning、返回加密 reasoning、隐藏 reasoning 或只返回摘要时的行为；
- 流式 `reasoning-delta` 和完整模式 reasoning 文本之间的行为差异；
- 多段 reasoning、`reasoningId` 变化、空 delta 和 chunk 边界如何处理。

## 3. 本地格式判断

插件需要实现全部本地规则和解析逻辑，例如：

- 必要开头、禁止开头、正则、标签结构、JSON/XML 前缀；
- 增量解析器，能在 chunk 中途返回 `continue`；
- 何时从 `continue` 转为 `accept`；
- 何时确定违反规则并返回 `reject`；
- 格式规则配置的 Schema、默认值和迁移；
- 规则 ID、版本、命中位置和拒绝原因。

这份解析逻辑不能要求 Runtime 理解具体格式。Runtime 不应知道 `<思维链>` 是什么，也不应内置某种正则。

## 4. Token/字符截断与保留内容

插件负责决定：

- retained reasoning 的最大 token 或字符数；
- 检测到前缀不匹配后，继续等待/收集 reasoning 的最小 token 数；
- 截断发生在哪个位置；
- 是否需要补全闭合标签或其他包装；
- 是否保留原始换行、空白和 Provider 返回的 reasoningId；
- 内容为空或不可见时是否完全不保留；
- 是否需要在保留内容前后添加模型可理解的说明；
- 超长输入、Unicode、代理对和流式中途截断的处理。

插件必须只通过 rejection 的 `retainedReasoning` 返回要保存并回填到下一请求 assistant `reasoning_content` 的部分内容。Runtime 不会在插件未指定时回退保存完整思维链，也不会替插件生成标签包装。

## 5. 重试策略

插件负责决定：

- 最多重试多少次；
- 第几次 Attempt 后不再重试；
- 哪些拒绝原因允许重试，哪些立即失败；
- 是否根据模型、Preset、Session 或用户配置改变重试策略；
- 重试间隔或退避策略（若需要）；
- 重试预算与成本提示。

插件通过 Provider Attempt Context 中的 `attempt` 自行判断是否继续。拒绝时：

- 提供 `retrySystemPrompt`：Runtime 会在同一 Provider Step 内发起下一次 Attempt；
- 省略 `retrySystemPrompt`：Runtime 结束当前 Run，不再重试。

Runtime 不提供默认重试次数，也不设置硬上限。

## 6. 超时策略

插件负责：

- 为自身解析、判定和可选辅助调用设置超时；
- 使用 `context.signal` 响应 Run 取消、模块 dispose 和请求中止；
- 超时后返回明确的 `reject` 或自行决定跳过；
- 不让 Guard Promise 无限挂起；
- 在超时/取消后释放 timer、AbortController 和临时状态。

Runtime 不替插件设置 Guard 调用超时。

## 7. 异常策略

插件负责：

- 捕获自身解析错误、配置错误、Provider 数据异常和其他可预期异常；
- 根据产品策略把它们转换为 `continue`、`accept` 或 `reject`；
- 不依赖 Runtime 的 “fail-closed” 作为插件错误策略；
- 对无法恢复的编程错误提供清晰诊断和日志；
- 保证未捕获异常不是正常流程的一部分。

如果插件抛出未捕获异常，Runtime 只能把它作为 Hook 失败传播；这不等同于插件已经定义了降级或重试策略。

## 8. Retry Prompt 内容

插件负责：

- 编写系统提示词文本；
- 说明被拒绝的原因；
- 决定重试 system prompt 的完整内容；retained reasoning 会由宿主回填为 synthetic assistant `reasoning_content`，不要再把同一内容重复塞进 prompt；
- 决定 synthetic assistant 的 `content` sentinel（可以为空）；该值用于兼容要求非空 assistant content 的 Provider；
- 控制提示词长度、注入内容和格式；
- 避免与宿主安全指令、工具协议和其他系统提示冲突；
- 避免泄露凭据、内部路径或不必要的隐私内容。

Runtime 会把 `retainedReasoning` 回填为 synthetic assistant `reasoning_content`，把 `syntheticAssistantContent` 回填为该消息的 `content`，并另加 `retrySystemPrompt` system 消息；插件需要确保两者含义连贯，且不要把同一份 retained reasoning 再重复写入 retry prompt。

## 9. 成本与资源控制

插件负责：

- 避免无限重试和无限追加上下文；
- 控制重试产生的额外模型调用成本；
- 控制 retained reasoning 的存储与重试请求体积；
- 为日志、配置和临时状态设置合理上限；
- 说明非流式模式无法提前停止上游生成、可能已经产生费用。

Runtime 不替插件设置 Attempt 数、上下文长度或成本上限。

## 10. 可观测性与隐私

插件负责：

- 记录规则命中、判定结果和重试原因；
- 不把完整思维链默认写入普通日志；
- 对敏感内容做脱敏或只在受控诊断中保留；
- 使用稳定、可检索的诊断 code；
- 区分规则失败、配置失败、超时和编程错误；
- 说明 retained reasoning 会进入后续 Provider 请求的 assistant reasoning_content 这一事实；
- 记录结构化日志，并通过 Client Module + `ui.notify` 提供拦截/重试通知；通知内容不得包含完整思维链。

Runtime 提供 Attempt identity、请求观测和 Transcript 元数据，但不替插件定义业务诊断语义。

## 11. 配置与用户界面

插件后续需要提供：

- 规则配置界面或配置文件读取；
- 启用前对“全局所有 Session 读取 Provider reasoning”的风险提示；
- 用户可理解的规则开关和格式示例；
- 配置校验、版本迁移和恢复；
- 与宿主通用 Attempt 展示的对接，不另建一套持久化运行状态。

## 12. 测试责任

插件需要覆盖：

- 增量解析跨 chunk、半截标签、半截 JSON 和 Unicode；
- 流式提前拒绝和完整响应后拒绝；
- 多段 reasoning 和空 reasoning；
- retained reasoning 的长度、截断和包装格式；
- 重试次数由插件策略决定；
- 用户取消、模块停用和 Guard 超时；
- 插件内部异常被自己捕获并转换为明确决策；
- 非流式模式已产生费用的事实；
- 全局所有 Session 的并发隔离；
- 不得提交被拒绝 Attempt 的正文、工具输出或 Narrative 修改。

## 不属于插件的 Host 责任

以下仍由 Runtime/Host 所有，插件不得重写或旁路：

- Provider 调用、流事件和完整结果获取；
- Attempt 级 AbortSignal 合并与 Provider 中止；
- 正文/工具增量缓冲和提交屏障；
- retry system 消息注入位置以及 synthetic assistant reasoning_content 的回填结构；
- Transcript、Run 状态、CAS 和事件提交；
- capability 授权、全局安装范围和模块生命周期；
- 用户主动取消、暂停优先级和 Run 终态；
- 多 Guard 注册的调度与隔离；
- 通用 Attempt UI 的数据身份和持久化事实。
