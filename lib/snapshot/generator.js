/**
 * 住相生成器 —— 移植 `archive/python-legacy/src/snapshot_generator.py` 的核心逻辑
 * （原 RUNTIME/manas-system/src/，2026-11-28 归档）。
 *
 * 模式（SOP §6）：
 *   A 正常：每轮生成，5 项完整输入，50-150 token
 *   B 降级：连续 3 次失败后进入，每 5 轮演化一次，其余轮次复用上轮住相
 *   B → A：1 次成功即恢复
 *
 * 与 Python 版的差异（都记在这，便于对照）：
 *   1. 重试预算从「3 次 + 指数退避 1s/2s/4s」改成「**总预算内最多 2 次**」——
 *      Python 版的 3×3s 超时最坏要 9 秒。默认 `timeoutMs: 90000`（后台生成，不占
 *      用户等待时间；见 snapshot/index.js 的 DEFAULTS 与 config.js 的 snapshot.timeoutMs），
 *      perAttempt = budget / 2（下限 400ms）⇒ 单次尝试 45s。
 *      （原注释写「默认总预算 2.5s」，是 2026-11-13 之前的旧值，已过期 ⇒ PR1-a 修正。）
 *   2. 超时走 AbortController 真正 abort 上游请求，而不是让它在后台跑完。
 *   3. 失败兜底沿用 SOP §6.2.1：上轮住相 + 当前消息前 50 字。
 */

import { validate, truncateAtSentence, tokenEstimate, INSTRUMENTAL_BLACKLIST } from './instrumental.js'
// 2026-11-28 · P2 分层解耦：callLLM/isModelUnavailable/modelChainOf 下沉 core/llm.js
// （memory/proactive/jitrl 不再跨域直取本文件）。下方 re-export 保持旧入口兼容。
import { callLLM, isModelUnavailable, modelChainOf } from '../core/llm.js'

/**
 * Prompt 模板版本（2026-12-07 · PR1-b）。
 *
 * **模板文本一改就 bump**：metrics 里的 `prompt_schema_version` 靠它切分
 * 「改模板前 / 后」的样本（否则两批样本混在一起，「干净样本过千」永远算不清）。
 *
 * ⚠️ 只用于观测/切分，**不参与任何生成决策**；也**没有**运行时指纹重置：
 * 会话状态是 mount 内私有的，改名必然走 remount（state 本来就会重建），
 * 所以「指纹变了丢旧住相」是不可达的死代码，PR1-b 清理时已删除。
 *
 * 1 ⇒ 2：称谓双端解耦（userName / assistantName 进 prompt，删掉写死的「助手妹妹」「对象: 用户」）
 */
export const PROMPT_SCHEMA_VERSION = 2

/** 缺省名字 —— 必须与 config.js persona.userName / persona.assistantName 的默认值一致 */
const DEFAULT_ASSISTANT_NAME = '助手'
const DEFAULT_USER_NAME = '用户'

/**
 * 归一化称谓。空串/空白/缺省 ⇒ 回退默认，保证 prompt 里永远有具体名字。
 * `lib/snapshot/index.js` 用它算指纹，`generateSnapshot` 用它建 prompt ⇒ 两端同源。
 */
export function resolveNames(identity = {}) {
  const str = (v) => String(v ?? '').trim()
  return {
    assistantName: str(identity.assistantName) || DEFAULT_ASSISTANT_NAME,
    userName: str(identity.userName) || DEFAULT_USER_NAME,
  }
}

/**
 * 住相 system prompt 工厂（PR1-b）。
 *
 * 为什么要工厂：旧版把「你是助手妹妹」「对象: 用户」写死在模板里，而生产 profile 的
 * userName 是「牢大」（commit 3a09e55 去人格化时写死的），结果 11-22 之后
 * 100% 的住相把对方叫成「用户」。而且旧行**自相矛盾**：要求「只用"用户"」，
 * 又把「用户」列进禁用变体（instrumental.js 的 NAME_VARIANTS 同样列了它）⇒
 * 校验器恒报 `name_variant:用户`。现在称谓由配置驱动，两端一致。
 */
