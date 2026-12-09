/**
 * **Phase 服务** —— 让四个自动化 phase 静默运行，且可审计。
 *
 * ## 为什么要重做（2026-11-18 用户的两次质疑）
 *
 * > "自动化任务 需要审批就很怪，需要开启会话运行也很怪，有没有别的静默运行办法"
 *
 * 原来用 DSH 的 `schedule` 服务，`target: 'new'` ⇒ **每次触发开一个新会话**：
 * - 要权限 ⇒ 无人值守时卡在审批弹窗（用户 19:28 才发现）
 * - 会话列表被污染 ⇒ 界面上多出四个"没人说过话的会话"
 * - **DSH 桌面不开，schedule 服务就不存在** ⇒ 所有自动化静默停摆
 *
 * ## 现在怎么做
 *
 * 插件**自己带调度器**，跑在 `ctx.jobs`（DSH 原生后台任务注册表）里：
 *
 * ```
 * 插件 mount
 *   └─ ctx.inject(['jobs']) → 每分钟检查一次
 *        └─ 到期 → ctx.jobs.start({ kind:'doubao-phase', label:'助手·Daily Ingest', run })
 *             └─ run 里 spawn `dsh --profile headless --approval-policy never <task>`
 *                  └─ stdout/stderr 全量转进 job 的输出环
 *                  └─ 退出后写审计记录
 * ```
 *
 * ## 为什么是 headless 子进程，不是进程内跑 agent
 *
 * 进程内跑 agent 需要 session / context / tools / prompt 组装 —— 等于重造
 * DSH 核心。而 `dsh --profile headless` 是**官方的一次性 agent 入口**
 * （"no Host, HTTP, or browser layer"），行为跟会话里一致。
 *
 * 子进程还有个好处：**崩溃隔离**。phase 跑挂了不影响主进程，退出码就是审计证据。
 *
 * ## 可审计（用户明确要求）
 *
 * 四层：
 * 1. **DSH 的 Jobs 面板** —— 实时看"助手·Daily Ingest 正在跑 / 成功 / 失败"
 * 2. **`phase-runs.json`** —— 历史记录（时间/耗时/退出码/结果摘要），可 git diff
 * 3. **`phase-logs/<phase>-<date>.ndjson`** —— 完整输出流，出事能逐行复盘
 * 4. **`phase-logs/<phase>-<date>.task.txt`** —— spawn 前落盘的**任务正文**
 *    （2026-11-28 加）：F1/F2 那种"投递的文本被截断/路径错指"的故障，
 *    只有正文留档才能复盘。
 *
 * **时间基（item7 · 2026-11-28）**：`<date>` = **宿主本地日**（与 cron/08-LOGS/RAW 对齐）；
 * NDJSON 内 `at` 仍是 UTC 瞬时（机器口径），另带 `localDate` 字段。`phase-runs.at` /
 * `phase-state.lastRunAt` 一律 UTC `Z`。详见 core/time.js 的两条规矩。
 * ⚠️ 切换日 2026-11-28 之前的历史 phase-logs 文件名是 UTC 日期，之后的本地日（见 docs/plugin-phases.md）。
 *
 * ## 静默（用户明确要求）
 *
 * - **不开会话** ⇒ 会话列表干净
 * - **不弹审批** ⇒ `--approval-policy never`
 * - **不打断对话** ⇒ 全程在 job 里跑，不碰任何 agent 的 turn
 *
 * ## 跟 DSH 生态的关系
 *
 * - 用 `ctx.jobs`（DSH 原生服务），不自己起 server、不装额外插件
 * - 插件启用即启动、禁用即停 —— 生命周期跟着 `ctx.effect()`
 * - 全部代码在这个包里 ⇒ 可 git、可开源、换机器能用
 */

import { spawn } from 'node:child_process'
import {
  existsSync, mkdirSync, appendFileSync, readFileSync, writeFileSync, unlinkSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { log } from '../log.js'
import { recordRun } from './audit.js'
import { normalizeAfterPhase } from './normalize.js'
import { duePhases, markRan, markFailed } from './schedule.js'
import { readPhases, extractPrompt } from '../memory-system.js'
import { expand } from '../placeholders.js'
import { localDate, hostTz } from '../core/time.js'

/** 检查间隔：一分钟一次（cron 的最小粒度就是分钟） */
const TICK_MS = 60_000

/** stderr 尾部环缓冲长度（2026-11-28 · F6：失败时 error 记 stderr 尾部，不再恒 null） */
const STDERR_TAIL_CHARS = 500
/** 全输出尾部缓冲长度（跳过标记检测用；标记在收尾报告里，2000 字符足够覆盖） */
const OUT_TAIL_CHARS = 2000

/**
 * C2 宿主内 phase 路由表（2026-11-29 扩到 ingest/reflect）。
 *
 * 每个 phase 一对钩子：`enabled`（现读开关，缺省 true）+ `run`（宿主内执行体）。
 * 只有 runner 存在且开关开才走 in-host；否则照原 headless 回退。
 * 用表而不是四段 if：加/删灰度 phase 只动这里，startPhase 逻辑不变。
 */
const IN_HOST_PHASE_HOOKS = {
  lint: { enabled: 'lintInHostEnabled', run: 'runLintInHost' },
  wiki: { enabled: 'wikiInHostEnabled', run: 'runWikiInHost' },
  ingest: { enabled: 'ingestInHostEnabled', run: 'runIngestInHost' },
  reflect: { enabled: 'reflectInHostEnabled', run: 'runReflectInHost' },
}

/**
 * 检测 phase 输出里的**节流跳过标记**（2026-11-28 · F6）。
 *
 * 约定：prompt 规定节流跳过时回 "<Phase> skipped: ..."（首字母大写 phase 名 + skipped），
 * 目前 reflect.md 的节流检查明确定义了 "Reflect skipped: cycle already today /
 * last cycle YYYY-MM-DD"。其它 phase 若采用同款约定，这里自动生效。
 * 只认**干净退出（code===0）**时的标记——崩溃进程顺带打印的字样不算跳过。
 *
 * @param {string} phaseName - phase 名（ingest/wiki/lint/reflect/自定义）
 * @param {string} outputTail - 输出尾部缓冲
 * @returns {boolean}
 */
export function detectSkipped(phaseName, outputTail) {
  const name = String(phaseName ?? '').trim()
  if (!name || !outputTail) return false
  const marker = name.charAt(0).toUpperCase() + name.slice(1)
  const escaped = marker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`\\b${escaped} skipped\\b`, 'i').test(String(outputTail))
}

