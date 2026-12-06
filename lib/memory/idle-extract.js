/**
 * 事件驱动事实抽取挂载（S2 写入解耦，2026-11-28；2026-11-28 修 P1 真实 payload）。
 *
 * ## 真实 DSH payload（对照安装版源码，别再假设）
 *   `agent/pre-step` 的 `payload.messages` 是**本 step 新 claim 的 inbox 消息**
 *   （`dsh-agent-loop/src/agent.ts` preStep：`claimed = this.inbox.claim(...)` →
 *   waterfall payload `{ messages: claimed, turn, step, ... }`；`inbox.ts` claim
 *   只取走 pending 的 next-step/next-turn，**不含历史、不含助手消息**）。
 *   - step 每轮重置 1（agent.ts turn()：`phase.step = 0` 后 `step = phase.step + 1`）；
 *   - step≥2 若无 steering，claim = **空批**（next-step 已空）。
 *   ⇒ 不能把 payload.messages 当"累计历史"：空批会刷空 transcript、按批计数会漏武装。
 *
 * ## 触发点与节流（修法）
 *   - `agent/pre-step`：**跨 step 累积**本批里的真人消息（空批不清空、不改武装）；
 *     `step===1` 是轮边界 ⇒ 清上一轮累积。**武装判据 = 本批含真人消息**
 *     （`source.kind === 'user'`，见 isHumanUserMessage）。
 *   - `agent/status` idle：一轮结束 ⇒ 从 **session 读最近历史**补上助手回复/上下文
 *     （真实 API `agent.session.deriveMessages()`，`dsh-session/src/index.ts` Session
 *     .deriveMessages —— loop 组装请求用的同一份派生历史，含 assistant/message），
 *     读不到时回退到累积的真人消息；调一次聚焦抽取 → upsert 入库。
 *   - 节流：**每轮一次**（武装消费即清 + running 防重入）；同内容哈希去重；
 *     只顶层非 phase 会话（子代理/自动化会话不抽）。
 *   - 开关 `factMemory.extractOnIdle` **现读**（volatile ⇒ 设置页点了就生效）。
 *
 * ## 失败语义
 *   全程 best-effort：任何失败只记日志，绝不影响主对话/wiki/住相/搭讪。
 *
 * ## 与 ingest 的关系
 *   ingest 只产 RAW 日报（末尾抽取段已删）。本模块是事实的**主写入路径（自动、及时）**。
 *   `lib/memory/safety-net.js` 是**每日 RAW 安全网**：ingest 成功退出后由宿主侧
 *   确定性触发（另在 mount 时 catch-up 一次），读 RAW 用 `extractFactsFromText`
 *   → 幂等 upsert。⇒ 即使本模块漏了/被 `extractOnIdle` 关掉，事实也最多滞后一天。
 *
 * ## LLM 调用（2026-11-28 收尾：与安全网同口径）
 *   改用共享 `makeFactLlmCall`（`lib/memory/llm-call.js`），不再内联旧循环：
 *   - 输出预算**下限** `DEFAULT_FACT_MAX_TOKENS`（4000）——推理模型（deepseek-flash /
 *     v4-pro）reasoning 与正文共用预算，旧的 `model.maxTokens ?? 800` 会被推理吃光、
 *     正文为空；且 `snapshot.model` 的 schema 默认 160 会被解析进配置，直接 `??` 同样饿死。
 *   - 空响应（正文空、无 failure）**继续试降级链下一个模型**；旧循环在这里 `break`
 *     ⇒ 主写入路径遇同一模型就整轮失败。全链都空 ⇒ 抛 `empty-response`（带各模型摘要）。
 *   - 真失败保留原语义：模型不可用（429/配额/下架/鉴权）继续降级，偶发失败直接停。
 *   - 降级链 `getFallbackModels` 与安全网同口径：`lib/index.js` 传 `snapshot.fallbackModels`（现读）。
 *   触发/节流/哈希去重/arm 逻辑**未改**。
 */

import { createHash } from 'node:crypto'
import { extractFactsFromMessages } from './extract.js'
import { upsertMemories } from './upsert.js'
import { makeFactLlmCall, DEFAULT_FACT_MAX_TOKENS, DEFAULT_FACT_REASONING_EFFORT } from './llm-call.js'
import { isRootAgent } from '../agent-utils.js'
import { isPhaseAgent } from '../phase-detect.js'
import { log } from '../log.js'

/** 插件投递的触发消息前缀（见 proactive/llm.js）——不是用户说的话 */
const PLUGIN_PREFIXES = ['【主动开口】', '【助手主动搭讪】']

