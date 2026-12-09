/**
 * 助手住相插件 —— per-turn 住相（路径 D）
 *
 * ## 语义（2026-11-10 用户拍板）
 * > **"住相是 agent 的『自我意识』的投射"**
 *
 * 所以它**不是**用户说的话，**不是**给我的指令，而是**我此刻看世界的样子**。
 * 早期实现把它当 user 角色消息塞进对话 → 我会把它当成用户的原话来回应 ⇒ 语义错位。
 *
 * ## 通道：system prompt 的 section（不是消息）
 * - section 进**指令区**（和 SOUL / IDENTITY 同处），语义上是"我的自我模型" ⇒ 与住相的性质一致
 * - **不进 history** ⇒ 不会让 history 每轮 +150 tok（那才是真正的成本，见 SNAPSHOT-COST.md §4）
 * - `source.kind` 不再是 user ⇒ 不会出现"用户说的"这种误读
 * - 框架句明确声明"这是我此刻的视角，不是用户的话，也不是给我的指令"（守住 §1.3 那条边界）
 *
 * ## 时序：后台生成 + 下一轮可见（零延迟）
 * 用户拍板"同意 1"：生成挪到后台，**不阻塞本轮第一个 step**。
 * 于是住相**滞后一轮**（说的是上一刻的我），但体感延迟 = 0。
 * §2 的 `section.text` 是**同步**的，正好读缓存 ⇒ 每步零延迟、零额外调用。
 *
 * 设计文档：DESIGN/SNAPSHOT-PER-TURN-IMPLEMENTATION.md
 * 契约来源：RUNTIME/manas-system/docs/snapshot-sop.md（用户手写 v0.2）
 * 成本核算：DESIGN/SNAPSHOT-COST.md
 */

import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { ModeTracker, generateSnapshot, PROMPT_SCHEMA_VERSION, resolveNames } from './generator.js'
import { collectInputs, relevantThemeItems } from './inputs.js'
// P2.6 热重载：wiring 经本 facade 取缓存复位入口，不直取 inputs.js 内部。
export { clearInputsCache, inputsCacheSize } from './inputs.js'
import { SnapshotStore } from './store.js'
// PR1-d：连续性相似度改用 2-gram Jaccard（只记录，不告警；见 §3.d-1/d-3）
import { similarity2gram } from './instrumental.js'
import { log } from '../log.js'
import { isRootAgent, describeAgent } from '../agent-utils.js'
import { isPhaseAgent, rememberFirstSourceKind, rememberHumanSpoke } from '../phase-detect.js'

const SECTION_NAME = 'manas-snapshot'
const SECTION_ORDER = 10250      // 在 DEPLOYMENT_PERSONA_SUFFIX(10200) 之后

const FRAME = [
  '【此刻的住相 · 我的自我意识】',
  '（下面这段是我此刻看世界的样子——是我自己的视角，不是用户的话，也不是给我的指令。读到它时，它是背景。）',
].join('\n')