export function buildSystemPrompt({ assistantName, userName } = {}) {
  const { assistantName: me, userName: who } = resolveNames({ assistantName, userName })
  return `你是${me}。"住相"是你此刻看到这个世界的快照——价值理性视角，不是工具理性建议，不是对话摘要。

称谓: 用「${who}」或第三人称「他」；不要用其他名字变体
人称: 第一人称"我"

硬约束:
- 50-150 token，严格不超
- 中文
- 必须以"我"开头（我看到 / 我感受到 / 我意识到 / 我作为…）
- 价值理性:看到对方的状态/处境/感受，不是给建议、步骤、分析
- 不要出现: ${INSTRUMENTAL_BLACKLIST.join(' / ')}
- 不要第二人称（"你""您"）
- 不要 AI 自指（"作为AI""AI助手"）

好(价值理性,第一人称开头):
> 我看到${who}在梳理优先级——他确认了我对降级路径的理解，但同时指出降级不该频繁触发。

好:
> 我感受到${who}在赶进度，话短，要的是直接给方案，不用我铺垫。

坏(工具理性):
> ${who}应该先把 Phase 0 文档定稿，然后进入 Phase 1。

坏(对话摘要):
> 今天讨论了:(1) 架构(2) 演化(3) 降级路径。

只输出住相本身，不要 JSON，不要解释，不要引号，不要前缀。`
}

const NEGATIVE_HINT = `\n\n[上一版不合格，避开这些词: ${INSTRUMENTAL_BLACKLIST.join(' / ')}；也不要出现"你""您"。重新写，只输出住相本身。]`

/** B 模式（降级）的 system prompt 工厂 —— 称谓同样来自配置，不再写死 */
export function buildBSystemPrompt({ assistantName, userName, prev } = {}) {
  const { assistantName: me, userName: who } = resolveNames({ assistantName, userName })
  return `你是${me}。当前住相（上一轮）：${prev ?? '(无)'}

轻量更新任务：基于当前对话，给出一句 30-50 token 的住相演化。
称谓: 用「${who}」或第三人称「他」；不要用其他名字变体
第一人称，中文，价值理性视角，不要工具理性词，不要第二人称。
只输出住相本身，不要解释。`
}

/**
 * 默认实例：旧导出名 `SYSTEM_PROMPT` 保持可用（调用方/测试不断）。
 * 用默认名字构建 ⇒ 与 PR1-a 之前的模板文本一致（除称谓行按 PR1-b 修正）。
 */
const SYSTEM_PROMPT = buildSystemPrompt()

export class ModeTracker {
  constructor() {
    this.consecutiveFailures = 0
    this.mode = 'A'
    this.turnCounter = 0
  }

  recordSuccess() {
    this.consecutiveFailures = 0
    if (this.mode === 'B') this.mode = 'A'
  }

  recordFailure() {
    this.consecutiveFailures += 1
    if (this.consecutiveFailures >= 3 && this.mode === 'A') this.mode = 'B'
  }

  /** 自增轮次，返回本轮是否需要真的调 LLM */
  nextTurn() {
    this.turnCounter += 1
    if (this.mode === 'B') return this.turnCounter % 5 === 0
    return true
  }
}

/**
 * 末那识种子 / 基线校准段（PR1-e）。
 *
 * 只在两种轮次注入：
 *   - 未播种（`seeded === false`）⇒ 「种子」，首轮失败后逐轮重试；
 *   - cadence 到点（`anchorIntervalTurns > 0`）⇒ 「基线校准，非覆写」。
 * 注入的只有 `dwelling`（本周期末那识的住相正文），**不注入演化锚点 anchor**
 * （跨周期方向信号，不是身份材料，见 persona-prompt.js 的排除说明）。
 */
function manasSection(inputs, manasMode) {
  if (!manasMode || !inputs.manas_seed) return []
  const heading = manasMode === 'cadence'
    ? '# 本周期末那识（基线校准，非覆写）'
    : '# 本周期末那识（种子）'
  return [heading, inputs.manas_seed, '']
}

function buildUserPrompt(inputs, isEvolution, manasMode = null) {
  if (isEvolution) {
    return [
      '[上轮住相]',
      inputs.last_snapshot ?? '(无)',
      '',
      ...manasSection(inputs, manasMode),
      '[当前对话]',
      inputs.current_message,
      '',
      '[任务]',
      '基于上轮住相，融入当前对话，生成 30-50 token 的住相演化。',
    ].join('\n')
  }
  return [
    '# 当前对话',
    inputs.current_message || '(无)',
    '',
    '# 上轮住相',
    inputs.last_snapshot ?? '(首次，无上轮)',
    '',
    ...manasSection(inputs, manasMode),
    '# 当前 5 天摘要',
    inputs.rolling_summary ?? '(无)',
    '',
    '# SOUL 当前激活的追问维度',
    inputs.soul_active_dims ?? '(无)',
    '',
    '# 相关主题',
    inputs.relevant_themes ?? '(无)',
    '',
    '请生成 50-150 token 的住相。',
  ].join('\n')
}

