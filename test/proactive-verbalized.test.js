/**
 * 回归测试：proactive 的 verbalized 打分**调用点**（2026-11-28 真 bug）。
 *
 * ## bug 是什么
 *   `lib/proactive/index.js` 的 `tryProactive(agent, cfg, ctx, trigger)` 是**模块级**函数，
 *   但 verbalized 分支写的是 `scoreCandidates(scope, …)` —— 模块作用域里**没有** `scope`
 *   绑定（`scope` 只是 mount() 的局部参数）⇒ **ReferenceError: scope is not defined**
 *   被分支自己的 catch 吞掉、记 `{where:'jitrl-verbalized'}` ⇒ `verbal` 恒 null
 *   ⇒ selectWithAdvantage 永远走规则先验。**verbalized 打分在生产里是死路。**
 *
 * ## 为什么现有测试抓不到
 *   test/verbalized.test.js 只测 jitrl 纯函数（prompt/parse/概率映射/空降级），
 *   不经过 proactive 这个调用点；jitrl-service.test.js 走的是 scoring:'rule'。
 *
 * ## 修法与传参依据
 *   `scope` → `ctx`。依据（不是盲目改一词）：
 *   - jitrl/score.js 的签名是 `scoreCandidates(ctx, cfg, input)`，第一参语义 =
 *     **插件的 scope（有 .llm）**：内部 `ctx?.llm` 守卫 + 把 ctx 交给 core/llm.js
 *     的 callLLM ⇒ `ctx.llm.stream(...)`。
 *   - tryProactive 的两个生产调用点（idle-event / poll）传进来的第三参**就是**
 *     mount 的 scope（lib/index.js inject(['agents','llm']) 的那个 scope）
 *     ⇒ 函数内的 `ctx` 正是 scoreCandidates 需要的对象。
 *   - 同一函数里 generateMessage(ctx, …) 早已把 ctx 当 LLM scope 用；
 *     jitrl/service.js 也是同款 `scoreCandidates(ctx, {model}, …)` 写法。
 *
 * ## 本测试覆盖
 *   1. E2E：jitrl 开 + scoring:'verbalized'，idle 事件触发 tryProactive：
 *      - mock llm **真的收到** verbalized 打分 prompt（修复前 ReferenceError 在
 *        callLLM 之前就抛了，llm 根本不会被碰到）；
 *      - 打分响应可解析 ⇒ probs 非 null ⇒ **verbal 非 null**（调用点
 *        `if (probs) verbal = …` 的输入输出都用同一套纯函数复核）；
 *      - 再用**同一个 scope 对象**直接调 scoreCandidates ⇒ 非 null（传参契约）；
 *      - 日志**无** `scope is not defined` / ReferenceError / jitrl-verbalized 错误；
 *      - 判定管线完好（decision / jitrl-decision 照常落日志）。
 *   2. 降级护栏：打分响应不可解析 ⇒ verbal=null 回落规则先验，管线不崩、不误报错误。
 *
 * 隔离：全部写路径来自 mkdtempSync（遵守 test-isolation-policy）；
 * 状态预置 paused ⇒ decide 不开口 ⇒ 不触发生成/投递，mock llm 只服务打分这一条链。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply as plugin } from '../lib/index.js'
import { DEFAULT_STATE, saveState } from '../lib/proactive/state.js'
import { scoreCandidates } from '../lib/jitrl/score.js'
import { parseVerbalizedScores, toPseudoProbabilities } from '../lib/jitrl/verbalized.js'
import { makeHostCtx } from './support/host-doubles.js'

/** verbalized 打分 prompt 的指纹（buildVerbalizedPrompt 的固定指令行） */
const SCORING_MARK = 'Rate every candidate from 0 to 100'

/** 本地日期（与 decide.js 的 localDate 同口径：不能用 toISOString 的 UTC 日期） */
function localToday() {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/**
 * 造一个临时人格目录 + 两条梗种子（collectSeeds 的素材来源）。
 * 没有种子 ⇒ labels 为空 ⇒ scoreCandidates 直接返回 null，测不到打分链。
 */
function makeFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'proactive-verbalized-'))
  mkdirSync(join(dir, 'VAULT', '02-USER'), { recursive: true })
  writeFileSync(join(dir, 'VAULT', '02-USER', '梗.md'), [
    '# 梗',
    '',
    '## 当前已知的梗',
    '',
    '## 2026-11-20 - 测试梗甲',
    '第一条测试梗的正文。',
    '',
    '## 2026-11-21 - 测试梗乙',
    '第二条测试梗的正文。',
    '',
  ].join('\n'), 'utf8')
  const statePath = join(dir, 'proactive.json')
  const logPath = join(dir, 'proactive.log')
  // paused ⇒ decide 返回不开口：打分/选主题在 decide **之前**跑，照样被覆盖，
  // 但不会走到生成/投递 ⇒ mock llm 只需服务打分调用，断言面干净。
  saveState(statePath, {
    ...DEFAULT_STATE,
    energy: 0.5,
    energyDate: localToday(),
    paused: true,
    pausedReason: 'manual',
  })
  return { dir, statePath, logPath }
}