/** 消息文本（只取 text 块） */
function messageText(message) {
  const content = message?.content
  if (!Array.isArray(content)) return ''
  return content
    .filter((b) => b?.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n')
    .trim()
}

/**
 * 这条 user 消息是不是真人发言？
 * 真人消息 source.kind === 'user'（phase-detect.js 实测口径）；
 * 其余显式 kind（schedule / time-context / manas-proactive …）都是系统/插件注入。
 * kind 缺失（旧 Host）⇒ 启发式：有文本且不是插件触发前缀。
 */
function isHumanUserMessage(m) {
  if (!m || m.role !== 'user') return false
  const text = messageText(m)
  if (!text) return false
  const kind = m?.source?.kind
  if (kind === 'user') return true
  if (kind) return false
  return !PLUGIN_PREFIXES.some((p) => text.startsWith(p))
}

/**
 * idle 时从 session 读最近历史，补上助手回复（pre-step payload 里没有）。
 * 真实 API：`agent.session.deriveMessages()`（dsh-session Session.deriveMessages，
 * 返回派生 LLM 历史 Message[]，含 user/assistant，冻结共享）。
 * 只收**助手回复 + 真人发言**；其余 user kind（runtime-context / time-context /
 * schedule / manas-proactive …）是系统/插件注入，不进 transcript（防污染、省预算）。
 * 读不到（旧 Host / 异常）⇒ 返回 []，调用方回退到累积的真人消息。
 */
function readHistoryTranscript(agent, maxMessages) {
  let history
  try {
    history = agent?.session?.deriveMessages?.()
  } catch {
    return []
  }
  if (!Array.isArray(history)) return []
  const out = []
  for (const m of history) {
    const text = messageText(m)
    if (!text) continue
    if (m?.role === 'assistant') out.push({ role: 'assistant', text })
    else if (isHumanUserMessage(m)) out.push({ role: 'user', text })
  }
  return out.slice(-maxMessages)
}

const hashOf = (text) => createHash('sha256').update(text ?? '').digest('hex').slice(0, 16)

/**
 * 挂载事件驱动抽取。
 * @param {object} scope - 已 inject ['agents','llm'] 的 cordis scope
 * @param {object} opts
 * @param {() => object|null} opts.getStore - 主 store（写侧，live）
 * @param {string} [opts.logPath]
 * @param {() => boolean} [opts.isEnabled] - extractOnIdle 现读
 * @param {() => ({provider:string,model:string,maxTokens?:number}|null)} [opts.getModel]
 * @param {() => Array<{provider:string,model:string,maxTokens?:number}>} [opts.getFallbackModels]
 *   降级链（**现读**，与安全网同口径：`snapshot.fallbackModels`）。空响应/模型不可用时依次尝试。
 * @param {number} [opts.timeoutMs=30000]
 * @param {number} [opts.maxTokens=DEFAULT_FACT_MAX_TOKENS] - 输出预算**下限**（推理模型可自带更大值）
 * @param {string|(()=>string)} [opts.reasoningEffort=DEFAULT_FACT_REASONING_EFFORT] - 思考强度
 *   默认 off 关思考（deepseek-* 路由才传）；传函数则每次调用现读 volatile 配置。
 * @param {number} [opts.maxMessages=10]
 * @param {number} [opts.maxChars=6000]
 */
export function mountFactExtract(scope, opts = {}) {
  const {
    getStore,
    logPath = '',
    isEnabled = () => true,
    getModel = () => null,
    getFallbackModels = () => [],
    timeoutMs = 30000,
    maxTokens = DEFAULT_FACT_MAX_TOKENS,
    reasoningEffort = DEFAULT_FACT_REASONING_EFFORT,
    maxMessages = 10,
    maxChars = 6000,
  } = opts

  /** agentId → { armed, claimed, lastHash, running } */
  const state = new Map()
  const stateOf = (agent) => {
    const id = agent?.id ?? 'unknown'
    let st = state.get(id)
    if (!st) {
      st = { armed: false, claimed: [], lastHash: null, running: false }
      state.set(id, st)
    }
    return st
  }
  const isTarget = (agent) => agent && isRootAgent(agent, scope) && !isPhaseAgent(agent, scope)

  // ── 捕获：pre-step 跨 step 累积本批真人消息；本批含真人发言才武装 ──────────
  // payload.messages = 本 step 新 claim 的 inbox 消息（无历史/无助手）；空批不清空。
  scope.on('agent/pre-step', async (payload, next) => {
    const decision = typeof next === 'function' ? await next() : undefined
    try {
      if (!isEnabled()) return decision
      const agent = payload?.agent
      if (!isTarget(agent)) return decision
      const st = stateOf(agent)

      // step 每轮重置 1 ⇒ step===1 是轮边界：清上一轮累积与武装。
      if (payload?.step === 1) {
        st.claimed = []
        st.armed = false
      }
      // 武装判据 = 本批含真人消息（source.kind==='user'）。空批（step≥2 无 steering）
      // 既不清空累积、也不改武装 ⇒ 多 step 轮不会把 transcript 刷空。
      const messages = Array.isArray(payload.messages) ? payload.messages : []
      for (const m of messages) {
        if (!isHumanUserMessage(m)) continue
        st.armed = true
        st.claimed.push({ role: 'user', text: messageText(m) })
      }
      if (st.claimed.length > maxMessages) st.claimed = st.claimed.slice(-maxMessages)
    } catch (err) {
      log(logPath, 'error', { where: 'fact-extract-pre-step', message: String(err?.message ?? err) })
    }
    return decision
  }, { prepend: true })

  // ── 触发：idle（一轮结束）⇒ 抽一次 → upsert 入库 ──────────────
  scope.on('agent/status', async (payload) => {
    try {
      if (payload?.status !== 'idle') return
      if (!isEnabled()) return
      const agent = payload?.agent
      if (!isTarget(agent)) return
      const st = state.get(agent.id)
      if (!st?.armed || st.running) return
      st.armed = false
      const claimed = st.claimed
      st.claimed = []

      // 助手回复/完整历史不在 pre-step payload ⇒ idle 时从 session 读最近历史。
      let transcript = readHistoryTranscript(agent, maxMessages)
      // 读不到历史（旧 Host/异常）⇒ 回退到本轮累积的真人消息（仍 best-effort）。
      if (!transcript.length) transcript = claimed.slice(-maxMessages)
      if (!transcript.length) return

      const joined = transcript.map((m) => `[${m.role}] ${m.text}`).join('\n')
      const hash = hashOf(joined)
      if (st.lastHash === hash) {
        log(logPath, 'fact-extract-skip', { agentId: agent.id, reason: 'duplicate-input' })
        return
      }

      st.running = true
      void (async () => {
        const started = Date.now()
        try {
          const store = getStore()
          if (!store) {
            log(logPath, 'fact-extract-skip', { agentId: agent.id, reason: 'no-store' })
            return
          }
          const sourceRef = `session/${agent.id}`
          // LLM 调用与每日安全网**共用** makeFactLlmCall（2026-11-28 收尾）：
          // 预算下限 4000、空响应继续降级、全空抛 empty-response、降级链现读。
          // 旧内联循环（`model.maxTokens ?? 800` + 空文本 break）会饿死推理模型正文、
          // 且主写入路径遇同一模型就整轮失败 ⇒ 已删除。
          const llmCall = makeFactLlmCall(scope, {
            getModel,
            getFallbackModels,
            timeoutMs,
            maxTokens,
            reasoningEffort,
            // 诊断：哪个模型空响应（reasoning-only 与否）也落活日志，便于确认降级原因
            log: (event, data) => log(logPath, event, data),
            label: 'idle-extract llm failed',
          })
          const { memories, rejected } = await extractFactsFromMessages(transcript, llmCall, {
            sourceRef, maxMessages, maxChars,
          })
          st.lastHash = hash
          if (!memories.length) {
            log(logPath, 'fact-extract-empty', { agentId: agent.id, rejected: rejected.length, ms: Date.now() - started })
            return
          }
          // 幂等入库：同值跳过、新值作废旧值（upsert 内部走 store.insert/supersede）
          const r = upsertMemories(store, memories)
          log(logPath, 'fact-extract-done', {
            agentId: agent.id, sourceRef,
            extracted: memories.length, rejected: rejected.length,
            inserted: r.inserted, superseded: r.superseded, skipped: r.skipped,
            ms: Date.now() - started,
          })
        } catch (err) {
          log(logPath, 'error', { where: 'fact-extract', agentId: agent.id, message: String(err?.message ?? err) })
        } finally {
          st.running = false
        }
      })()
    } catch (err) {
      log(logPath, 'error', { where: 'fact-extract-idle', message: String(err?.message ?? err) })
    }
  })

  scope.on('agent/disposed', (payload) => {
    const id = payload?.agent?.id
    if (id) state.delete(id)
  })

  log(logPath, 'fact-extract-mount', { trigger: 'agent/status idle', throttle: 'per-turn + hash-dedupe', history: 'session.deriveMessages' })
}