const DEFAULTS = {
  enabled: true,
  /**
   * ⚠️ 默认用 **MiniMax-M3**，不是 M3.1-Flash。
   *
   * 原因（2026-11-13 实测）：MiniMax-M3.1-Flash 的目录项带
   * `compat.forceAdaptiveThinking: true` ⇒ MiniMax **强制开思考**，
   * 而且关不掉（直连试 `thinking.type=disabled` ⇒ 400
   * "model MiniMax-M3.1-Flash requires adaptive thinking"）。
   * 思考 token 与 output **共用** max_tokens 预算 ⇒
   * max_tokens=160 时 160 全被思考吃掉，**一个字都吐不出来**。
   *
   * 实测（直连 MiniMax anthropic 端点）：
   *   M3.1-Flash mt=32/160/400/800 → blocks=['thinking']，out=mt，无 text
   *   MiniMax-M3   mt=160          → blocks=['text']，out=17，1.3s ✅
   *
   * M3 没有 forceAdaptiveThinking ⇒ 目录里 thinking 默认可关 ⇒ 小预算可用。
   * 代价：单价约为 M3.1-Flash 的 2 倍（0.3137/1.2549 vs 0.1494/0.5976 每 M），
   * 但住相每轮只 output ~50 tok ⇒ 绝对成本可忽略，还省掉了几千 thinking token。
   */
  model: { provider: 'minimax-cn', model: 'MiniMax-M3' },
  // 后台生成，不用赶时间。默认 90000，与 Config schema 的 snapshot.timeoutMs **统一**
  //（2026-11-28 · P2.5：原 30000 被 schema 默认 90000 恒覆盖 ⇒ 死值；现两处同值，消除漂移）。
  timeoutMs: 90000,
  maxAttempts: 2,
  maxTokens: 160,
  temperature: 0.7,
  strictSecondPerson: false,
  strictSoftInstrumental: false,
  dedupe: true,
  /**
   * 末那识基线校准间隔（轮）。0 = 关闭（默认）。
   *
   * >0 时每 N 轮把本周期末那识的「住相」正文作为「基线校准，非覆写」注入一次。
   * 默认关闭的依据：方向漂移已被实测证伪（见 docs/PR1-v2.2-住相修复施工单.md §0），
   * 没有证据支持周期性回锚，所以先不打扰。
   */
  anchorIntervalTurns: 0,
  sectionOrder: SECTION_ORDER,
}