/**
 * 启动 phase 服务。
 *
 * @param {object} scope - 已注入 jobs 的 cordis scope
 * @param {object} cfg - 配置
 * @param {object} paths - 路径解析结果
 * @param {string} [logPath] - 日志文件路径
 * @param {object} [hooks] - 可选钩子（2026-11-28）
 * @param {() => boolean} [hooks.canWrite] - 锁所有权 gate（P2-2）：返回 false（实例锁 lost/非持有）
 *   ⇒ tick / startPhase 跳过本次调度，不起新 phase。不传 ⇒ 不做所有权检查（兼容旧调用）。
 * @param {(info:{phase:string, code:number}) => Promise<any>} [hooks.onIngestDone]
 *   ingest phase **成功退出（code===0）** 后调用 —— 每日 RAW 事实安全网的**确定性触发点**
 *   （见 lib/memory/safety-net.js）。非阻塞：不 await、失败只记日志。
 * @param {() => boolean} [hooks.lintInHostEnabled] - C2（2026-11-29）：lint 宿主内管线开关现读。
 *   wiring 用 resolveInHost(phases,'lint') 解析（`phases.lintInHost` 覆盖、缺省跟随 `phases.inHost`，W11）。
 *   返回 true 且提供了 runLintInHost ⇒ lint 到期走宿主内代码管线，不 spawn。缺省视为 true。
 * @param {(phase:object, opts:{startedAt:Date, logPath?:string}) => Promise<object>} [hooks.runLintInHost]
 *   宿主内 lint 执行体（见 lib/lint/pipeline.js mountLintInHost）。resolve 且非跳过⇒审计 ok=true+markRan；
 *   resolve 带 skippedRun:true ⇒ 按 reason 区分（M4）：already-today 记成功（幂等）；
 *   vault-missing/missing-paths/disabled/instance-lock-not-owner/already-running 记 skipped:true 且**不刷 lastRunAt**
 *   （照 throttle 口径，否则 duePhases 被跳过骗过、整周不补跑）；reject⇒ok=false+退避。
 *   不提供 ⇒ lint 仍走 headless（回退保留）。
 * @param {() => boolean} [hooks.wikiInHostEnabled] - C2 第二步（2026-11-29）：wiki 宿主内管线开关现读。
 *   wiring 用 resolveInHost(phases,'wiki') 解析（`phases.wikiInHost` 覆盖、缺省跟随 `phases.inHost`，W11）。
 *   返回 true 且提供了 runWikiInHost ⇒ wiki 到期走宿主内代码管线，不 spawn。缺省视为 true。
 * @param {(phase:object, opts:{startedAt:Date, logPath?:string}) => Promise<object>} [hooks.runWikiInHost]
 *   宿主内 wiki 执行体（见 lib/wiki/pipeline.js mountWikiInHost）。跳过口径与 lint **完全一致**（M4）：
 *   already-today 记成功；no-llm/no-candidates/vault-missing/missing-paths/disabled/instance-lock-not-owner/
 *   already-running 记 skipped:true 且不刷 lastRunAt（条件恢复后补跑）；reject⇒ok=false+退避。
 *   不提供 ⇒ wiki 仍走 headless（回退保留）。
 * @param {() => boolean} [hooks.ingestInHostEnabled] - C2 续做（2026-11-29）：ingest 宿主内开关现读。
 *   wiring 用 `resolveInHost(phases,'ingest')` 解析（`phases.ingestInHost` 覆盖、缺省跟随
 *   `phases.inHost`）。返回 true 且提供了 runIngestInHost ⇒ ingest 到期走宿主内管线，不 spawn。
 *   迁移动机：headless ingest 每天会持久化一条会话记录（桌面显示成会话窗口）。
 * @param {(phase:object, opts:{startedAt:Date, logPath?:string}) => Promise<object>} [hooks.runIngestInHost]
 *   宿主内 ingest 执行体（见 lib/ingest/pipeline.js mountIngestInHost）。跳过口径同 M4：
 *   already-today 记成功；empty-corpus/no-session-source/session-read-failed/no-llm/missing-paths/disabled/
 *   instance-lock-not-owner/already-running 记 skipped:true 且不刷 lastRunAt；reject⇒ok=false+退避。
 *   **成功 resolve ⇒ 同样触发 onIngestDone（每日 RAW 事实安全网）**。
 * @param {() => boolean} [hooks.reflectInHostEnabled] - C2 续做（2026-11-29）：reflect 宿主内开关现读。
 *   wiring 用 `resolveInHost(phases,'reflect')` 解析。开 + 有 runner ⇒ 不 spawn。
 * @param {(phase:object, opts:{startedAt:Date, logPath?:string}) => Promise<object>} [hooks.runReflectInHost]
 *   宿主内 reflect 执行体（见 lib/reflect/pipeline.js mountReflectInHost）。跳过口径同 M4：
 *   already-today 记成功；throttle-5d/no-llm/missing-paths/missing-materials/disabled/
 *   instance-lock-not-owner/already-running 记 skipped:true 且不刷 lastRunAt；reject⇒ok=false+退避。
 *   不提供 ⇒ reflect 仍走 headless（回退保留）。
 */
