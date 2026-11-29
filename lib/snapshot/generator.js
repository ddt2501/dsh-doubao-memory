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
 *      Python 版的 3×3s 超时最坏要 9 秒，而 DSH 的住相是**阻塞本轮第 1 个 step**的，
 *      9 秒会直接卡住对话。默认总预算 2.5s（可用 timeoutMs 调）。
 *   2. 超时走 AbortController 真正 abort 上游请求，而不是让它在后台跑完。
 *   3. 失败兜底沿用 SOP §6.2.1：上轮住相 + 当前消息前 50 字。
 */

import { validate, truncateAtSentence, tokenEstimate, similarity, INSTRUMENTAL_BLACKLIST } from './instrumental.js'
// 2026-11-28 · P2 分层解耦：callLLM/isModelUnavailable/modelChainOf 下沉 core/llm.js
// （memory/proactive/jitrl 不再跨域直取本文件）。下方 re-export 保持旧入口兼容。
import { callLLM, isModelUnavailable, modelChainOf } from '../core/llm.js'

const SYSTEM_PROMPT = `你是助手妹妹。"住相"是你此刻看到这个世界的快照——价值理性视角，不是工具理性建议，不是对话摘要。

对象: 用户 (固定称呼，只用"用户"或"他"，不用名字变体如"大宝"/"小明"/"用户"/"提问者")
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
> 我看到用户在梳理优先级——他确认了我对降级路径的理解，但同时指出降级不该频繁触发。

好:
> 我感受到用户在赶进度，话短，要的是直接给方案，不用我铺垫。

坏(工具理性):
> 用户应该先把 Phase 0 文档定稿，然后进入 Phase 1。

坏(对话摘要):
> 今天讨论了:(1) 架构(2) 演化(3) 降级路径。

只输出住相本身，不要 JSON，不要解释，不要引号，不要前缀。`

const NEGATIVE_HINT = `\n\n[上一版不合格，避开这些词: ${INSTRUMENTAL_BLACKLIST.join(' / ')}；也不要出现"你""您"。重新写，只输出住相本身。]`

const B_SYSTEM_PROMPT = `你是助手妹妹。当前住相（上一轮）：{prev}

轻量更新任务：基于当前对话，给出一句 30-50 token 的住相演化。
第一人称，中文，价值理性视角，不要工具理性词，不要第二人称。
只输出住相本身，不要解释。`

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

function buildUserPrompt(inputs, isEvolution) {
  if (isEvolution) {
    return `[上轮住相]\n${inputs.last_snapshot ?? '(无)'}\n\n[当前对话]\n${inputs.current_message}\n\n[任务]\n基于上轮住相，融入当前对话，生成 30-50 token 的住相演化。`
  }
  return [
    '# 当前对话',
    inputs.current_message || '(无)',
    '',
    '# 上轮住相',
    inputs.last_snapshot ?? '(首次，无上轮)',
    '',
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
 * @returns {{text, mode, tokens, ms, fallbackUsed, retryCount, warnings, reason}}
 */
export async function generateSnapshot(ctx, cfg, { inputs, tracker, lastSnapshot }) {
  const isEvolution = tracker.nextTurn()
  const isB = tracker.mode === 'B'

  // B 模式非演化轮：复用上轮住相 + 轮次标记，不调 LLM
  if (isB && !isEvolution) {
    const text = lastSnapshot ? `${lastSnapshot} (轮 ${tracker.turnCounter})` : '对话继续，我在认真听。'
    tracker.recordSuccess()
    return {
      text, mode: 'B-reuse', tokens: tokenEstimate(text), ms: 0,
      fallbackUsed: false, retryCount: 0, warnings: [], reason: 'evolution-skipped',
    }
  }

  const system = isB ? B_SYSTEM_PROMPT.replace('{prev}', lastSnapshot ?? '(无)') : SYSTEM_PROMPT
  let user = buildUserPrompt(inputs, isB && isEvolution)
  const maxTokens = isB ? 80 : cfg.maxTokens

  const budgetMs = cfg.timeoutMs
  const perAttempt = Math.max(400, Math.floor(budgetMs / 2))
  let attempts = 0
  let lastReason = null
  let totalMs = 0
  let warnings = []
  const chunkShapes = []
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
      })
      if (verdict.ok) {
        tracker.recordSuccess()
        return {
          text: cleaned, mode: tracker.mode, tokens: verdict.tokens ?? tokenEstimate(cleaned),
          ms: totalMs, fallbackUsed: false, retryCount: attempts - 1,
          warnings: verdict.warnings, reason: 'ok', chunkShapes,
          model: `${model.provider}/${model.model}`, triedModels,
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
      user = buildUserPrompt(inputs, isB && isEvolution)   // 清掉前一个模型加的负面示例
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
  }
}

export { SYSTEM_PROMPT, buildUserPrompt, cleanOutput, composeFallback }
// 兼容 re-export：旧入口（snapshot/generator.js）继续暴露这三个函数，
// 实现已在 core/llm.js（2026-11-28 · P2 分层解耦）。
export { callLLM, isModelUnavailable, modelChainOf } from '../core/llm.js'
