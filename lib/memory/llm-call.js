/**
 * 事实抽取的 LLM 调用（共享，2026-11-28）—— 事件驱动 idle 抽取与每日 RAW 安全网共用。
 *
 * ## 为什么要抽出来
 *   `extractFactsFromText/FromMessages` 是纯函数，注入 `llmCall(prompt) → Promise<string>`；
 *   真正"怎么调 ctx.llm、走什么模型降级链、怎么收流"原来只写在 `idle-extract.js` 里。
 *   每日安全网（`safety-net.js`，由宿主侧在 ingest 成功后确定性触发）需要同一个 llmCall，
 *   ⇒ 抽成共享模块，**一份实现、两处复用**，避免两套流式解析各自漂移。
 *
 * ## 口径（与 idle-extract / snapshot / proactive 一致）
 *   - `scope.llm.stream({ provider, model, messages:[{role:'user', content:[{type:'text'}]}], maxTokens, temperature, signal, reasoningEffort? })`
 *   - **deepseek-* 路由显式传 `reasoningEffort:'off'` 关思考**（2026-11-28 修）：
 *     DSH 在调用方省略该字段时会按适配器默认**物化成 `high`**
 *     （`LlmModelReasoningInfo.defaultEffort`）⇒ 大 RAW 上 reasoning 吃光输出预算、
 *     `stop_reason=max_tokens`、正文块一个都没开始，只收到 reasoning 块
 *     ⇒ text=''、failure=null ⇒ 报 `reasoning-only` 空响应。实证：显式 off 后 4/4 份
 *     大 RAW 出合法 JSON（1.5–3.6s，输出 390–1090 token）；`low` 无效。
 *     ⚠️ **只对 `deepseek-*` provider 传**：将来降级链换成不广告 reasoning efforts 的
 *     路由时，瞎传会被 runtime 判 `UNSUPPORTED_REASONING_EFFORT` 并让整次调用失败。
 *   - 本机适配器**只发整段块（block-end）、不发 delta** ⇒ 块与 delta 分开收、块优先，
 *     否则同一段会被收两遍（文本重复）。
 *   - 真 abort 超时（AbortController），失败返回 `{text:null, failure}` 而不是抛。
 *   - `finish.reason.kind === 'max-tokens'` 也记 failure（2026-11-28 加固）：
 *     预算烧光以前既不是 error 也不是 aborted ⇒ text=''、failure=null，日志里
 *     分不清"模型没字"和"预算被 reasoning/正文吃光"；现在失败摘要里能看到 max-tokens。
 *   - "模型调不动"（429/配额/模型下架/鉴权…）才切 fallback；偶发失败（超时/内容错）不降级。
 *     空正文是**另一类例外**（见下），同样继续下一个模型。
 *   - **空正文（text 为空、failure 为 null）继续试链上下一个模型**（2026-11-28 修）：
 *     deepseek-flash 这类推理模型会把输出预算烧在 reasoning 上、正文一个 token 都不给；
 *     旧逻辑 `!isModelUnavailable(null) ⇒ break` 直接把整次抽取判失败。
 *     ⇒ 空响应不是"模型不可用"，也不该是终点，下一顺位模型往往能出字。
 *   - **「正文空 + `max-tokens`」视为可继续降级**（2026-11-28 审计修 P4 冲突）：
 *     这是"推理把预算烧光"的同形状（正文一个字都没开始），与空响应同处理；
 *     旧逻辑 `isModelUnavailable('max-tokens') === false ⇒ break` 会让主模型
 *     因预算烧光空正文时整次抽取直接失败、不换模型。只有**正文已出但被截断**
 *     （JSON 不完整，换模型重试更划算）才 break。
 *
 * ## 两处调用方（2026-11-28 收尾：已统一）
 *   - `safety-net.js`（每日 RAW 安全网）：`mountDailySafetyNet` 里构造；
 *   - `idle-extract.js`（事件驱动主写入路径）：`mountFactExtract` 里构造，经 `lib/index.js`
 *     传同一份 `getFallbackModels`（`snapshot.fallbackModels`，现读）。
 *   ⇒ 两处**同口径**：预算下限 4000、空响应继续降级、全空抛 `empty-response`。
 *   idle-extract 原来的内联循环（`model.maxTokens ?? 800` + 空文本 break）已删除：
 *   那个 break 会让主写入路径在推理模型空正文时直接失败、不降级。
 */