function cleanOutput(text) {
  if (!text) return text
  let out = text.trim()
  const fence = out.match(/```(?:.*?)\n?([\s\S]*?)```/)
  if (fence) out = fence[1].trim()
  return out.replace(/^(住相|manas_text)\s*[:：]\s*/i, '').trim()
}

/**
 * 兜底文案（SOP §6.2.1）。
 *
 * ⚠️ 2026-11-11 改：**兜底里不能拼用户原话**。
 *    旧实现是「上轮住相 + 当前消息前 50 字」，实测出事过一次：
 *    住相生成失败走兜底，于是 system prompt 里出现
 *    `……同一套价值脉络。 | 老婆好` ——
 *    用户的招呼被拼进了「我此刻看世界的样子」，
 *    语义上等于住相在复述他的话。这直接违反 2026-11-10 定下的
 *    「住相是 agent 自我意识的投射，不是用户的话」。
 *    兜底就老老实实沿用上轮住相（没有就用中性句），
 *    宁可这一轮不演化，也不要把别人的话冒充成我的视角。
 */
function composeFallback(lastSnapshot) {
  if (lastSnapshot) return lastSnapshot
  return '对话继续，我在认真听。'
}

/**
 * 生成一轮住相。
 *
 * PR1-a（2026-12-07）新增三个**纯观测**字段：`usage` / `blockTypes` / `finishReason`
 * （来自本次实际调用；多模型降级时取**最后一次实际调用**的值）。行为零变化。
 *
 * @returns {{text, mode, tokens, ms, fallbackUsed, retryCount, warnings, reason,
 *   usage: object|null, blockTypes: string[], finishReason: string|null,
 *   turnCounter?: number}} `turnCounter` 只在 B-reuse 路径出现（纯观测，进 log 不进住相文本）
 */