export function mountPhaseService(scope, cfg, paths, logPath, hooks = {}) {
  // ── phase 从 **REGISTRY.json** 读（2026-11-18）────────────────
  //
  // REGISTRY 已经是"schedule 调度的唯一真相源"（见 RUNTIME/manas-system/REGISTRY.json
  // 的 notes）。它本来就写着 4 个 phase 的 phase / cron / promptFile ⇒
  // **复用它，不另立一份配置**。
  //
  // ⇒ 加/改 phase 只改 REGISTRY；插件配置里只有"开关 + 路径"。
  //    这也正好满足用户要的"模块化、git、开源复用"。
  let phases = []
  try {
    phases = readPhases(paths.registry).map((p) => ({
      ...p,
      title: expand(String(p.title ?? ''), {
        pkg: paths.root,
        data: paths.dataRoot,
        user: cfg.userName ?? '用户',
        assistant: cfg.assistantName ?? '助手',
      }),
    }))
  } catch (err) {
    log(logPath, 'error', { where: 'phase-registry', message: String(err?.message ?? err) })
  }
  // 配置里的 list 可以**追加/覆盖**（给开源用户自定义用）
  for (const p of cfg.list ?? []) {
    const idx = phases.findIndex((x) => x.phase === p.phase)
    if (idx >= 0) phases[idx] = { ...phases[idx], ...p }
    else phases.push(p)
  }
  if (!phases.length) {
    log(logPath, 'phase-service-skip', { reason: 'no phases in registry or config', registry: paths.registry })
    return () => {}
  }

  // ── 时间基声明（item7 · 结构审计 §6）──────────────────────────────
  // cron 触发按各 phase 的 time_zone 墙钟判定（core/time.js Intl 换算）；
  // 人类日历产物（phase-logs 文件名 / NDJSON.localDate / {TODAY}）按宿主本地。
  // 宿主 TZ 与某 phase 的 time_zone 不一致 ⇒ 记 warning：触发时刻仍按 time_zone 正确，
  // 但文件名/日历命名用宿主本地，二者跨 TZ 时可能差一天（复盘时须知）。
  const hostTzName = hostTz()
  log(logPath, 'phase-timebase', {
    hostTz: hostTzName,
    rule: '机器瞬时=UTC Z；人类日历产物=宿主本地+偏移；cron 按 phase.time_zone 墙钟判定',
    phases: phases.map((p) => ({ phase: p.phase, cron: p.cron, time_zone: p.time_zone ?? null })),
  })
  for (const p of phases) {
    if (p.time_zone && p.time_zone !== hostTzName) {
      log(logPath, 'phase-tz-mismatch', {
        phase: p.phase,
        time_zone: p.time_zone,
        hostTz: hostTzName,
        note: 'cron 按 phase.time_zone 判定（与宿主 TZ 不同）；phase-logs 文件名/日历仍按宿主本地，跨 TZ 复盘可能差一天',
      })
    }
  }

  /** 正在跑的 phase（同一个 phase 不并发） */
  const running = new Set()
  /**
   * in-host phase 连续跳过原因去重（M4）：同一 phase 同一 reason 只记一条审计，
   * 防"跳过不刷 lastRunAt ⇒ 每拍都 due ⇒ 每分钟刷屏"（照 throttle 防刷屏口径）。
   * 真跑成/失败后清除 ⇒ 条件反复（vault 丢了又建）仍留痕。进程内记忆， remount 重置。
   */
  const lastSkipReason = new Map()
  /** 取消函数（dispose 时用来停掉在途 job） */
  const cancels = new Set()
  /**
   * 一次性定时器（启动首拍 / 跑完续拍）登记（2026-11-28 · P2.6 热重载正确性）。
   * 原来这两处 setTimeout 不在 disposer 里 ⇒ dispose 后仍会 fire tick()，
   * 而 release() 不把 acquired 置 false ⇒ canWrite 闸门拦不住 ⇒ 卸载后仍可能起新 phase。
   * 统一登记，dispose 时清掉；另加 disposed 标志双保险。
   */
  const oneShotTimers = new Set()
  let disposed = false
  const trackOneShot = (t) => { if (t) { oneShotTimers.add(t); t.unref?.() } return t }

  const tick = async () => {
    // dispose 后不再调度（定时器可能已在途，标志兜底）。
    if (disposed) return
    // ── 锁所有权 gate（2026-11-28 · P2-2）─────────────────────────
    // 实例锁 lost/非持有 ⇒ 本次 tick 不起任何新 phase（双调度重复烧 token 最伤）。
    // 只 gate"要不要执行这次调度"，不碰 phase 判定/协议本身。
    if (typeof hooks.canWrite === 'function' && !hooks.canWrite()) {
      log(logPath, 'phase-tick-skipped', { reason: 'instance-lock-not-owner' })
      return
    }
    let due = []
    try {
      due = duePhases(phases, {
        statePath: cfg.statePath,
        now: new Date(),
        // manas cycle 目录（reflect 宿主侧节流判据）；paths 没给 manasData 时为 null（回退 lastRunAt）
        cycleDir: paths.manasData ? join(paths.manasData, 'manas') : null,
        logPath,
      })
    } catch (err) {
      log(logPath, 'error', { where: 'phase-due', message: String(err?.message ?? err) })
      return
    }
    for (const phase of due) {
      // ── **串行**（2026-11-18 加）────────────────────────────
      //
      // 事故：补偿时 4 个 phase **同时** spawn ⇒ 4 个 headless 并发，
      // 各跑 2 分钟、烧 4 份 token，而且我重载插件时全被腰斩。
      // ⇒ 一次只跑一个，跑完再起下一个（done 里会主动再 tick 一次）。
      if (running.size > 0) break
      startPhase(phase)
    }
  }

  /**
   * 起一个 phase。
   *
   * ## 为什么不用 `ctx.jobs`（2026-11-18 实测）
   *
   * `ctx.jobs.start()` 需要 `servesOwner(owner)` 成立，而它要求：
   * > "The global layer holds every controller attached from an unscoped context
   * >  — a host composition's own controls" / 否则看 owner 所在 scope
   * （dsh-jobs-local/lib/index.js:553）
   *
   * ⇒ **controller 由 agent 侧的 `dsh-tool-jobs` 提供**，插件所在的 host scope 没有
   * ⇒ 直接调会抛 "background jobs unavailable: no job controller serves this agent"。
   *
   * ⇒ 插件自己跑（setInterval + spawn），审计栈自己建。
   *    好处：零内部 API 依赖，换 DSH 版本不会坏。
   *    代价：DSH 的 Jobs 面板看不到实时进度（用 phase-runs.json 代替）。
   *
   * @param {object} phase - phase 定义
   */
  function startPhase(phase) {
    if (disposed) return
    // 锁所有权 gate（双保险）：tick 之后、spawn 之前可能刚好 lost ⇒ 再查一次，不起新 phase。
    if (typeof hooks.canWrite === 'function' && !hooks.canWrite()) {
      log(logPath, 'phase-start-skipped', { phase: phase.phase, reason: 'instance-lock-not-owner' })
      return
    }
    // ── C2 宿主内管线（2026-11-29）────────────────────────────────────
    // 开关开 + 提供了 in-host runner ⇒ 该 phase 走宿主内代码管线，**不 spawn 子进程**。
    // 四个 phase（lint/wiki/ingest/reflect）各有**独立开关钩子**（缺省 true），迁移互不牵连；
    // 开关关/无 runner ⇒ 原 headless 回退。也挡住"headless 每次触发落一条会话记录"的问题。
    // 调度/审计/串行/退避全部复用既有机制，只换该 phase 的"执行体"。
    const inHost = inHostRouteOf(phase.phase, hooks)
    if (inHost) {
      startInHostPhase(phase, inHost)
      return
    }
    running.add(phase.phase)
    const startedAt = new Date()
    // 输出尾部环缓冲（F6）：stderr 尾部进失败 error；全输出尾部查跳过标记
    const tails = { stderr: '', out: '' }
    let child
    try {
      child = runHeadless(phase, cfg, paths, (chunk, stream) => appendOutput(phase, startedAt, chunk, stream, tails), { startedAt, logPath })
    } catch (err) {
      running.delete(phase.phase)
      recordRun(cfg.statePath, {
        at: startedAt.toISOString(),
        phase: phase.phase,
        title: phase.title,
        trigger: 'cron',
        durationMs: 0,
        exitCode: -1,
        error: String(err?.message ?? err),
      }, logPath)
      log(logPath, 'error', { where: 'phase-start', phase: phase.phase, message: String(err?.message ?? err) })
      return
    }

    const cancel = () => { try { child.kill() } catch { /* 已经退出 */ } }
    cancels.add(cancel)

    // ── 在途记录（2026-11-18 加）──────────────────────────────
    //
    // **为什么需要**：断电/强杀时 `done()` 根本不会执行 ⇒
    // 审计里**一点痕迹都没有**，事后只能说"它没跑过"，
    // 分不清是"没到点"、"跑了但挂了"、还是"跑到一半断电"。
    //
    // ⇒ 启动时写 `phase-current.json`（正在跑什么、何时开始、pid），
    //   正常结束删掉它；下次 mount 时若还留着 ⇒ **上一次异常终止**，
    //   补一条审计记录（exitCode -1，error='interrupted'）。
    writeCurrent(cfg.statePath, {
      phase: phase.phase,
      title: phase.title,
      startedAt: startedAt.toISOString(),
      pid: child.pid ?? null,
    })

    let settled = false
    const done = (code, error) => {
      if (settled) return
      settled = true
      running.delete(phase.phase)
      cancels.delete(cancel)
      clearCurrent(cfg.statePath)
      const durationMs = Date.now() - startedAt.getTime()
      // ── F6（2026-11-28）：失败不再恒 error=null ──────────────────
      // 与 markFailed 同口径：显式 error（spawn 失败等）优先，否则取 stderr 尾部，
      // 再否则 'exitCode N'。节流跳过（输出含 "<Phase> skipped"）记 skipped:true，
      // 不再伪装成 ok 真跑。
      const skipped = code === 0 && detectSkipped(phase.phase, tails.out)
      const errText = error ?? (code !== 0 ? (tails.stderr.trim() || `exitCode ${code}`) : null)
      const run = {
        at: startedAt.toISOString(),
        phase: phase.phase,
        title: phase.title,
        trigger: 'cron',
        durationMs,
        exitCode: code,
        error: errText,
        // 审计要点：**跑了 ≠ 跑成了**。退出码是最硬的证据。
        ok: code === 0,
        ...(skipped ? { skipped: true } : {}),
      }
      recordRun(cfg.statePath, run, logPath)
      if (code === 0) {
        markRan(cfg.statePath, phase.phase, startedAt)
        // ── 收尾归一（2026-11-18）──────────────────────────────
        //
        // **幂等的代码级保证**：phase 的写入是 LLM 在写，
        // prompt 里说"别重复"只是请求 ⇒ 这里用纯代码再兜一遍。
        // 见 lib/phases/normalize.js 的说明。
        try {
          const norm = normalizeAfterPhase(paths, logPath)
          if (norm.assertions.removed || norm.logs.removed) {
            log(logPath, 'phase-normalized', {
              phase: phase.phase,
              assertions: norm.assertions.removed,
              logs: norm.logs.removed,
            })
          }
        } catch (err) {
          log(logPath, 'error', { where: 'normalize', message: String(err?.message ?? err) })
        }
        // ── 每日 RAW 事实安全网（2026-11-28 接线）──────────────────
        //
        // ingest 成功 ⇒ 宿主侧**确定性**触发：读 `RAW/conversations/<date>.md`
        // → 聚焦抽取 → 幂等 upsert 入库（lib/memory/safety-net.js）。
        // 这样即使事件驱动 idle 抽取漏了/被关，事实也不会整天不进库。
        //
        // **非阻塞**：不 await（phase 调度串行，不能被补抽拖住）；失败只记日志。
        fireIngestDone(hooks, phase, code, logPath)
      } else {
        // 失败要退避（否则每分钟重试一次，一直烧 token）
        markFailed(cfg.statePath, phase.phase, startedAt, errText ?? `exitCode ${code}`)
      }
      log(logPath, 'phase-done', run)
      // 串行：跑完立刻检查下一个（不等下一分钟）
      trackOneShot(setTimeout(() => { void tick() }, 3_000))
    }

    child.on('exit', (code) => done(code ?? -1))
    child.on('error', (err) => done(-1, String(err?.message ?? err)))
  }

  /**
   * 起一次**宿主内 phase**（C2，2026-11-29）—— 不 spawn 子进程。
   *
   * 与 headless 路径共用：running 串行槽 / phase-current 在途记录 / recordRun 审计 /
   * markRan·markFailed 调度状态 / normalizeAfterPhase 收尾 / 跑完续拍。
   * 区别：执行体是 `runner(phase, {startedAt})`（宿主内代码管线，裸 ctx.llm），
   * 没有子进程退出码 ⇒ 以 runner 的 resolve/reject 定 ok，审计标 `inHost:true`。
   *
   * **跑成 ≠ 跳过（M4）**：runner resolve 带 `skippedRun:true` 时按 reason 区分——
   * - `already-today`：日期级幂等跳过，该 phase 今天确实跑过 ⇒ 记成功（markRan）；
   * - 其余（`no-llm`/`no-candidates`/`vault-missing`/`missing-paths`/`disabled`/
   *   `instance-lock-not-owner`/`already-running`）：
   *   这次**没真跑** ⇒ 审计记 `skipped:true`（照 headless detectSkipped/throttle 口径），
   *   **不刷 lastRunAt**（否则 duePhases 被跳过骗过、整周不补跑）、也不 markFailed
   *   （跳过不是失败，不该退避；条件恢复后下一拍照常补跑）。
   *
   * runner 自身 best-effort（单页失败不中断）；这里再兜一层：reject ⇒ 审计 ok=false + 退避，
   * 绝不冒泡到主对话。resolve 的 summary 进审计 `summary` 字段（可 git diff 复盘）。
   *
   * **看门狗超时（D3）**：in-host 没有子进程退出码，runner 卡住会永久占串行槽；
   * 到 `cfg.inHostTimeoutMs` / `cfg.timeoutMs`（缺省 30 分钟）标 ok=false + 退避 + 清 running。
   *
   * @param {object} phase - phase 定义
   * @param {(phase:object, opts:{startedAt:Date, logPath?:string}) => Promise<object>} runner
   */
  function startInHostPhase(phase, runner) {
    running.add(phase.phase)
    const startedAt = new Date()
    // W9：in-host 执行体跑在**宿主进程**里 ⇒ pid 写 process.pid（而不是 null）。
    // detectInterrupted 靠"pid 还活着 ⇒ 真的还在跑"判断；pid:null 会被当已死亡，
    // HMR 重载/再次 mount 时把仍在跑的 in-host phase 误报成 interrupted。
    writeCurrent(cfg.statePath, {
      phase: phase.phase,
      title: phase.title,
      startedAt: startedAt.toISOString(),
      pid: process.pid,
      inHost: true,
    })
    let settled = false
    /** 看门狗定时器（in-host 没有子进程退出码，只能靠它兜"卡住"） */
    let watchdog = null
    const clearWatchdog = () => { if (watchdog) { clearTimeout(watchdog); watchdog = null } }
    const finish = (ok, summary, error) => {
      if (settled) return
      settled = true
      clearWatchdog()
      lastSkipReason.delete(phase.phase)   // 真跑成/失败 ⇒ 清跳过留痕，下次跳过重新记
      running.delete(phase.phase)
      clearCurrent(cfg.statePath)
      const durationMs = Date.now() - startedAt.getTime()
      const run = {
        at: startedAt.toISOString(),
        phase: phase.phase,
        title: phase.title,
        trigger: 'cron',
        durationMs,
        exitCode: ok ? 0 : -1,
        error: error ?? null,
        ok,
        inHost: true,
        ...(summary && typeof summary === 'object' ? { summary } : {}),
      }
      recordRun(cfg.statePath, run, logPath)
      if (ok) {
        markRan(cfg.statePath, phase.phase, startedAt)
        // 收尾归一（与 headless 同）：断言精确去重 + 08-LOGS 同时间戳去重（幂等代码保证）
        try {
          const norm = normalizeAfterPhase(paths, logPath)
          if (norm.assertions.removed || norm.logs.removed) {
            log(logPath, 'phase-normalized', {
              phase: phase.phase,
              assertions: norm.assertions.removed,
              logs: norm.logs.removed,
            })
          }
        } catch (err) {
          log(logPath, 'error', { where: 'normalize', message: String(err?.message ?? err) })
        }
        // ── 每日 RAW 事实安全网（2026-11-29 · C2 ingest 宿主内等价接线）──
        //
        // headless 路径在 done() 的 code===0 分支触发；in-host 路径没有子进程退出码，
        // 以 runner 成功 resolve 为"ingest 跑成"⇒ 同样确定性触发安全网（读 RAW 补抽入库）。
        // 非阻塞、best-effort（fireIngestDone 内部 Promise.resolve().then）。
        // 跳过（skippedRun）不走这里 ⇒ 没写 RAW 就不抽事实。
        fireIngestDone(hooks, phase, 0, logPath)
      } else {
        markFailed(cfg.statePath, phase.phase, startedAt, error ?? `in-host ${phase.phase} failed`)
      }
      log(logPath, 'phase-done', run)
      trackOneShot(setTimeout(() => { void tick() }, 3_000))
    }
    /**
     * 跳过收尾（M4）：没真跑 ⇒ 审计 skipped:true（throttle 口径：exitCode 0 / ok true
     * 表示"无错误"，skipped 标记区分"没真跑"），**不 markRan / 不 markFailed / 不归一**。
     * 同一 reason 连续跳过只记**一条审计 + 一条 phase-done 日志**（防每分钟刷屏）；不做 3s 续拍
     * （避免"跳过→3s→跳过"热循环），条件是否恢复由下一拍（60s）现查。
     */
    const finishSkipped = (summary, reason) => {
      if (settled) return
      settled = true
      clearWatchdog()
      running.delete(phase.phase)
      clearCurrent(cfg.statePath)
      const durationMs = Date.now() - startedAt.getTime()
      const run = {
        at: startedAt.toISOString(),
        phase: phase.phase,
        title: phase.title,
        trigger: 'cron',
        durationMs,
        exitCode: 0,
        error: null,
        ok: true,
        skipped: true,
        reason,
        inHost: true,
        ...(summary && typeof summary === 'object' ? { summary } : {}),
      }
      // W8：phase-done 日志也放进同一 reason 去重分支（与外审 recordRun 一致）。
      // 跳过不刷 lastRunAt ⇒ 下一拍仍 due；若日志在 if 外，每分钟刷一条 phase-done 把
      // doubao-memory.log 刷屏（且掩盖真正的状态变化）。条件恢复/失败后 map 清除才会再记。
      if (lastSkipReason.get(phase.phase) !== reason) {
        lastSkipReason.set(phase.phase, reason)
        recordRun(cfg.statePath, run, logPath)
        log(logPath, 'phase-done', run)
      }
    }
    // ── 看门狗超时（D3 · 2026-11-29）────────────────────────────────
    //
    // headless 路径有 cfg.timeoutMs 到点 kill 子进程 ⇒ done() 记失败走退避；
    // in-host 没有子进程退出码，runner 卡住（会话读取挂起 / LLM 不返回 / 外部服务不响应）
    // 会永久占着 running 串行槽 ⇒ 四个 phase 全部停摆到重启。
    // ⇒ 到点 abort（不能真 kill 宿主内 promise，但 finish 会清 running + 记失败 + 退避），
    //   下一拍就能起下一个 phase。配置：phases.inHostTimeoutMs（可选）或 phases.timeoutMs。
    const inHostTimeoutMs = Number(cfg.inHostTimeoutMs) > 0
      ? Number(cfg.inHostTimeoutMs)
      : (Number(cfg.timeoutMs) > 0 ? Number(cfg.timeoutMs) : 30 * 60_000)
    watchdog = setTimeout(() => {
      log(logPath, 'phase-timeout', { phase: phase.phase, timeoutMs: inHostTimeoutMs, inHost: true })
      finish(false, null, `in-host timeout（${inHostTimeoutMs}ms 未结束，runner 卡住）`)
    }, inHostTimeoutMs)
    watchdog?.unref?.()
    Promise.resolve()
      .then(() => runner(phase, { startedAt, logPath }))
      .then((summary) => {
        // ── 跑成 ≠ 跳过（M4）：skippedRun 一律不无条件记成功 ──────────
        if (summary && typeof summary === 'object' && summary.skippedRun === true) {
          const reason = String(summary.reason ?? 'unknown')
          // already-today：日期级幂等跳过 ⇒ 该 phase 今天确实跑过，记成功（markRan）
          if (reason === 'already-today') { finish(true, summary, null); return }
          // 其余（no-llm/no-candidates/vault-missing/missing-paths/empty-corpus/disabled/
          // instance-lock-not-owner/already-running）：没真跑 ⇒ skipped:true，不刷 lastRunAt
          // （duePhases 下一拍仍判 due，条件恢复即补跑）
          finishSkipped(summary, reason)
          return
        }
        finish(true, summary, null)
      })
      .catch((err) => finish(false, null, String(err?.message ?? err)))
  }

  /**
   * 路由：这个 phase 有没有可用的宿主内执行体？
   *
   * 四个 phase 的独立开关钩子（缺省 true）+ runner 钩子；返回 runner 或 null。
   * 单独抽出来是为了让 `startPhase` 只做"选执行体"，不堆四段重复 if。
   *
   * @param {string} phaseName
   * @param {object} hooks
   * @returns {Function|null}
   */
  function inHostRouteOf(phaseName, hooks) {
    const key = IN_HOST_PHASE_HOOKS[phaseName]
    if (!key) return null
    const runner = hooks?.[key.run]
    if (typeof runner !== 'function') return null
    const enabledHook = hooks?.[key.enabled]
    const enabled = typeof enabledHook === 'function' ? enabledHook() === true : true
    return enabled ? runner : null
  }

  /**
   * 把子进程输出同时写到：尾部环缓冲（F6）+ NDJSON 文件。
   *
   * @param {object} phase
   * @param {Date} startedAt
   * @param {string} chunk
   * @param {'stdout'|'stderr'} [stream] - 来源流（stderr 单独维护尾部，供失败 error）
   * @param {{stderr:string, out:string}} [tails] - 本次运行的尾部环缓冲
   */
  function appendOutput(phase, startedAt, chunk, stream = 'stdout', tails = null) {
    const text = String(chunk)
    if (tails) {
      tails.out = (tails.out + text).slice(-OUT_TAIL_CHARS)
      if (stream === 'stderr') tails.stderr = (tails.stderr + text).slice(-STDERR_TAIL_CHARS)
    }
    try {
      // item7：文件名用**宿主本地日**（与 cron/08-LOGS/RAW 对齐），不再用 UTC 日期。
      // 旧实现本地 11-28 04:00 的 ingest 落进 ingest-2026-11-27.ndjson（UTC 还是 11-27）⇒ 复盘差一天。
      const day = localDate(startedAt)
      const dir = join(cfg.statePath, 'phase-logs')
      const file = join(dir, `${phase.phase}-${day}.ndjson`)
      mkdirSync(dir, { recursive: true })
      // NDJSON 内 at 保持 UTC 瞬时（机器口径），另加 localDate 字段（人类日历口径）
      const at = new Date()
      appendFileSync(file, `${JSON.stringify({ at: at.toISOString(), localDate: localDate(at), chunk })}\n`, 'utf8')
    } catch { /* 输出落盘失败不该让 phase 判失败 */ }
  }

  const timer = setInterval(() => { void tick() }, TICK_MS)
  if (typeof timer.unref === 'function') timer.unref()

  // ── 启动时检测"上次异常终止"（2026-11-18 加）──────────────────
  //
  // 断电 / 强杀 / 崩溃 ⇒ done() 不会执行 ⇒ 审计里没痕迹。
  // 这里补记一条，让"跑到一半没了"这件事**有据可查**。
  // 同时它也是**补偿的依据**：那条 phase 没有 lastRunAt
  // ⇒ duePhases 会认为该跑没跑 ⇒ 自动补跑。
  try {
    const interrupted = detectInterrupted(cfg.statePath, logPath)
    if (interrupted) {
      log(logPath, 'phase-interrupted-detected', { phase: interrupted.phase, at: interrupted.at })
    }
  } catch (err) {
    log(logPath, 'error', { where: 'detect-interrupted', message: String(err?.message ?? err) })
  }

  log(logPath, 'phase-service-mounted', {
    phases: phases.map((p) => `${p.phase}@${p.cron}`),
    tickMs: TICK_MS,
  })

  // 启动时立刻查一次（DSH 刚开、可能已经过点）。initialTickMs 仅供测试缩短首拍延迟。
  const initialTickMs = Number.isFinite(Number(cfg.initialTickMs)) && Number(cfg.initialTickMs) >= 0
    ? Number(cfg.initialTickMs) : 5_000
  trackOneShot(setTimeout(() => { void tick() }, initialTickMs))

  return () => {
    disposed = true
    clearInterval(timer)
    // P2.6：清掉一次性定时器（启动首拍 / 跑完续拍），卸载后不再 fire tick。
    for (const t of oneShotTimers) { try { clearTimeout(t) } catch { /* ignore */ } }
    oneShotTimers.clear()
    // ── **不腰斩在途的 phase**（2026-11-18 修）─────────────────
    //
    // 事故：我在 HMR 重载后，三个 phase（ingest/wiki/lint）在 57 秒时被
    //       `child.kill()` 打断，审计里留下三条 exitCode -1 —— **白烧了 token**。
    //
    // headless 是 one-shot 进程，**自己会跑完退出**（最长两三分钟）。
    // ⇒ 重载时只停调度、不杀子进程：让它跑完，别把半截活扔掉。
    //   （真卸载的话，最多多跑两三分钟，无害。）
    cancels.clear()
    log(logPath, 'phase-service-unmounted', {
      note: '在途 phase 不杀，让它跑完',
      running: [...running],
    })
  }
}