import { isModelUnavailable, modelChainOf } from '../core/llm.js'

/**
 * 事实抽取的默认输出预算（2026-11-28 修：800/160 被推理吃光 ⇒ 正文空）。
 * 推理模型（deepseek-flash/v4-pro）reasoning 与正文共用这个预算，
 * 800 在"有内容"的输入上不够；4000 才留得出 JSON 正文。
 *
 * ⚠️ 这是**下限**不是"仅缺省值"：`snapshot.model` 的 schema 默认 maxTokens=160
 *    会被 cordis/schemastery 解析进运行时配置（`Config[standard].validate()` 会填默认值），
 *    若按 `model.maxTokens ?? 4000` 取值，主模型 deepseek-flash 实际只拿到 160
 *    ⇒ 正文照旧为空。模型自带预算因此只能**往上加**（如 v4-pro 8000），不能把抽取
 *    预算压到 4000 以下。
 */
export const DEFAULT_FACT_MAX_TOKENS = 4000

/**
 * 事实抽取默认的思考强度：**off**（关思考）。
 *
 * deepseek 适配器把 `off` 映射成 `thinking:{type:'disabled'}`、不发 output_config；
 * 不传 ⇒ DSH 物化适配器默认 `high` ⇒ 大 RAW 上 reasoning 吃光输出预算（见文件头）。
 * 可选值由适配器广告（现为 off/low/high/max）；只有 `deepseek-*` 路由才会传下去。
 */
export const DEFAULT_FACT_REASONING_EFFORT = 'off'

/** 这个路由的适配器广告 reasoning efforts 吗？—— 目前只有 deepseek-* 确认广告 */
function acceptsReasoningEffort(provider) {
  return String(provider ?? '').startsWith('deepseek-')
}

/**
 * 一次 LLM 调用（一个模型）。块/delta 分开收、块优先。
 *
 * @param {object} scope - 已 inject ['agents','llm'] 的 cordis scope
 * @param {{provider:string, model:string, maxTokens?:number}} model
 * @param {string} prompt
 * @param {number} timeoutMs
 * @param {number} maxTokens
 * @param {object} [opts]
 * @param {string} [opts.reasoningEffort='off'] - 思考强度；仅 `deepseek-*` 路由传给
 *   `scope.llm.stream`（不广告 reasoning 的路由不传，见文件头）。
 * @returns {Promise<{text:string|null, failure:string|null, reasoningOnly:boolean, bodyEmpty:boolean}>}
 *   `reasoningOnly` 仅用于诊断：只收到 reasoning-delta、正文为空
 *   （推理模型把预算烧光的典型形状）。
 *   `bodyEmpty`：正文（text 块/delta 拼接 trim 后）是否为空——failure 非空时也计算，
 *   用来区分"一个字都没出"（如 reasoning 吃光预算的 max-tokens）与"出到一半被截断"。
 */