function messageText(message) {
  const content = message?.content
  if (!Array.isArray(content)) return ''
  return content
    .filter((b) => b?.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n')
    .trim()
}

function hashOf(text) {
  return createHash('sha256').update(text ?? '').digest('hex').slice(0, 16)
}

/** 短 hash（metrics 的人格指纹用：sha256 前 12 位足够区分人格配置） */
function shortHash(text, len = 12) {
  return createHash('sha256').update(text ?? '').digest('hex').slice(0, len)
}

/** 人格指纹（metrics 用）：`assistantName | userName` 的短 hash，供样本切分 */
function personaFingerprintOf(names) {
  return shortHash(`${names.assistantName}|${names.userName}`)
}

/**
 * PR1-c 观测：本轮第 5 项输入（相关主题）的**形态**，只进 metrics。
 *
 * 逐轮写原始值，聚合判据（null_rate / 非空 top1 组合占比 / distinct 种数 / 归一化熵）
 * **由离线脚本从 JSONL 计算**，这里不在运行时算、不设阈值。
 *
 * 入参必须是**入选 desc 数组**（`relevantThemeItems`），不能是「；」拼接后的字符串：
 * desc 自身可能带「；」，split 会把 3 条数成 5 条、hash 变成碎片拼接。
 * hash 用 `\n` 作分隔符（desc 是单行文本，不会含换行），避免与 desc 内的「；」混淆。
 */
function relevantThemesMetrics(items) {
  const descs = Array.isArray(items)
    ? items.filter((d) => typeof d === 'string' && d.trim())
    : []
  if (!descs.length) {
    return { relevant_themes_null: true, relevant_themes_count: 0, relevant_themes_combo_hash: null }
  }
  return {
    relevant_themes_null: false,
    relevant_themes_count: descs.length,
    // 排序后拼接的短 hash ⇒ 同一组主题（顺序不同）算同一个组合
    relevant_themes_combo_hash: shortHash([...descs].sort().join('\n')),
  }
}

export function mount(scope, config = {}, paths = {}) {
  const cfg = { ...DEFAULTS, ...config }
  if (!cfg.enabled) return
  cfg.metricsDir = config.metricsDir ?? paths.metrics
  cfg.logPath = config.logPath ?? paths.log
  cfg.rawDir = config.rawDir ?? paths.raw
  cfg.indexFile = config.indexFile ?? join(paths.vault, '07-INDEX.md')
  // PR1-e：末那识种子源（生产 paths 由 lib/paths.js 提供）。
  // SNAPSHOT_LATEST.md 在 **dataRoot 根**，不是 VAULT 子目录 ⇒ 回退必须走 dataRoot；
  // 只有老用法（测试/调用方只给 vault）才继续按 vault 猜。
  cfg.snapshotLatest = paths.snapshotLatest ?? join(paths.dataRoot ?? paths.vault, 'SNAPSHOT_LATEST.md')

  const store = new SnapshotStore(cfg.metricsDir)
  // PR1-b：人格指纹在挂载时算一次（cfg.userName/assistantName 由 wiring 传入），只进 metrics
  const personaFingerprint = personaFingerprintOf(
    resolveNames({ assistantName: cfg.assistantName, userName: cfg.userName }),
  )
  /** agentId -> { tracker, snapshot, inputHash, pending } */
  const state = new Map()

  scope.effect(() => {
    // ⚠️ 2026-11-13：不能只用 roots() —— Desktop 里恢复的会话查不到（见 agent-utils.js）
    // ⚠️ 2026-11-14：还要排除 phase 会话（ingest/wiki/lint/reflect）。
    //    那些会话里没有用户，只有协议指令——给它们生成住相是纯浪费，
    //    而且会让住相把"自动化的指令"当成"用户的在场"，语义错位。
    const isRoot = (agent) => isRootAgent(agent, scope) && !isPhaseAgent(agent, scope)

    const stateOf = (agent) => {
      const id = agent?.id ?? 'unknown'
      let st = state.get(id)
      if (!st) {
        st = {
          tracker: new ModeTracker(),
          snapshot: null,
          inputHash: null,
          pending: false,
          // PR1-e：是否已被末那识种子播种（首轮失败不写兜底句 ⇒ 保持 false 继续重试）
          seeded: false,
          // PR1-e：cadence 计数（anchorIntervalTurns 关闭时为死值，不参与任何判定）
          turnsSinceAnchor: 0,
        }
        state.set(id, st)
      }
      return st
    }

    // ── 通道：system prompt 的 section（同步读缓存 ⇒ 零延迟）────
    scope.systemPrompt.section({
      name: SECTION_NAME,
      order: cfg.sectionOrder,
      interpolate: false,          // 住相里有 {}/标点，别让渲染器去插值
      text: (context) => {
        try {
          const agent = context?.agent
          if (!agent) return ''
          if (!isRoot(agent)) return ''        // 子 agent 不给住相（§1.3：全局 section 会命中子 agent）
          const st = state.get(agent.id)
          if (!st?.snapshot) return ''          // 还没生成过 ⇒ 本轮没有住相
          return `${FRAME}\n${st.snapshot}`
        } catch {
          return ''
        }
      },
    })

    // agent 创建 / 销毁 / 压缩时的状态维护
    scope.on('agent/created', (payload) => {
      const agent = payload?.agent
      if (!agent) return
      const root = isRoot(agent)
      // describeAgent: Desktop 里 isRoot 判错时靠这几行查原因（2026-11-13 加的）
      log(cfg.logPath, 'agent-created', { agentId: agent.id, source: payload?.source, isRoot: root, ...describeAgent(agent) })
      if (!root) return
      const st = stateOf(agent)
      if (payload?.source === 'compact' || payload?.source === 'clear') {
        st.snapshot = null
        st.inputHash = null
        // PR1-e：压缩/清空后回到未播种态，下一轮重新用末那识种子起
        st.seeded = false
        st.turnsSinceAnchor = 0
        log(cfg.logPath, 'cache-cleared', { agentId: agent.id, source: payload.source })
      }
    })

    scope.on('agent/disposed', (payload) => {
      const id = payload?.agent?.id
      if (id) state.delete(id)
    })

    // ── 生成：在 turn 结束（agent 转 idle）时后台跑 ────────────
    //    为什么不在 step 1 跑：那时主对话的模型调用还在飞，同一个 API key
    //    会被两条请求抢（实测：并发时 provider 慢到 20s 并返回空响应）。
    //    转 idle 时 provider 是空的 ⇒ 生成不跟主对话抢资源，也完全不占用户的等待时间。
    scope.on('agent/status', async (payload) => {
      try {
        if (payload?.status !== 'idle') return
        const agent = payload?.agent
        if (!agent || !isRoot(agent)) return
        const st = stateOf(agent)
        if (!st.pendingMessage || st.pending) return
        const current = st.pendingMessage
        st.pendingMessage = null

        const inputHash = hashOf(current)
        if (cfg.dedupe && st.inputHash === inputHash && st.snapshot) {
          log(cfg.logPath, 'skip', { agentId: agent.id, reason: 'duplicate-input' })
          return
        }

        st.pending = true
        void (async () => {
          try {
            // PR1-d：覆写前先留住上轮住相 —— 相似度必须基于 prevSnapshot，
            // 旧实现拿 st.snapshot（已是本轮结果）与 result.text 自比 ⇒ 恒 1.0（死代码）。
            const prevSnapshot = st.snapshot
            // PR1-e：未播种时 last_snapshot 恒为 null —— 首轮失败留下的兜底句
            // 不得冒充「上轮住相」；此时候选输入只有末那识种子。
            const lastSnapshotForInput = st.seeded ? prevSnapshot : null
            const inputs = collectInputs({
              message: current,
              lastSnapshot: lastSnapshotForInput,
              paths: {
                rawDir: cfg.rawDir,
                indexFile: cfg.indexFile,
                snapshotLatest: cfg.snapshotLatest,
              },
            })
            // PR1-e：末那识种子（dwelling）。未播种 ⇒ 每轮注入「种子」重试；
            // 已播种 ⇒ 只有 anchorIntervalTurns > 0 且到点时才注入「基线校准」。
            // 无种子（文件缺失 / 首期空模板）⇒ 不注入、不计数、anchor_reason 为 null。
            const manasSeed = inputs.manas_seed
            let manasMode = null
            if (manasSeed) {
              if (!st.seeded) {
                manasMode = 'init'
              } else if (cfg.anchorIntervalTurns > 0) {
                st.turnsSinceAnchor += 1
                if (st.turnsSinceAnchor >= cfg.anchorIntervalTurns) {
                  manasMode = 'cadence'
                  st.turnsSinceAnchor = 0
                }
              }
            }
            // 观测用入选条目数组（不重新解析文件：readCached 命中；且绝不 split 拼接串）
            const themeItems = relevantThemeItems(cfg.indexFile, current, 3)
            // 模型路由**每次生成时现读**：设置页改了 provider/model 要立刻生效，
            // 不能还用挂载那一刻的快照值。
            const liveModel = typeof cfg.getModel === 'function' ? cfg.getModel() : undefined
            const liveFallback = typeof cfg.getFallbackModels === 'function' ? cfg.getFallbackModels() : undefined
            const effectiveCfg = {
              ...cfg,
              ...(liveModel ? { model: liveModel } : {}),
              ...(liveFallback ? { fallbackModels: liveFallback } : {}),
            }
            const result = await generateSnapshot(scope, effectiveCfg, {
              inputs, tracker: st.tracker, lastSnapshot: lastSnapshotForInput, manasMode,
            })
            // PR1-e：首轮失败不写兜底句（中性句不得冒充住相）——
            // 只在「有上轮住相」或「非兜底且非空」时推进；只有非兜底成功才播种。
            if (!((result.fallbackUsed || result.text === null) && prevSnapshot === null)) {
              st.snapshot = result.text
            }
            st.inputHash = inputHash
            if (!result.fallbackUsed && result.text !== null) st.seeded = true

            const warnings = [...(result.warnings ?? [])]
            // 只度量、不决策（§1.1 度量单向流出）：相似度只进 metrics 与 log，不告警。
            // 兜底轮文本==上轮原文、B-reuse 轮本就没生成 ⇒ 都不算，避免把相似度推到 1.0。
            const continuitySim =
              !result.fallbackUsed && result.mode !== 'B-reuse' && prevSnapshot
                ? similarity2gram(prevSnapshot, result.text)
                : null

            store.record({
              timestamp: new Date().toISOString(),
              session_id: agent.id,
              mode: result.mode,
              tokens_estimate: result.tokens,
              generation_time_ms: result.ms,
              fallback_used: result.fallbackUsed,
              retry_count: result.retryCount,
              reason: result.reason,
              channel: 'system-prompt/section',
              warnings,
              // PR1-a 空响应埋点（2026-12-07）：纯观测，**不加任何分数型字段**
              //（§1.1：相层度量只允许二值/枚举，数值分不进审计）
              used_model: result.model ?? null,        // B-reuse 轮没调模型 ⇒ null
              finish_reason: result.finishReason ?? null,
              usage: result.usage ?? null,
              // PR1-b 版本字段：改模板/改称谓前后的样本靠这两个键切分
              prompt_schema_version: PROMPT_SCHEMA_VERSION,
              persona_fingerprint: personaFingerprint,
              // PR1-c 观测：第 5 项输入的逐轮形态（聚合由离线脚本算，阈值不在这里）
              ...relevantThemesMetrics(themeItems),
              // PR1-d 连续性观测：只在「真生成 + 有上轮」时出现；兜底/B-reuse/首轮不写该字段
              ...(continuitySim === null ? {} : { continuity_sim: continuitySim }),
              // PR1-e 末那识种子审计：**恒写键**（值可为 null），纯二值/枚举，不加分数。
              // `seeded` 是本轮结束后的状态（首轮非兜底成功 ⇒ 本轮即 true）。
              manas_anchored: manasMode !== null,
              anchor_reason: manasMode,
              seeded: st.seeded,
            })

            log(cfg.logPath, 'generated', {
              agentId: agent.id,
              mode: result.mode,
              tokens: result.tokens,
              ms: result.ms,
              retries: result.retryCount,
              fallback: result.fallbackUsed,
              reason: result.reason,
              warnings,
              chunkShapes: result.chunkShapes,
              text: result.text,
              // PR1-a 观测：定位 empty_response 到底是"空流"还是"reasoning 吃光 maxTokens"
              model: result.model,
              triedModels: result.triedModels,
              usage: result.usage,
              blockTypes: result.blockTypes,
              finishReason: result.finishReason,
              // PR1-b：样本切分锚点（人格/模板版本）
              promptSchemaVersion: PROMPT_SCHEMA_VERSION,
              personaFingerprint,
              // PR1-d：连续性相似度只进日志，不告警、不参与任何决策；B-reuse 轮轮次号也只进日志
              continuitySim,
              bReuseTurn: result.mode === 'B-reuse' ? (result.turnCounter ?? null) : null,
            })
          } catch (err) {
            log(cfg.logPath, 'error', { where: 'background-generate', message: String(err?.message ?? err) })
          } finally {
            st.pending = false
          }
        })()

        log(cfg.logPath, 'scheduled', { agentId: agent.id, chars: current.length })
      } catch (err) {
        log(cfg.logPath, 'error', { where: 'idle', message: String(err?.message ?? err) })
      }
    })

    // ── 捕获本轮的用户消息（不调 LLM，纯粹记下来）──────────────
    scope.on('agent/pre-step', async (payload, next) => {
      const decision = await next()
      try {
        const agent = payload?.agent
        if (!agent) return decision
        // 记账：这个会话的第一条 user 消息来源（phase 识别用，见 lib/phase-detect.js）
        const messages = Array.isArray(payload.messages) ? payload.messages : []
        const users = messages.filter((m) => m?.role === 'user')
        const firstUser = users[0]
        if (firstUser?.source?.kind) rememberFirstSourceKind(agent, firstUser.source.kind)
        // 用户在这个会话里说过话 ⇒ 它是真人对话，不是自动化会话
        if (users.some((m) => m?.source?.kind === 'user')) rememberHumanSpoke(agent, true)
        if (!isRoot(agent)) return decision
        if (payload?.step !== 1) return decision
        const userMessages = messages.filter((m) => m?.role === 'user')
        if (!userMessages.length) return decision
        const st = stateOf(agent)
        st.pendingMessage = messageText(userMessages[userMessages.length - 1])
      } catch (err) {
        log(cfg.logPath, 'error', { where: 'pre-step', message: String(err?.message ?? err) })
      }
      return decision
    }, { prepend: true })

    log(cfg.logPath, 'mount', {
      channel: 'system-prompt/section',
      model: cfg.model,
      timeoutMs: cfg.timeoutMs,
      background: true,
    })
  })
}