/**
 * 找 node 可执行文件。
 *
 * ⚠️ **不能用 `process.execPath`**（2026-11-18 踩）：
 *    插件跑在 DSH 的 Electron 进程里 ⇒ `process.execPath` 是
 *    `D:\tools\dsh\DeepSeek Harness.exe`，不是 node
 *    ⇒ spawn 它会当成 GUI 启动，直接失败（实测退出码空、0 秒）。
 *    而 `ELECTRON_RUN_AS_NODE=1` + asar 内的 bin.js 也走不通。
 *
 * ⇒ 顺序：
 *   ① 配置 `phases.nodeExe`
 *   ② `DSH_NODE_EXECUTABLE`（**注意**：DSH 里这个值是 Electron 本体，不是 node，
 *      只有文件名像 node 时才采用）
 *   ③ PATH 里的 `node`
 *
 * @param {object} cfg
 * @returns {string|null}
 */
function findNodeExe(cfg) {
  const configured = String(cfg.nodeExe ?? '').trim()
  if (configured && existsSync(configured)) return configured

  const fromEnv = String(process.env.DSH_NODE_EXECUTABLE ?? '').trim()
  if (fromEnv && /node(\.exe)?$/i.test(fromEnv) && existsSync(fromEnv)) return fromEnv

  // PATH 里的 node
  const dirs = String(process.env.PATH ?? '').split(process.platform === 'win32' ? ';' : ':')
  for (const dir of dirs) {
    if (!dir) continue
    const candidate = join(dir, process.platform === 'win32' ? 'node.exe' : 'node')
    if (existsSync(candidate)) return candidate
  }
  return null
}