export async function callOnce(scope, model, prompt, timeoutMs, maxTokens, {
  reasoningEffort = DEFAULT_FACT_REASONING_EFFORT,
} = {}) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const chunks = []
  const blocks = []
  let sawReasoning = false
  let failure = null
  try {
    const stream = scope.llm.stream({
      provider: model.provider,
      model: model.model,
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
      maxTokens,
      temperature: 0.2,
      signal: controller.signal,
      // 只有 deepseek-* 才传：见文件头「只对 deepseek-* provider 传」。
      ...(reasoningEffort && acceptsReasoningEffort(model?.provider) ? { reasoningEffort } : {}),
    })
    for await (const chunk of stream) {
      if (typeof chunk === 'string') { chunks.push(chunk); continue }
      if (chunk?.type === 'block-end') {
        if (chunk?.block?.type === 'text' && typeof chunk.block.text === 'string') blocks.push(chunk.block.text)
        else if (chunk?.block?.type === 'reasoning') sawReasoning = true
        continue
      }
      if (chunk?.type === 'text-delta') { chunks.push(chunk.text ?? ''); continue }
      if (chunk?.type === 'reasoning-delta') { sawReasoning = true; continue }
      if (chunk?.type === 'finish') {
        if (chunk.reason?.kind === 'max-tokens') {
          // 输出预算烧光（reasoning + 正文共用）：正文可能一个 token 都没开始。
          // 记 failure 便于日志区分"预算烧光"与"模型真没字"（后者 failure 为 null）。
          failure = 'max-tokens'
        } else if (chunk.reason?.kind === 'error' || chunk.reason?.kind === 'aborted') {
          failure = chunk.reason?.failure?.message
            ? `${chunk.reason.kind}: ${chunk.reason.failure.message}`
            : chunk.reason?.kind
        }
        continue
      }
      if (typeof chunk?.text === 'string') chunks.push(chunk.text)
      else if (typeof chunk?.delta?.text === 'string') chunks.push(chunk.delta.text)
    }
  } catch (err) {
    failure = controller.signal.aborted ? 'timeout' : String(err?.message ?? err)
  } finally {
    clearTimeout(timer)
  }
  // 正文（failure 非空时也算一下：用来区分"一个字都没出"与"出到一半被截断"）。
  const bodyText = (blocks.length ? blocks.join('') : chunks.join('')).trim()
  if (failure) return { text: null, failure, reasoningOnly: sawReasoning, bodyEmpty: bodyText === '' }
  const text = bodyText
  return { text, failure: null, reasoningOnly: text === '' && sawReasoning, bodyEmpty: text === '' }
}

/**
 * 构造绑定到宿主 `ctx.llm` 的 `llmCall(prompt) → Promise<string>`，带模型降级链。
 *
 * 模型链：`getModel()`（现读，设置页改了立即生效）→ `modelChainOf` 补默认/降级。
 * 每次都**现读** getModel / getFallbackModels（volatile 语义），不缓存挂载时的快照。
 *
 * ## 遍历语义（2026-11-28 修）
 *   - 有正文 ⇒ 立即返回，不再碰后续模型；
 *   - 空正文（failure 为 null）⇒ 记 `empty-response`，**继续试下一个模型**；
 *     若某模型只出 reasoning 不出正文，摘要里标 `(reasoning-only)` 便于诊断；
 *   - **空正文 + `max-tokens`** ⇒ 同空响应处理：记摘要、**继续降级**（推理吃光预算的
 *     同形状；旧逻辑因 `isModelUnavailable('max-tokens')=false` 直接 break）；
 *     只有**正文已出但被截断**才按偶发失败 break；
 *   - 真失败（failure 非空）⇒ 保留原语义：**模型不可用**（429/配额/下架/鉴权…）
 *     继续试链上下一个模型（降级）；**偶发失败**（超时/内容错）直接 break，不放大成
 *     整条链连续调用。
 *   - 全链都空 ⇒ 抛 `empty-response`，错误信息带每个模型的失败摘要；若中途因偶发失败
 *     停下，抛最后那个 failure（带摘要便于定位前面的空响应）。
 *
 * @param {object} scope - 已 inject ['agents','llm'] 的 cordis scope
 * @param {object} [opts]
 * @param {() => ({provider:string, model:string, maxTokens?:number}|null)} [opts.getModel]
 * @param {() => Array<{provider:string, model:string, maxTokens?:number}>} [opts.getFallbackModels]
 *   降级链（**现读**，与 snapshot 同口径：`snapshot.fallbackModels`）。
 * @param {number} [opts.timeoutMs=30000] - 单次调用超时（真 abort）
 * @param {number} [opts.maxTokens=DEFAULT_FACT_MAX_TOKENS] - 默认输出预算，同时是**下限**：
 *   模型自带 maxTokens 只能比它大（推理模型可上调），不能把抽取预算压到它以下。
 *   原因：`snapshot.model` 的 schema 默认 160 会被解析进运行时配置，若允许下调，
 *   deepseek-flash 的正文会被 160 预算饿死。
 * @param {string|(()=>string)} [opts.reasoningEffort=DEFAULT_FACT_REASONING_EFFORT] - 思考强度
 *   （`off`/`low`/`high`/`max`，与配置 `factMemory.reasoningEffort` 同口径）。
 *   **默认 off 关思考**：不传 ⇒ DSH 物化适配器默认 high ⇒ 大 RAW 上 reasoning 吃光预算。
 *   传函数则每次调用现读（volatile 配置改了立即生效，与 getModel 同语义）。
 *   只有 `deepseek-*` 路由会真正把它传给 `scope.llm.stream`。
 * @param {(event:string, data?:object)=>void} [opts.log] - 诊断日志钩子：
 *   某模型空响应时记 `fact-llm-empty-response`（含 reasoningOnly），
 *   即使后面 fallback 成功也能在活日志里看到是哪个模型在饿死正文。
 * @param {string} [opts.label='fact llm failed'] - 失败时抛出的错误前缀（便于日志定位）
 * @returns {(prompt:string) => Promise<string>}
 */
