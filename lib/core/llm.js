/**
 * core/llm —— 跨域共享的 LLM 调用纯函数（2026-11-28 · P2 分层解耦）。
 *
 * 原在 snapshot/generator.js，被 memory/llm-call.js、proactive/llm.js、jitrl/score.js
 * 跨域直取 ⇒ 下沉到 core，各域只依赖 core（generator.js 保留 re-export 兼容）。
 * **逻辑逐字搬迁，行为零变化。**
 *
 * 三个函数：
 *   - isModelUnavailable(reason) —— 模型级失败判定（要不要切 fallback）
 *   - modelChainOf(cfg)          —— 组装模型降级链
 *   - callLLM(ctx, cfg, ...)     —— 一次 LLM 调用，带超时（真 abort）
 */

/**
 * 这个模型「调不动了」吗？—— 决定要不要切 fallback。
 *
 * 2026-11-13 加：MiniMax 订阅配额用尽（429 "已达到 Token Plan 用量上限"）时，
 * 住相会一直兜底。有 fallback 模型（deepseek-chat）就能继续工作。
 *
 * 只对**模型级**失败降级（配额/下架/配置错/key 缺失）；
 * 空响应、超时、内容不合格这些「偶发」不降级 —— 重试同一个模型更划算。
 */
export function isModelUnavailable(reason) {
  const r = String(reason ?? '')
  return /429|rate[_-]?limit|quota|用量上限|402|404|no longer available|unknown model|not found|UNKNOWN_MODEL|INVALID_CONFIG|MISSING_CREDENTIAL|no configured model|unauthor|forbidden/i.test(r)
}

/** 组装模型降级链：主模型在前，fallback 依次在后 */
export function modelChainOf(cfg) {
  const chain = []
  const push = (m) => {
    if (!m || typeof m !== 'object') return
    const provider = m.provider
    const model = m.model
    if (!provider || !model) return
    if (chain.some((x) => x.provider === provider && x.model === model)) return
    const entry = { provider, model }
    // 思考模型的预算需求差异很大（deepseek-v4-pro 要 4000 才肯出字，
    // deepseek-chat 160 就够）⇒ 允许每个 fallback 自带 maxTokens 覆盖。
    if (Number.isInteger(m.maxTokens) && m.maxTokens > 0) entry.maxTokens = m.maxTokens
    chain.push(entry)
  }
  push(cfg.model)
  for (const m of (cfg.fallbackModels ?? [])) push(m)
  if (!chain.length) chain.push({ provider: 'minimax-cn', model: 'MiniMax-M3' })
  return chain
}

/**
 * 一次 LLM 调用，带超时（真 abort）
 *
 * 2026-12-07 · PR1-a 空响应埋点：返回值扩为
 * `{ text, ms, failure, usage, blockTypes, finishReason }`。
 * **纯观测**——`text` / `ms` / `failure` 的语义与门控（`onChunks` 只在
 * `chunks.length + blocks.length <= 3` 的兜底分支被调用）逐字未变，
 * `reasoning-delta` 照旧静默丢弃。
 *
 * @returns {Promise<{text: string|null, ms: number, failure: string|null,
 *   usage: object|null, blockTypes: string[], finishReason: string|null}>}
 */
export async function callLLM(ctx, cfg, system, user, timeoutMs, onChunks) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const started = Date.now()
  // ── 观测字段：只收集，不参与任何判定 ──────────────────────────
  // usage：所有 usage chunk 的 chunk.usage 逐字段合并（**保留适配器原键名**，
  //        不做归一化：reasoning/thinking token 明细各家键名不同，改名就查不出来了）
  let usage = null
  // blockTypes：block-start 的 blockType，按出现顺序；封顶 16 个（够定位"只出 thinking"）
  const blockTypes = []
  // finishReason：finish chunk 的 reason.kind（'stop' / 'error' / 'aborted' / ...）
  let finishReason = null
  try {
    const chunks = []
    const blocks = []          // 整段块（适配器只给块时用）
    let failure = null
    const stream = ctx.llm.stream({
      provider: cfg.model.provider,
      model: cfg.model.model,
      messages: [
        { role: 'user', content: [{ type: 'text', text: `${system}\n\n${user}` }] },
      ],
      maxTokens: cfg.maxTokens,
      temperature: cfg.temperature,
      signal: controller.signal,
    })
    for await (const chunk of stream) {
      if (typeof chunk === 'string') { chunks.push(chunk); continue }
      // 观测：**不加 continue**，让它继续走下面原本的分支（行为零变化）
      if (chunk?.type === 'usage' && chunk.usage && typeof chunk.usage === 'object') {
        usage = { ...(usage ?? {}), ...chunk.usage }
      }
      if (chunk?.type === 'block-start' && typeof chunk.blockType === 'string' && blockTypes.length < 16) {
        blockTypes.push(chunk.blockType)
      }
      if (chunk?.type === 'text-delta') { chunks.push(chunk.text ?? ''); continue }
      if (chunk?.type === 'reasoning-delta') continue          // 推理内容不是住相
      if (chunk?.type === 'block-end') {
        // ⚠️ 本机适配器（minimax-cn / pi-ai）**只发块、不发 delta**：
        //    实测序列是 block-start → block-end（block.text 是整段）。
        //    早先按 delta 收 → 收不到；按 block 收 → 同一个块被收两次 → 文本重复。
        //    现在的做法：**块与 delta 分开收，最后块优先**。
        if (chunk?.block?.type === 'text' && typeof chunk.block.text === 'string') {
          blocks.push(chunk.block.text)
        }
        continue
      }
      if (chunk?.type === 'finish') {
        // 观测：正常结束记 'stop'，失败路径记 'error' / 'aborted'（下面 failure 另有详情）
        finishReason = chunk.reason?.kind ?? null
        if (chunk.reason?.kind === 'error' || chunk.reason?.kind === 'aborted') {
          // ⚠️ **保留失败详情**（2026-11-13 加）。
          //    之前只记 `kind`（"error"），日志里看不出是 429 限流、
          //    还是 key 失效、还是模型 id 拼错 —— 排查时完全瞎的。
          //    chunk.reason.failure.message 里有真正的错误文本。
          failure = chunk.reason?.failure?.message
            ? `${chunk.reason.kind}: ${chunk.reason.failure.message}`
            : chunk.reason?.kind
        }
        continue
      }
      // 兜底：适配器可能给不出 type（兄弟插件 dsh-doubao-proactive 就是这么收的）
      if (typeof chunk?.text === 'string') chunks.push(chunk.text)
      else if (typeof chunk?.delta?.text === 'string') chunks.push(chunk.delta.text)
      if (onChunks && chunks.length + blocks.length <= 3) onChunks(chunk)
    }
    if (failure) return { text: null, ms: Date.now() - started, failure, usage, blockTypes, finishReason }
    const text = blocks.length ? blocks.join('') : chunks.join('')
    return { text: text.trim(), ms: Date.now() - started, failure: null, usage, blockTypes, finishReason }
  } catch (err) {
    const aborted = controller.signal.aborted
    // 抛错前已收到的观测字段照样带出去（超时排查最需要 blockTypes：是不是只出了 thinking 块）
    return {
      text: null,
      ms: Date.now() - started,
      failure: aborted ? 'timeout' : String(err?.message ?? err),
      usage,
      blockTypes,
      finishReason,
    }
  } finally {
    clearTimeout(timer)
  }
}