/**
 * 写"在途记录" —— 跑到一半断电时，这是唯一的痕迹。
 *
 * @param {string} statePath
 * @param {object} cur
 */
export function writeCurrent(statePath, cur) {
  try {
    writeFileSync(join(statePath, 'phase-current.json'), JSON.stringify(cur, null, 2), 'utf8')
  } catch { /* 记录失败不该挡住 phase 本身 */ }
}

/**
 * 清"在途记录"（正常结束时）。
 *
 * @param {string} statePath
 */
export function clearCurrent(statePath) {
  try {
    const f = join(statePath, 'phase-current.json')
    if (existsSync(f)) unlinkSync(f)
  } catch { /* ignore */ }
}

/**
 * 检测**上一次异常终止**（断电 / 强杀 / 崩溃），补一条审计。
 *
 * 判据：`phase-current.json` 还留着，且它记的 pid 已经不在了
 * （或者时间已经过去超过 10 分钟）⇒ 上次没正常结束。
 *
 * @param {string} statePath
 * @param {string} [logPath]
 * @returns {object|null} 被补记的那条（没有则 null）
 */
export function detectInterrupted(statePath, logPath = null) {
  const file = join(statePath, 'phase-current.json')
  if (!existsSync(file)) return null
  let cur = null
  try {
    let raw = readFileSync(file, 'utf8')
    if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1)
    cur = JSON.parse(raw)
  } catch {
    clearCurrent(statePath)
    return null
  }
  // pid 还在 ⇒ 真的还在跑（比如 HMR 重载后旧进程未退）⇒ 不动它
  if (cur?.pid && isPidAlive(cur.pid)) return null

  const started = cur?.startedAt ? Date.parse(cur.startedAt) : 0
  const run = {
    at: cur?.startedAt ?? new Date().toISOString(),
    phase: cur?.phase ?? 'unknown',
    title: cur?.title ?? '未知 phase',
    trigger: 'cron',
    durationMs: started ? Math.max(0, Date.now() - started) : 0,
    exitCode: -1,
    error: 'interrupted（上次没正常结束：断电 / 强杀 / 崩溃）',
    ok: false,
  }
  recordRun(statePath, run, logPath)
  clearCurrent(statePath)
  if (logPath) log(logPath, 'phase-interrupted', run)
  return run
}