/**
 * mock llm：记录每次 stream 调用；对 verbalized 打分 prompt 返回可解析的分数 JSON。
 * 块形状照本机适配器（block-start/block-end，见 core/llm.js 的收块注释）。
 *
 * @param {(prompt: string) => string} [respond] - 按 prompt 生成响应文本（默认打 80/70/60…）
 */
function makeMockLlm(respond) {
  const calls = []
  const llm = {
    stream(opts) {
      const prompt = opts?.messages?.[0]?.content?.[0]?.text ?? ''
      const text = prompt.includes(SCORING_MARK)
        ? (respond ?? defaultScoringResponse)(prompt)
        : ''
      calls.push({ opts, prompt, responseText: text })
      return (async function* () {
        if (text) yield { type: 'block-end', block: { type: 'text', text } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  }
  return { llm, calls }
}

/** 数 prompt 里的编号候选行，给每个候选一个 0–100 分（80, 70, 60…） */
function defaultScoringResponse(prompt) {
  const n = (prompt.match(/^\d+\. /gm) ?? []).length
  const scores = Object.fromEntries(
    Array.from({ length: n }, (_, i) => [String(i + 1), 80 - i * 10]),
  )
  return JSON.stringify({ scores })
}

/** 挂载插件（jitrl 开 + verbalized），返回 host 与配置 */
function mountPlugin(dir, statePath, logPath, llm) {
  const host = makeHostCtx({
    agents: { roots: () => [], list: () => [] },
    llm,
    // 不提供 storageDomain ⇒ 文件模式（openProactiveDomain 优雅降级，已有测试覆盖 domain 模式）
  })
  plugin(host.ctx, {
    dataRoot: dir,
    stateDir: dir,
    jitrlEnabled: true,
    proactive: {
      enabled: true,
      statePath,
      logPath,
      idleGraceMs: { min: 1, max: 2 },
      pollIntervalMs: 3_600_000,   // 测试期间不让兜底轮询掺和
      // getModel() 现读这份路由；缺 provider/model ⇒ scoreCandidates 模型守卫直接 null
      model: { provider: 'test-provider', model: 'test-model' },
      jitrl: { scoring: 'verbalized' },
    },
    snapshot: { enabled: false },
    memory: { enabled: false },
    factMemory: { enabled: false },
  })
  return host
}

/** 顶层会话 agent 双打：header 无 origin/delegationDepth ⇒ isRoot=true；非 phase */
function makeIdleAgent(id) {
  return {
    id,
    status: 'idle',
    session: { header: { id } },
    runMaintenance: async (fn) => fn(),
  }
}

/** 读 proactive.log 的 JSON 行 */
function readLog(logPath) {
  const raw = readFileSync(logPath, 'utf8')
  const entries = raw.split('\n').filter(Boolean).map((line) => JSON.parse(line))
  return { raw, entries }
}

/** 等 decision 落日志（onStatus 全程 await tryProactive，正常即刻就有；留个兜底窗口） */
async function waitForDecision(logPath) {
  const deadline = Date.now() + 2000
  for (;;) {
    const { entries } = readLog(logPath)
    const decision = entries.find((e) => e.event === 'decision' && e.trigger === 'idle-event')
    if (decision) return decision
    if (Date.now() >= deadline) return null
    await new Promise((r) => setTimeout(r, 10))
  }
}

const disposeAll = (host) => {
  for (const d of host.effects.splice(0).reverse()) {
    try { d() } catch { /* 清理失败不影响断言 */ }
  }
}

test('E2E：jitrl+verbalized ⇒ 打分真的调到 llm、verbal 非 null、无 scope ReferenceError', async () => {
  const { dir, statePath, logPath } = makeFixture()
  const { llm, calls } = makeMockLlm()
  const host = mountPlugin(dir, statePath, logPath, llm)
  try {
    const agent = makeIdleAgent('session-verbalized-e2e')
    await host.handlers['agent/status']({ status: 'idle', agent })
    const decision = await waitForDecision(logPath)

    // ── 1) 打分调用真的发生了（修复前：ReferenceError 在 callLLM 之前 ⇒ 0 次）──
    const scoringCalls = calls.filter((c) => c.prompt.includes(SCORING_MARK))
    assert.equal(scoringCalls.length, 1, 'verbalized 打分应恰好调用一次 llm.stream')
    const call = scoringCalls[0]
    // 模型路由来自 config.proactive.model（getModel 现读）
    assert.equal(call.opts.provider, 'test-provider')
    assert.equal(call.opts.model, 'test-model')
    assert.equal(call.opts.maxTokens, 300, 'scoreCandidates 固定 300 token 预算')
    assert.equal(call.opts.temperature, 0)
    // prompt 里带着状态与全部候选（两条梗种子）
    assert.ok(call.prompt.includes('State: energy='), '打分 prompt 应带当前状态')
    assert.ok(call.prompt.includes('2026-11-20 测试梗甲'), '候选甲应在 prompt 里')
    assert.ok(call.prompt.includes('2026-11-21 测试梗乙'), '候选乙应在 prompt 里')

    // ── 2) verbal 非 null：响应可解析 ⇒ probs 非 null（调用点 if(probs) 的输入）──
    const labels = [...call.prompt.matchAll(/^\d+\. (.+)$/gm)].map((m) => m[1])
    assert.equal(labels.length, 2, '应有两个候选')
    const scores = parseVerbalizedScores(call.responseText)
    assert.ok(scores, 'mock 响应必须可解析（否则测的是降级路径，不是 verbalized 成功路径）')
    const probs = toPseudoProbabilities(scores, labels)
    assert.equal(Object.keys(probs).length, labels.length)
    for (const p of Object.values(probs)) {
      assert.ok(Number.isFinite(p) && p >= 0 && p <= 1, 'pseudo-probability 应落在 [0,1]')
    }
    // scoreCandidates 的返回值就是 toPseudoProbabilities(parse(response), candidates)，
    // 调用点 `if (probs) verbal = Object.fromEntries(top.map((e,i)=>[e.seed.id, probs[i]]))`
    // ⇒ probs 非 null ⇒ verbal 非 null。再用**插件拿到的同一个 scope 对象**直接复核：
    const direct = await scoreCandidates(
      host.ctx,
      { model: { provider: 'test-provider', model: 'test-model' } },
      { state: 'energy=0.50; recent=none', candidates: labels },
    )
    assert.ok(direct, '同一个 scope 直接调 scoreCandidates 必须非 null（第一参契约）')
    assert.deepEqual(direct, probs)

    // ── 3) 无 ReferenceError / jitrl-verbalized 错误日志 ──
    const { raw, entries } = readLog(logPath)
    assert.ok(!raw.includes('scope is not defined'), '不得出现 scope ReferenceError')
    assert.ok(!raw.includes('ReferenceError'), '不得出现任何 ReferenceError')
    assert.ok(
      !entries.some((e) => e.event === 'error' && e.where === 'jitrl-verbalized'),
      'verbalized 分支不得报错（报错 = 打分死路、verbal 恒 null）',
    )

    // ── 4) 管线完好：选主题/判定照常（paused ⇒ 不开口，但打分已跑完）──
    assert.ok(decision, '应有 idle-event 的 decision 日志')
    assert.equal(decision.shouldSpeak, false, '预置 paused ⇒ 不开口（隔离生成/投递）')
    assert.equal(decision.hasMaterial, true, '种子素材应被收集到（候选非空的前提）')
    assert.ok(
      entries.some((e) => e.event === 'jitrl-decision'),
      'selectWithAdvantage 应跑过并落 jitrl-decision 日志',
    )
  } finally {
    disposeAll(host)
    rmSync(dir, { recursive: true, force: true })
  }
})

test('E2E：打分响应不可解析 ⇒ 降级规则先验，管线不崩、不误报 jitrl-verbalized 错误', async () => {
  const { dir, statePath, logPath } = makeFixture()
  const { llm, calls } = makeMockLlm(() => 'this is not json')
  const host = mountPlugin(dir, statePath, logPath, llm)
  try {
    const agent = makeIdleAgent('session-verbalized-degrade')
    await host.handlers['agent/status']({ status: 'idle', agent })
    const decision = await waitForDecision(logPath)

    // 打分调用发生了，但响应解析失败 ⇒ scoreCandidates 返回 null ⇒ verbal=null
    const scoringCalls = calls.filter((c) => c.prompt.includes(SCORING_MARK))
    assert.equal(scoringCalls.length, 1, '降级路径也应真的调一次打分')
    assert.equal(parseVerbalizedScores(scoringCalls[0].responseText), null)

    const { raw, entries } = readLog(logPath)
    assert.ok(!raw.includes('scope is not defined'))
    assert.ok(!raw.includes('ReferenceError'))
    // 解析失败是 scoreCandidates 内部的正常降级（返回 null），不该走到调用点的 catch
    assert.ok(
      !entries.some((e) => e.event === 'error' && e.where === 'jitrl-verbalized'),
      '正常降级不应记 jitrl-verbalized 错误',
    )
    assert.ok(decision, '降级后判定管线照常')
    assert.equal(decision.shouldSpeak, false)
    assert.ok(entries.some((e) => e.event === 'jitrl-decision'))
  } finally {
    disposeAll(host)
    rmSync(dir, { recursive: true, force: true })
  }
})