export function makeFactLlmCall(scope, {
  getModel = () => null,
  getFallbackModels = () => [],
  timeoutMs = 30000,
  maxTokens = DEFAULT_FACT_MAX_TOKENS,
  reasoningEffort = DEFAULT_FACT_REASONING_EFFORT,
  log = () => {},
  label = 'fact llm failed',
} = {}) {
  return async function factLlmCall(prompt) {
    const chain = modelChainOf({
      model: getModel() ?? undefined,
      fallbackModels: getFallbackModels() ?? [],
    })
    // 现读一次：降级链上一整次抽取用同一档思考强度（与 getModel 的现读语义一致）。
    const effort = typeof reasoningEffort === 'function' ? reasoningEffort() : reasoningEffort
    const attempts = []
    let lastFailure = null
    for (const model of chain) {
      const ref = `${model.provider}/${model.model}`
      // 模型自带预算只能上调（见 DEFAULT_FACT_MAX_TOKENS 注释）：
      // `snapshot.model.maxTokens` 的 schema 默认 160 会解析进配置，直接 `??` 会饿死正文。
      const configured = Number.isInteger(model.maxTokens) && model.maxTokens > 0 ? model.maxTokens : 0
      const budget = Math.max(configured, maxTokens)
      const r = await callOnce(scope, model, prompt, timeoutMs, budget, { reasoningEffort: effort })
      if (r.text != null && r.text !== '') return r.text
      if (r.failure == null) {
        // 空正文 ≠ 模型调不动：很可能是推理模型把输出预算烧光了。
        // 旧逻辑在这里 `!isModelUnavailable(null) ⇒ break` ⇒ 整次抽取失败、不降级。
        // ⇒ 记摘要，继续试链上下一个模型（有正文的模型往往就在后面）。
        attempts.push(`${ref}: empty-response${r.reasoningOnly ? ' (reasoning-only)' : ''}`)
        try { log('fact-llm-empty-response', { model: ref, reasoningOnly: r.reasoningOnly }) } catch { /* 日志不影响抽取 */ }
        continue
      }
      // 「正文一个字都没出 + max-tokens」= 推理把输出预算吃光的同形状，
      // 按空响应处理：记摘要并继续降级（旧逻辑：isModelUnavailable('max-tokens')=false
      // ⇒ break ⇒ 主模型因预算烧光空正文时整次抽取直接失败、不换模型）。
      // 只有**已经出了正文却仍被截断**（JSON 不完整，换模型重试更划算）才 break。
      if (r.failure === 'max-tokens' && r.bodyEmpty) {
        attempts.push(`${ref}: max-tokens (empty-response${r.reasoningOnly ? ', reasoning-only' : ''})`)
        try {
          log('fact-llm-empty-response', { model: ref, reasoningOnly: r.reasoningOnly, failure: 'max-tokens' })
        } catch { /* 日志不影响抽取 */ }
        continue
      }
      lastFailure = r.failure
      attempts.push(`${ref}: ${r.failure}`)
      if (!isModelUnavailable(r.failure)) break   // 偶发失败不降级（原语义）
      // 模型不可用 ⇒ 继续试链上下一个模型（原语义：429/配额/下架才切 fallback）
    }
    const detail = attempts.length ? ` [${attempts.join('; ')}]` : ''
    if (lastFailure == null) throw new Error(`${label}: empty-response${detail}`)
    throw new Error(`${label}: ${lastFailure}${attempts.length > 1 ? detail : ''}`)
  }
}