/** pid 是否还活着（Windows 用 process.kill(pid, 0) 会抛，退而用 tasklist 太重） */
function isPidAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/**
 * 取一个 phase 的任务正文。
 *
 * 优先级：
 * 1. `phase.task`（配置里显式写的）
 * 2. `phase.promptFile`（REGISTRY 里的相对路径，通常是 `RUNTIME/prompts/xxx.md`）
 *
 * 第 2 条是正路：prompt 文件里 `<!--TASK:BEGIN/END-->` 哨兵之间就是完整的 phase 协议，
 * 由 `extractPrompt` 按哨兵取（正文内的嵌套 ``` 围栏不会再截断任务，2026-11-28 F1）。
 * 占位符（`{PKG}` / `{DATA}` / `{ASSISTANT}` / `{ISO 时间戳}`）在这里替换掉。
 * ⇒ **换机器、换人格目录都不用改 prompt**。
 *
 * 导出是为了让回归测试走**与生产完全同一条**解析路径（不再另写一份）。
 *
 * @param {object} phase
 * @param {object} paths
 * @param {object} cfg
 * @returns {string}
 */
export function taskOf(phase, paths, cfg) {
  if (phase.task) return phase.task
  const rel = String(phase.promptFile ?? '').trim()
  if (!rel) return ''
  const abs = join(paths.root, rel.replace(/^[/\\]+/, ''))
  if (!existsSync(abs)) {
    throw new Error(`找不到 phase 的 prompt 文件：${abs}`)
  }
  const raw = readFileSync(abs, 'utf8')
  const body = extractPrompt(raw) || raw
  const now = new Date()
  return expand(body, {
    pkg: paths.root,
    data: paths.dataRoot,
    user: cfg.userName ?? '用户',
    assistant: cfg.assistantName ?? '助手',
  })
    // phase 协议里的 `{ISO 时间戳}` 不在 placeholders.js 的四个标准占位符里
    // （它带空格和中文）⇒ 在这里单独替。
    // item7 时间基：{ISO}/{ISO 时间戳} = **UTC 瞬时**（机器口径，带 Z）；
    //             {TODAY} = **宿主本地日**（人类日历口径，YYYY-MM-DD）。
    //   旧 {TODAY} 用 toISOString().slice(0,10) 是 UTC，本地 00:00–08:00 会取到本地昨天 ⇒ 差一天。
    .replace(/\{ISO\s*时间戳\}/g, now.toISOString())
    .replace(/\{ISO\}/g, now.toISOString())
    .replace(/\{TODAY\}/g, localDate(now))
}

/**
 * 把**即将投递的任务正文**落盘（2026-11-28 · P0 可审计）。
 *
 * ## 为什么需要
 *
 * `phase-runs.json` 只记退出码/耗时，`phase-logs/<phase>-<day>.ndjson` 只有子进程
 * **输出**；一旦投递的正文被截断（F1）或路径错指（F2），事后无法复盘
 * "LLM 到底收到了什么"。⇒ spawn 前把正文原样写到
 * `phase-logs/<phase>-<YYYY-MM-DD>.task.txt`。
 *
 * 落盘失败**不阻断** phase（审计不是执行前提），错误交给调用方记日志。
 *
 * @param {object} cfg
 * @param {object} phase
 * @param {string} task
 * @param {Date} [at] - 开始时间（日期口径与 NDJSON 一致：**宿主本地日**，item7）
 * @returns {{file:string, error?:string}}
 */