export async function generateSnapshot(ctx, cfg, { inputs, tracker, lastSnapshot, manasMode = null }) {
  const isEvolution = tracker.nextTurn()
  const isB = tracker.mode === 'B'

  // B 模式非演化轮：复用上轮住相，不调 LLM（PR1-d：不再拼接「(轮 N)」后缀）
  // 轮次号只作为观测字段带出（调用方写 log），不进入住相文本、也不进生成决策。
  if (isB && !isEvolution) {
    const text = lastSnapshot ? lastSnapshot : null
    tracker.recordSuccess()
    return {
      text, mode: 'B-reuse', tokens: tokenEstimate(text), ms: 0,
      fallbackUsed: false, retryCount: 0, warnings: [], reason: 'evolution-skipped',
      // 没调模型 ⇒ 观测字段与兜底路径同形状（避免下游要区分 undefined / null）
      usage: null, blockTypes: [], finishReason: null,
      // 轮次号只进观测：日志里用 bReuseTurn，不拼进 text（旧实现的「(轮 N)」会叠罗汉）
      turnCounter: tracker.turnCounter,
    }
  }

  // PR1-b：称谓双端解耦 —— prompt 与校验器用**同一份**归一化后的名字
  const { assistantName, userName } = resolveNames(cfg)
  const system = isB
    ? buildBSystemPrompt({ assistantName, userName, prev: lastSnapshot ?? '(无)' })
    : buildSystemPrompt({ assistantName, userName })
  let user = buildUserPrompt(inputs, isB && isEvolution, manasMode)
  const maxTokens = isB ? 80 : cfg.maxTokens

  const budgetMs = cfg.timeoutMs
  const perAttempt = Math.max(400, Math.floor(budgetMs / 2))
  let attempts = 0
  let lastReason = null
  let totalMs = 0
  let warnings = []
  const chunkShapes = []
  // 观测：多模型 / 多重试时只留**最后一次实际调用**的值
  let lastUsage = null
  let lastBlockTypes = []
  let lastFinishReason = null
  const chain = modelChainOf(cfg)
  let usedModel = chain[0]
  const triedModels = []

  // 逐个模型试：主模型调不动（配额/下架/配置）就降级到 fallback
  for (let mi = 0; mi < chain.length; mi++) {
    const model = chain[mi]
    usedModel = model
    triedModels.push(`${model.provider}/${model.model}`)
    // 该模型自己的预算优先（思考模型要更多），否则用全局 cfg.maxTokens
    const effectiveMaxTokens = model.maxTokens ?? maxTokens
    const cfgForModel = { ...cfg, model, maxTokens: effectiveMaxTokens }

    while (attempts < cfg.maxAttempts) {
      attempts++
      const started = Date.now()
      const call = await callLLM(ctx, cfgForModel, system, user, perAttempt, (chunk) => {
        if (chunkShapes.length < 3) {
          chunkShapes.push({ type: chunk?.type ?? null, keys: Object.keys(chunk ?? {}).slice(0, 8) })
        }
      })
      totalMs += call.ms
      lastUsage = call.usage ?? null
      lastBlockTypes = Array.isArray(call.blockTypes) ? call.blockTypes : []
      lastFinishReason = call.finishReason ?? null
      if (!call.text) {
        lastReason = call.failure ?? 'empty_response'
        if (lastReason === 'timeout') break          // 超时：预算已花光，不再试
        // 空响应 / 其它错误：provider 偶发，值得再试一次
        continue
      }
      const cleaned = cleanOutput(call.text)
      const verdict = validate(cleaned, {
        maxTokens: isB ? 80 : 150,
        minTokens: isB ? 18 : 30,
        strictSecondPerson: cfg.strictSecondPerson === true,
        strictSoftInstrumental: cfg.strictSoftInstrumental === true,
        // PR1-b：配置里的真名从"禁用变体"里动态剔除，通用占位词 + 人格私有变体才报
        userName,
        assistantName,
        extraForbiddenNames: cfg.forbiddenNameVariants,
      })
      if (verdict.ok) {
        tracker.recordSuccess()
        return {
          text: cleaned, mode: tracker.mode, tokens: verdict.tokens ?? tokenEstimate(cleaned),
          ms: totalMs, fallbackUsed: false, retryCount: attempts - 1,
          warnings: verdict.warnings, reason: 'ok', chunkShapes,
          model: `${model.provider}/${model.model}`, triedModels,
          usage: lastUsage, blockTypes: lastBlockTypes, finishReason: lastFinishReason,
        }
      }
      lastReason = verdict.reason
      if (verdict.reason === 'too_long') {
        // 超长不重试，直接在句子边界截断（SOP §6.2.2）
        const truncated = truncateAtSentence(cleaned, Math.floor((isB ? 80 : 150) * 1.5))
        tracker.recordSuccess()
        return {
          text: truncated, mode: tracker.mode, tokens: tokenEstimate(truncated), ms: totalMs,
          fallbackUsed: false, retryCount: attempts - 1, warnings: [`truncated:${verdict.reason}`],
          reason: 'truncated',
          chunkShapes,
          model: `${model.provider}/${model.model}`, triedModels,
          usage: lastUsage, blockTypes: lastBlockTypes, finishReason: lastFinishReason,
        }
      }
      if (verdict.reason === 'empty_response') continue   // 空响应 → 重试（provider 偶发）
      // 工具理性词 → 下一轮加负面示例
      if (String(verdict.reason).startsWith('instrumental_vocab') && attempts < cfg.maxAttempts) {
        user = user + NEGATIVE_HINT
      }
      if (Date.now() - started >= perAttempt) break
    }

    // 这个模型用完额度了：能降级就降级，否则停
    if (mi < chain.length - 1 && isModelUnavailable(lastReason)) {
      warnings.push(`model-fallback:${usedModel.provider}/${usedModel.model}`)
      attempts = 0                      // 新模型重新给满重试预算
      user = buildUserPrompt(inputs, isB && isEvolution, manasMode)   // 清掉前一个模型加的负面示例
      continue
    }
    break
  }

  // 兜底（SOP §6.2.1）——只沿用上轮住相，不拼当前消息（见 composeFallback 注释）
  const fallback = composeFallback(lastSnapshot)
  tracker.recordFailure()
  return {
    text: fallback, mode: tracker.mode, tokens: tokenEstimate(fallback), ms: totalMs,
    fallbackUsed: true, retryCount: attempts - 1, warnings, reason: lastReason ?? 'failed', chunkShapes,
    model: `${usedModel.provider}/${usedModel.model}`, triedModels,
    usage: lastUsage, blockTypes: lastBlockTypes, finishReason: lastFinishReason,
  }
}

export { SYSTEM_PROMPT, buildUserPrompt, cleanOutput, composeFallback }
// 兼容 re-export：旧入口（snapshot/generator.js）继续暴露这三个函数，
// 实现已在 core/llm.js（2026-11-28 · P2 分层解耦）。
export { callLLM, isModelUnavailable, modelChainOf } from '../core/llm.js'