export function writeTaskSnapshot(cfg, phase, task, at = new Date()) {
  let file = ''
  try {
    const statePath = cfg?.statePath
    if (!statePath) return { file, error: 'cfg.statePath 未配置' }
    const d = at instanceof Date && !Number.isNaN(at.getTime()) ? at : new Date()
    const dir = join(statePath, 'phase-logs')
    // item7：文件名用宿主本地日（与 NDJSON / cron / 08-LOGS / RAW 对齐），不再用 UTC 日期
    file = join(dir, `${phase.phase}-${localDate(d)}.task.txt`)
    mkdirSync(dir, { recursive: true })
    writeFileSync(file, String(task), 'utf8')
    return { file }
  } catch (err) {
    // 审计落盘失败只上报，绝不让 phase 执行 / 调度被它拖垮
    return { file, error: String(err?.message ?? err) }
  }
}

/**
 * phase 子进程**必须继承的核心环境变量**（2026-11-28 · P1-2）。
 *
 * ⚠️ 旧实现是 `env: { ...process.env }`：把宿主进程里**所有**密钥
 *    （FEISHU_APP_SECRET、GITHUB_TOKEN、DSH 会话/鉴权变量…）都塞给一个
 *    跑 LLM 生成内容的子进程。现在只给：
 *      - 系统/运行必需（PATH、TEMP、HOME…）
 *      - `DSH_HOME`（子进程据此找 profile / 数据）
 *      - **provider API key**（`*_API_KEY`，LLM 调用必需）
 *   其余一律不传。
 */
export const PHASE_ENV_ALLOW = [
  'PATH', 'PATHEXT',
  'SYSTEMROOT', 'SystemRoot', 'windir', 'WINDIR', 'COMSPEC', 'ComSpec',
  'TEMP', 'TMP', 'TMPDIR',
  'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH',
  'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA',
  'OS', 'LANG', 'LC_ALL', 'LC_CTYPE',
  'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE',
  // 企业代理 / 自签 CA（2026-11-28 · P2-3）：phase 子进程调模型要走宿主同样的代理/TLS。
  // 大小写都放行（undici/Node 对两种写法都认）。
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY',
  'http_proxy', 'https_proxy', 'no_proxy', 'all_proxy',
  'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE',
]

/** provider 密钥命名（LLM 调用必需，如 DEEPSEEK_API_KEY / MINIMAX_CN_API_KEY） */
const PROVIDER_KEY_RE = /^[A-Z][A-Z0-9_]*_API_KEY$/

/**
 * 构造 phase 子进程的**白名单环境**。
 *
 * 规则（顺序）：
 *   1. 从 `baseEnv` 复制 `PHASE_ENV_ALLOW` 里的变量（含代理/TLS）；
 *   2. 额外复制**provider API key**（`*_API_KEY`）——phase 必须能调模型；
 *   3. 复制 `cfg.apiKeyEnvNames` 里**显式声明的自定义 credential 环境变量名**
 *      （DSH provider 可用 `apiKeyEnv: <任意名>` 指定密钥来源，未必以 _API_KEY 结尾，
 *       如 ANTHROPIC_AUTH_TOKEN；见 dsh-llm-pi-ai 的 credential-ref 契约）；
 *   4. `cfg.dshHome` 覆盖/补齐 `DSH_HOME`；
 *   5. 任何名字里带 SECRET/PASSWORD/TOKEN/CREDENTIAL 但**不是** provider key、
 *      也**不在**显式 apiKeyEnvNames 里的变量**显式不传**
 *      （FEISHU_APP_SECRET / GITHUB_TOKEN / AWS_SECRET_ACCESS_KEY…）。
 *
 * 注意 `QWEN_TOKEN_PLAN_CN_API_KEY` 这类"名字带 TOKEN 但以 _API_KEY 结尾"的
 * provider key 仍然放行（规则 2 的豁免来自末尾 `_API_KEY`，不是变量里有 TOKEN）。
 *
 * @param {object} [cfg] - phase 配置（读 dshHome / apiKeyEnvNames）
 * @param {Record<string,string|undefined>} [baseEnv=process.env]
 * @returns {Record<string,string>}
 */
export function buildPhaseEnv(cfg = {}, baseEnv = process.env) {
  const out = {}
  for (const name of PHASE_ENV_ALLOW) {
    const v = baseEnv?.[name]
    if (v !== undefined) out[name] = String(v)
  }
  for (const [name, value] of Object.entries(baseEnv ?? {})) {
    if (value === undefined) continue
    if (!PROVIDER_KEY_RE.test(name)) continue
    out[name] = String(value)
  }
  // 显式声明的自定义 apiKeyEnv（provider credential-ref）：原名放行，豁免下面的剔除
  const explicitNames = new Set(
    (Array.isArray(cfg?.apiKeyEnvNames) ? cfg.apiKeyEnvNames : []).map((n) => String(n)).filter(Boolean),
  )
  for (const name of explicitNames) {
    const v = baseEnv?.[name]
    if (v !== undefined) out[name] = String(v)
  }
  // 显式剔除：即使误配进白名单也绝不外泄（provider key 与显式 apiKeyEnv 豁免）
  const denied = /(SECRET|PASSWORD|PASSWD|CREDENTIAL|PRIVATE_KEY|_TOKEN$|_AUTH$)/i
  for (const name of Object.keys(out)) {
    if (denied.test(name) && !PROVIDER_KEY_RE.test(name) && !explicitNames.has(name)) delete out[name]
  }
  const home = String(cfg?.dshHome ?? baseEnv?.DSH_HOME ?? '').trim()
  if (home) out.DSH_HOME = home
  else delete out.DSH_HOME
  // 子进程用 `--profile` 自己解析 profile；父进程的 profile 变量会指错并泄露会话信息
  for (const banned of ['DSH_PROFILE', 'DSH_PROFILE_DIR', 'DSH_SESSION_ID', 'DSH_SHELL', 'DSH_WEB_URL']) {
    delete out[banned]
  }
  return out
}

/**
 * 从 profile patch（YAML）里**尽力**收集 provider 声明的自定义 `apiKeyEnv` 名。
 *
 * DSH 的 llm-pi-ai provider 可用 `apiKeyEnv: <环境变量名>`（credential-ref）指定
 * 密钥来源，名字未必以 `_API_KEY` 结尾（如 ANTHROPIC_AUTH_TOKEN / ACME_GATEWAY_KEY）。
 * phase 子进程要调这些 provider，就得把对应环境变量传过去。
 *
 * ⚠️ 限制：只扫 patch 文件里**字面量** `apiKeyEnv: NAME`。若 provider 仅在设置 UI
 *    （settings 存储）里配置、patch 里没有，则扫不到 —— 那种情况仍由 `*_API_KEY`
 *    正则兜底（标准名都符合）；非标准名需写进 patch 或显式配 phases.apiKeyEnvNames。
 *
 * @param {string[]} patchFiles - 候选 patch 路径（profileContext.patchPath / paths.profilePatch）
 * @returns {string[]} 去重后的环境变量名
 */
export function collectApiKeyEnvNames(patchFiles = []) {
  const names = new Set()
  const re = /apiKeyEnv\s*:\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?/g
  for (const file of patchFiles) {
    try {
      if (!file || !existsSync(file)) continue
      const text = readFileSync(file, 'utf8')
      let m
      while ((m = re.exec(text)) !== null) names.add(m[1])
    } catch { /* 读不到就跳过（best-effort） */ }
  }
  return [...names]
}

/**
 * 决定 phase 子进程的 cwd（2026-11-28 · P1-2，P2-4 收紧）。
 *
 * 默认 = `paths.dataRoot`（**不是**仓库根）。显式配了 `phases.cwd` 时：
 *   - `danger-full-access` ⇒ 尊重用户的 cwd；
 *   - 其它（workspace-write 等沙箱档）⇒ cwd **必须等于 dataRoot**。
 *
 * ⚠️ 为什么是"等于"而不是"落在 dataRoot 内"（P2-4）：
 *    DSH 沙箱 workspace-write 的可写边界 = **子进程 cwd 本身**
 *    （dsh-sandbox-policy：`workspaceRoot = session.cwd`）。phase 协议要写
 *    `{DATA}/RAW`、`{DATA}/VAULT`、`{DATA}/IDENTITY`… ⇒ 只有 cwd **等于 dataRoot**
 *    时这些才全在边界内。cwd 若是 dataRoot 的**子目录**（如 {DATA}/VAULT）或临时目录，
 *    {DATA} 的其余部分就落在边界外 ⇒ 写被拒。故越界（含子目录/tmpdir）一律收敛到 dataRoot。
 *
 * @param {object} cfg
 * @param {object} paths
 * @returns {{cwd:string, requested:string|null, clamped:boolean}}
 */
export function resolvePhaseCwd(cfg = {}, paths = {}) {
  const requestedRaw = String(cfg.cwd ?? '').trim()
  const requested = requestedRaw ? resolve(requestedRaw) : null
  const dataRoot = paths?.dataRoot ? resolve(paths.dataRoot) : ''
  const mode = String(cfg.permissionMode ?? '').trim() || 'workspace-write'
  const fallback = dataRoot || process.cwd()
  if (!requested) return { cwd: fallback, requested: null, clamped: false }
  if (mode === 'danger-full-access') return { cwd: requested, requested, clamped: false }
  // 沙箱档：cwd 必须等于 dataRoot（子目录/临时目录/越界都会让 {DATA} 部分落在可写边界外）
  if (dataRoot && requested === dataRoot) return { cwd: requested, requested, clamped: false }
  return { cwd: fallback, requested, clamped: true }
}

/**
 * 跑一次 headless。
 *
 * @param {object} phase
 * @param {object} cfg
 * @param {object} paths
 * @param {(chunk:string, stream:'stdout'|'stderr')=>void} onOutput
 * @param {{startedAt?:Date, logPath?:string|null}} [opts]
 * @returns {import('node:child_process').ChildProcess}
 */
function runHeadless(phase, cfg, paths, onOutput, opts = {}) {
  const { startedAt = new Date(), logPath = null } = opts
  const dshBin = cfg.dshBin
  if (!dshBin || !existsSync(dshBin)) {
    throw new Error(`找不到 dsh 入口（phases.dshBin=${dshBin || '未配'}）—— 见 docs/plugin-phases.md`)
  }
  const nodeExe = findNodeExe(cfg)
  if (!nodeExe) {
    throw new Error('找不到 node 可执行文件（配 phases.nodeExe，或把 node 放进 PATH）')
  }
  const task = taskOf(phase, paths, cfg)
  if (!task.trim()) {
    throw new Error(`phase ${phase.phase} 没有可执行的任务正文`)
  }
  // 审计：spawn 前把实际投递的任务正文落盘（失败只记日志，不挡 phase）
  const snap = writeTaskSnapshot(cfg, phase, task, startedAt)
  if (logPath) {
    if (snap.error) {
      log(logPath, 'error', { where: 'phase-task-snapshot', phase: phase.phase, message: snap.error })
    } else {
      log(logPath, 'phase-task-snapshot', { phase: phase.phase, file: snap.file, chars: task.length })
    }
  }
  const permissionMode = String(cfg.permissionMode ?? '').trim() || 'workspace-write'
  const { cwd, requested, clamped } = resolvePhaseCwd(cfg, paths)
  if (clamped && logPath) {
    log(logPath, 'phase-cwd-clamped', {
      phase: phase.phase,
      requested,
      using: cwd,
      reason: `permissionMode=${permissionMode} 的沙箱可写边界=子进程 cwd；cwd 必须等于 dataRoot（子目录/临时目录/越界都会让 {DATA} 部分落在边界外）`,
    })
  }
  const args = [
    dshBin,
    '--profile', cfg.headlessProfile ?? 'headless',
    '--permission-mode', permissionMode,
    '--approval-policy', 'never',
    task,
  ]
  if (logPath) {
    log(logPath, 'phase-spawn', {
      phase: phase.phase,
      cwd,
      permissionMode,
      // 只记变量名，不记值（值里可能是 provider key）
      env: Object.keys(buildPhaseEnv(cfg)).sort(),
    })
  }
  const child = spawn(nodeExe, args, {
    cwd,
    env: buildPhaseEnv(cfg),
    windowsHide: true,
  })
  child.stdout?.on('data', (d) => onOutput(String(d), 'stdout'))
  child.stderr?.on('data', (d) => onOutput(String(d), 'stderr'))

  // ── 超时 kill（2026-11-28 · P1-2）───────────────────────────
  // 无人值守的 phase 如果卡死（网络挂起 / 模型不返回），旧实现会永远占着
  // "串行槽" ⇒ 后面所有 phase 永远不跑。超时到点杀子进程，done() 里
  // exitCode=-1 会进失败退避。
  const timeoutMs = Number(cfg.timeoutMs) > 0 ? Number(cfg.timeoutMs) : 30 * 60_000
  const killer = setTimeout(() => {
    if (logPath) log(logPath, 'phase-timeout', { phase: phase.phase, timeoutMs })
    try { child.kill() } catch { /* 已退出 */ }
  }, timeoutMs)
  killer?.unref?.()
  const clearKiller = () => { try { clearTimeout(killer) } catch { /* ignore */ } }
  child.on('exit', clearKiller)
  child.on('error', clearKiller)
  return child
}

/**
 * 触发每日 RAW 事实安全网（2026-11-28 接线）。
 *
 * 判据（宿主侧确定性，不依赖 LLM 记得做末尾段）：
 *   - 只有 **ingest phase** 成功退出（`code===0`）才触发；
 *   - 没有 `onIngestDone` 钩子（factMemory 关 / 未挂载安全网）⇒ 什么都不做。
 *
 * **非阻塞**：`Promise.resolve().then(...)` 把补抽丢到微任务里，phase 的 done()
 * 不等它；补抽抛错也只落日志，绝不冒泡回 phase 调度。
 *
 * @param {object} hooks - mountPhaseService 的 hooks
 * @param {object} phase - phase 定义（含 `phase` 名字）
 * @param {number} code - 子进程退出码
 * @param {string} [logPath]
 * @returns {boolean} 是否真的触发了一个钩子
 */
export function fireIngestDone(hooks, phase, code, logPath) {
  if (code !== 0) return false
  if (String(phase?.phase ?? '') !== 'ingest') return false
  const fn = hooks?.onIngestDone
  if (typeof fn !== 'function') return false
  Promise.resolve()
    .then(() => fn({ phase: 'ingest', code }))
    .catch((err) => log(logPath, 'error', {
      where: 'fact-safety-net-ingest',
      message: String(err?.message ?? err),
    }))
  return true
}
