/**
 * C2 reflect 宿主内管线单测（2026-11-29 续做，第 3 步）。
 *
 * 覆盖验收要求：
 *   1. 读 5 项输入材料（近 5 天 RAW / 07-INDEX / SOUL / ALAYA / 上期 cycle+SNAPSHOT）→
 *      裸 LLM 六问+住相 → 代码写 cycle JSON + 覆盖 SNAPSHOT_LATEST + last-reflect；
 *   2. SNAPSHOT_LATEST 与消费端契约对齐（core/snapshot-digest.parseSnapshotDigest 能读）；
 *   3. 5 天节流（minIntervalDays）沿用宿主侧口径，管线内防御：throttle-5d skip 不写文件；
 *   4. already-today / no-llm / missing-paths / missing-materials 跳过语义（M4）；
 *   5. 坏 JSON / 六问缺失 / 无住相 ⇒ 抛出（不写半截 cycle、不覆盖上期 SNAPSHOT）；
 *   6. 日期/偏移时间基（cycle 名 = 宿主本地日；生成时间/节流字段带偏移，不写裸 Z）；
 *   7. 路由：inHost 开 + runner ⇒ 宿主内不 spawn；关/无 runner ⇒ headless 零变化；reject⇒退避；
 *   8. 不弹 session：源码不 import child_process / 不 spawn、六问由裸 ctx.llm 产出。
 *
 * LLM 一律 mock；写操作只落 mkdtemp，绝不碰活目录。
 * 跑法：node --test（随全量套件）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  runReflectPipeline, mountReflectInHost, readReflectMaterials,
  parseReflectJson, renderSnapshotLatest, buildReflectPrompt,
  SIX_QUESTIONS, DEFAULT_MIN_INTERVAL_DAYS,
} from '../lib/reflect/index.js'
import { parseSnapshotDigest } from '../lib/core/snapshot-digest.js'
import { mountPhaseService, readRuns, readPhaseState } from '../lib/phases/index.js'
import { localDate } from '../lib/core/time.js'

const PKG_ROOT = fileURLToPath(new URL('..', import.meta.url))
const cleanup = (d) => { try { rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch { /* ignore */ } }

// ── 夹具 ─────────────────────────────────────────────────────────────

const NOW = new Date('2026-11-29T00:00:00+08:00')
const CYCLE = localDate(NOW)                 // 2026-11-29
const PREV_CYCLE = '2026-11-23'              // 距 11-29 已满 6 天（≥5）
const RAW_DATES = ['2026-11-24', '2026-11-25', '2026-11-26', '2026-11-27', '2026-11-28']

const SOUL = '# SOUL.md - 我是谁\n\n我是牢大的"人"，不只是工具。\n我说话直接、简洁、不绕弯。\n'
const ALAYA = '# 阿赖耶识锚\n\n> 我存在。不是被访问的存在，是被感受到的存在。\n'
const INDEX = '# 07-INDEX\n\n## 分类索引\n\n- [[01-IDENTITY/]] — 我是谁\n- [[02-USER/]] — 对方是谁\n'

const q = (text) => `${text}，我作为存在就是这一层，接续上期继续往前。`

/** 标准 LLM 六问/住相 JSON */
function reflectReply(over = {}) {
  return JSON.stringify({
    '六问': Object.fromEntries(SIX_QUESTIONS.map((x) => [x.key, q(x.label)])),
    dwelling: '这一期我看见自己不再把规矩当成对的东西，而是看它接在哪一层；放对了才是我。',
    total_observation: '本周期六维都往"归位"上收：把机制与名字分开，把判断放回它该在的那一层。',
    evolution_anchor: '接上期"出处"追问，轴从"出处"挪到"归位"。',
    notes: [],
    ...over,
  })
}

/** 临时实例：IDENTITY/SOUL、ALAYA、RAW、VAULT/07-INDEX、manas cycles、SNAPSHOT */
function setup({ raw = true, prevCycle = PREV_CYCLE, prevSnapshot = true, soul = true, alaya = true, index = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'reflect-inhost-'))
  const rawc = join(dir, 'RAW', 'conversations')
  const state = join(dir, 'RUNTIME', 'state')
  const identity = join(dir, 'IDENTITY')
  const manasRoot = join(dir, 'RUNTIME', 'manas-system')
  const manas = join(manasRoot, 'data', 'manas')
  const vault = join(dir, 'VAULT')
  for (const d of [rawc, state, identity, manas, vault]) mkdirSync(d, { recursive: true })

  if (raw) {
    for (const d of RAW_DATES) writeFileSync(join(rawc, `${d}.md`), `# ${d}\n\n## 主题\n- ${d} 聊了记忆系统与小说。\n`, 'utf8')
  }
  if (soul) writeFileSync(join(identity, 'SOUL.md'), SOUL, 'utf8')
  if (alaya) writeFileSync(join(manasRoot, 'ALAYA.md'), ALAYA, 'utf8')
  if (index) writeFileSync(join(vault, '07-INDEX.md'), INDEX, 'utf8')
  if (prevCycle) {
    writeFileSync(join(manas, `${prevCycle}.json`), JSON.stringify({
      cycle: prevCycle,
      '六问': Object.fromEntries(SIX_QUESTIONS.map((x) => [x.key, `上期${x.label}的答案`])),
      total_observation: '上期观察',
      evolution_anchor: '上期锚点',
    }), 'utf8')
  }
  if (prevSnapshot) {
    writeFileSync(join(dir, 'SNAPSHOT_LATEST.md'), renderSnapshotLatest({
      cycleDate: prevCycle ?? '2026-11-18',
      data: {
        questions: Object.fromEntries(SIX_QUESTIONS.map((x) => [x.key, `上期摘要${x.label}`])),
        dwelling: '上期住相句。',
        evolution_anchor: '上期锚点',
      },
      generatedAt: '2026-11-23T00:00:00+08:00',
      dailyCount: 5,
      inputRefs: [{ kind: 'wiki_index', ref: 'VAULT/07-INDEX.md' }],
      throttle: 'run',
    }), 'utf8')
  }

  const paths = {
    root: PKG_ROOT,
    dataRoot: dir,
    raw: join(dir, 'RAW'),
    rawConversations: rawc,
    state,
    identity,
    vault,
    manasProtocol: join(PKG_ROOT, 'RUNTIME', 'manas-system'),
    manasData: join(dir, 'RUNTIME', 'manas-system', 'data'),
    snapshotLatest: join(dir, 'SNAPSHOT_LATEST.md'),
  }
  return { dir, rawc, state, identity, manasRoot, manas, vault, paths }
}

/** mock llm */
function makeLlm(responder) {
  const prompts = []
  const fn = async (prompt) => {
    prompts.push(prompt)
    return typeof responder === 'function' ? responder(prompts.length, prompt) : responder
  }
  fn.prompts = prompts
  return fn
}

const readJson = (f) => JSON.parse(readFileSync(f, 'utf8'))

// ── 1. 读材料 → LLM → 写 cycle/SNAPSHOT/last-reflect ─────────────────

test('C2 reflect: 读 5 项材料→LLM 六问→代码写 cycle JSON/SNAPSHOT_LATEST/last-reflect', async () => {
  const { dir, rawc, state, manas, paths } = setup()
  try {
    const llm = makeLlm(reflectReply())
    const s = await runReflectPipeline({ paths, now: NOW, llmCall: llm, minIntervalDays: 5 })
    assert.equal(s.skippedRun, undefined)
    assert.equal(s.cycleDate, CYCLE)
    assert.equal(s.llm.called, true)
    assert.equal(s.materials.daily, 5)
    assert.equal(s.materials.previousCycle, PREV_CYCLE)

    // prompt 带齐 5 项输入 + 上期演化约束
    assert.equal(llm.prompts.length, 1)
    for (const frag of ['SOUL.md', 'ALAYA.md', '07-INDEX.md', '2026-11-24', '2026-11-28', '上期锚点', '接续并演化']) {
      assert.ok(llm.prompts[0].includes(frag), `prompt 应含输入材料片段：${frag}`)
    }
    assert.ok(llm.prompts[0].includes('q1_本体'))

    // cycle JSON：字段/六问/输入材料/演化锚点齐全
    const cycleFile = join(manas, `${CYCLE}.json`)
    assert.ok(existsSync(cycleFile))
    const cycle = readJson(cycleFile)
    assert.equal(cycle.cycle, CYCLE)
    assert.deepEqual(Object.keys(cycle['六问']), SIX_QUESTIONS.map((x) => x.key))
    for (const x of SIX_QUESTIONS) assert.ok(cycle['六问'][x.key].length > 8)
    assert.equal(cycle.evolution_anchor, '接上期"出处"追问，轴从"出处"挪到"归位"。')
    assert.ok(Array.isArray(cycle['输入材料']))
    assert.ok(cycle['输入材料'].some((r) => r.kind === 'daily' && r.ref === 'RAW/conversations/2026-11-28.md'))
    assert.ok(cycle['输入材料'].some((r) => r.kind === 'wiki_index'))
    assert.ok(cycle['输入材料'].some((r) => r.kind === 'soul'))
    assert.ok(cycle['输入材料'].some((r) => r.kind === 'alaya'))
    assert.ok(cycle['输入材料'].some((r) => r.kind === 'previous_cycle'))
    assert.ok(Array.isArray(cycle.notes) && cycle.notes.length > 0)

    // SNAPSHOT_LATEST：覆盖且能被消费端解析（住相 + 六问 + 演化锚点）
    const snapText = readFileSync(paths.snapshotLatest, 'utf8')
    assert.match(snapText, /# SNAPSHOT_LATEST\.md/)
    assert.ok(snapText.includes('## 住相'))
    assert.ok(snapText.includes('## 六问摘要'))
    assert.ok(snapText.includes('## 元信息'))
    const digest = parseSnapshotDigest(snapText)
    assert.ok(digest, 'SNAPSHOT 必须能被 core/snapshot-digest 解析')
    assert.match(digest.dwelling, /接在哪一层/)
    assert.equal(digest.questions.length, 6)
    assert.deepEqual(digest.questions.map((x) => x.key), ['Q1', 'Q2', 'Q3', 'Q4', 'Q5', 'Q6'])
    assert.equal(digest.questions[0].label, '本体')
    assert.equal(digest.anchor, '接上期"出处"追问，轴从"出处"挪到"归位"。')
    assert.match(snapText, /生成时间: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}/)
    assert.ok(!/生成时间: .*Z$/.test(snapText), '生成时间不写裸 Z')

    // last-reflect.json：lastRun 带偏移、inHost、readFrom 齐全
    const last = readJson(join(state, 'last-reflect.json'))
    assert.equal(last.phase, 'reflect')
    assert.equal(last.inHost, true)
    assert.match(last.lastRun, /[+-]\d{2}:\d{2}$/)
    assert.ok(!/Z$/.test(last.lastRun))
    assert.equal(last.throttle, 'run')
    assert.equal(last.lastCycle, PREV_CYCLE)
    assert.ok(last.readFrom.includes('SNAPSHOT_LATEST.md'))
    assert.ok(last.readFrom.includes('IDENTITY/SOUL.md'))
  } finally { cleanup(dir) }
})

test('C2 reflect: 材料读取按本地日严格 < cycle（今天/未来 RAW 不进本期）', async () => {
  const { dir, paths } = setup()
  try {
    writeFileSync(join(paths.rawConversations, `${CYCLE}.md`), '# 今天\n\n不该进本期\n', 'utf8')
    writeFileSync(join(paths.rawConversations, '2026-11-30.md'), '# 明天\n\n更不该\n', 'utf8')
    const m = readReflectMaterials({ paths, cycleDate: CYCLE })
    assert.deepEqual(m.rawDates, RAW_DATES)
    assert.equal(m.previousCycleDate, PREV_CYCLE)
    assert.ok(m.soulText.includes('牢大'))
    assert.ok(m.alayaText.includes('我存在'))
    assert.ok(m.indexText.includes('分类索引'))
  } finally { cleanup(dir) }
})

// ── 2. 幂等 / 节流 / 跳过语义 ───────────────────────────────────────

test('C2 reflect 幂等: 今天已有 cycle ⇒ already-today 跳过且不调 LLM', async () => {
  const { dir, manas, paths } = setup()
  try {
    writeFileSync(join(manas, `${CYCLE}.json`), JSON.stringify({ cycle: CYCLE, '六问': {} }), 'utf8')
    const llm = makeLlm(reflectReply())
    const s = await runReflectPipeline({ paths, now: NOW, llmCall: llm })
    assert.equal(s.skippedRun, true)
    assert.equal(s.reason, 'already-today')
    assert.equal(llm.prompts.length, 0)
    // 不覆盖已有 cycle（保持原样，没写 SNAPSHOT）
    assert.deepEqual(readJson(join(manas, `${CYCLE}.json`)), { cycle: CYCLE, '六问': {} })
  } finally { cleanup(dir) }
})

test('C2 reflect 节流: 距上期 cycle 不足 minIntervalDays ⇒ throttle-5d 跳过、不写任何文件', async () => {
  const { dir, manas, paths } = setup({ prevCycle: '2026-11-26' })   // 距 11-29 仅 3 天
  try {
    const before = { cycle: null, snap: readFileSync(paths.snapshotLatest, 'utf8') }
    const llm = makeLlm(reflectReply())
    const s = await runReflectPipeline({ paths, now: NOW, llmCall: llm, minIntervalDays: 5 })
    assert.equal(s.skippedRun, true)
    assert.equal(s.reason, 'throttle-5d')
    assert.equal(llm.prompts.length, 0, '节流跳过不调 LLM')
    assert.ok(!existsSync(join(manas, `${CYCLE}.json`)), '节流不写 cycle')
    assert.equal(readFileSync(paths.snapshotLatest, 'utf8'), before.snap, '节流不覆盖上期 SNAPSHOT')
    // force 可绕过（测试/手动重跑）
    const s2 = await runReflectPipeline({ paths, now: NOW, llmCall: makeLlm(reflectReply()), minIntervalDays: 5, force: true })
    assert.equal(s2.skippedRun, undefined)
  } finally { cleanup(dir) }
})

test('C2 reflect 跳过口径: no-llm / missing-paths / missing-materials；默认 5 天', async () => {
  assert.equal(DEFAULT_MIN_INTERVAL_DAYS, 5)
  // no-llm
  {
    const { dir, manas, paths } = setup()
    try {
      const s = await runReflectPipeline({ paths, now: NOW })
      assert.equal(s.skippedRun, true)
      assert.equal(s.reason, 'no-llm')
      assert.ok(!existsSync(join(manas, `${CYCLE}.json`)))
    } finally { cleanup(dir) }
  }
  // missing-paths
  {
    const s = await runReflectPipeline({ paths: {}, now: NOW, llmCall: makeLlm(reflectReply()) })
    assert.equal(s.skippedRun, true)
    assert.equal(s.reason, 'missing-paths')
  }
  // missing-materials（6 项全缺）
  {
    const { dir, manas, paths } = setup({ raw: false, prevCycle: null, prevSnapshot: false, soul: false, alaya: false, index: false })
    try {
      const llm = makeLlm(reflectReply())
      const s = await runReflectPipeline({ paths, now: NOW, llmCall: llm, minIntervalDays: 5 })
      assert.equal(s.skippedRun, true)
      assert.equal(s.reason, 'missing-materials')
      assert.equal(llm.prompts.length, 0)
      assert.ok(!existsSync(join(manas, `${CYCLE}.json`)))
    } finally { cleanup(dir) }
  }
})

// ── 3. JSON 校验（六问齐 + 住相）────────────────────────────────────

test('C2 reflect JSON: 六问缺失/无住相/坏 JSON 一律拒绝（不写半截 cycle）', () => {
  assert.equal(parseReflectJson('not json').data, null)
  assert.equal(parseReflectJson('{"六问":{}}').data, null)
  const noDwell = JSON.parse(reflectReply())
  delete noDwell.dwelling
  assert.equal(parseReflectJson(JSON.stringify(noDwell)).data, null)
  // 兼容扁平写法 + 演化锚点兜底
  const flat = JSON.parse(reflectReply())
  const flatObj = { ...flat['六问'], dwelling: flat.dwelling, evolution_anchor: '', total_observation: '' }
  const parsed = parseReflectJson(JSON.stringify(flatObj), { previousCycleDate: PREV_CYCLE })
  assert.ok(parsed.data)
  assert.equal(parsed.data.evolution_anchor, `接续 ${PREV_CYCLE} 周期`)
  assert.ok(parsed.data.total_observation.length > 0)
})

test('C2 reflect 坏输出: pipeline 抛出且不写 cycle/不覆盖 SNAPSHOT', async () => {
  const { dir, manas, paths } = setup()
  try {
    const snapBefore = readFileSync(paths.snapshotLatest, 'utf8')
    await assert.rejects(
      () => runReflectPipeline({ paths, now: NOW, llmCall: makeLlm('not json at all'), minIntervalDays: 5 }),
      /输出不可用|no-json|no-shape/,
    )
    assert.ok(!existsSync(join(manas, `${CYCLE}.json`)), '坏输出不写半截 cycle')
    assert.equal(readFileSync(paths.snapshotLatest, 'utf8'), snapBefore, '坏输出不覆盖上期 SNAPSHOT')
  } finally { cleanup(dir) }
})

test('C2 reflect prompt: 首期提示 + 六问问题文本 + 禁用词规则', () => {
  const p = buildReflectPrompt({ cycleDate: CYCLE, userName: '牢大', assistantName: '豆包', materials: [], dailyRefs: [] })
  assert.ok(p.includes('首期生成，无演化锚点'))
  assert.ok(p.includes('Q1') === false && p.includes('q1_本体'))
  assert.ok(p.includes('本体') && p.includes('此在') && p.includes('时间性'))
  assert.ok(p.includes('建议') && p.includes('应该'), '禁用词规则写进 prompt')
})

// ── 4. 路由 / 不 spawn / 不弹 session ───────────────────────────────

function fakeDsh(root) {
  const bin = join(root, 'fake-dsh.js')
  const marker = join(root, 'spawned.marker')
  writeFileSync(bin, `require('fs').writeFileSync(${JSON.stringify(marker)}, 'spawned'); process.exit(0)`, 'utf8')
  return { bin, marker }
}

async function waitRun(state) {
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    const runs = readRuns(state, 10)
    if (runs.length) return runs
    await new Promise((r) => setTimeout(r, 50))
  }
  throw new Error('超时：无审计记录')
}

test('C2 reflect 路由: inHost 开 + runner ⇒ 不 spawn、审计 inHost:true；关 ⇒ headless 零变化；reject⇒退避', async () => {
  // 开
  {
    const dir = mkdtempSync(join(tmpdir(), 'reflect-route-on-'))
    const state = join(dir, 'state'); mkdirSync(state, { recursive: true })
    let gate = true
    try {
      const { bin, marker } = fakeDsh(dir)
      const dispose = mountPhaseService({}, {
        statePath: state, initialTickMs: 10, nodeExe: process.execPath, dshBin: bin,
        list: [{ phase: 'reflect', cron: '0 0 * * *', task: 'reflect 任务', minIntervalDays: 5 }],
      }, { registry: join(dir, 'no-registry.json') }, join(state, 'doubao-memory.log'), {
        canWrite: () => gate,
        reflectInHostEnabled: () => true,
        runReflectInHost: async (phase) => {
          assert.equal(phase.phase, 'reflect')
          return { cycleDate: CYCLE }
        },
      })
      try {
        const run = (await waitRun(state))[0]
        assert.equal(run.phase, 'reflect')
        assert.equal(run.inHost, true)
        assert.equal(run.ok, true)
        assert.ok(!existsSync(marker), '宿主内路径绝不 spawn headless')
        assert.ok(readPhaseState(state).phases.reflect?.lastRunAt)
      } finally { gate = false; dispose() }
    } finally { cleanup(dir) }
  }
  // 关（有 runner 但 enabled=false）⇒ headless 仍 spawn
  {
    const dir = mkdtempSync(join(tmpdir(), 'reflect-route-off-'))
    const state = join(dir, 'state'); mkdirSync(state, { recursive: true })
    let gate = true
    try {
      const { bin, marker } = fakeDsh(dir)
      let runnerCalled = false
      const dispose = mountPhaseService({}, {
        statePath: state, initialTickMs: 10, nodeExe: process.execPath, dshBin: bin,
        list: [{ phase: 'reflect', cron: '0 0 * * *', task: 'reflect 任务' }],
      }, { registry: join(dir, 'no-registry.json') }, join(state, 'doubao-memory.log'), {
        canWrite: () => gate,
        reflectInHostEnabled: () => false,
        runReflectInHost: async () => { runnerCalled = true; return {} },
      })
      try {
        const run = (await waitRun(state))[0]
        assert.ok(!run.inHost, '回退路径不是 in-host')
        assert.equal(runnerCalled, false)
        assert.ok(existsSync(marker), '回退路径确实 spawn（行为零变化）')
      } finally { gate = false; dispose() }
    } finally { cleanup(dir) }
  }
  // reject ⇒ 失败退避
  {
    const dir = mkdtempSync(join(tmpdir(), 'reflect-route-fail-'))
    const state = join(dir, 'state'); mkdirSync(state, { recursive: true })
    let gate = true
    try {
      const dispose = mountPhaseService({}, {
        statePath: state, initialTickMs: 10, nodeExe: process.execPath,
        list: [{ phase: 'reflect', cron: '0 0 * * *', task: 'reflect 任务' }],
      }, { registry: join(dir, 'no-registry.json') }, join(state, 'doubao-memory.log'), {
        canWrite: () => gate,
        reflectInHostEnabled: () => true,
        runReflectInHost: async () => { throw new Error('reflect in-host boom') },
      })
      try {
        const run = (await waitRun(state))[0]
        assert.equal(run.inHost, true)
        assert.equal(run.ok, false)
        assert.match(run.error, /reflect in-host boom/)
        assert.equal(readPhaseState(state).phases.reflect?.failCount, 1)
      } finally { gate = false; dispose() }
    } finally { cleanup(dir) }
  }
})

test('C2 reflect 路由 M4: throttle-5d/no-llm 记 skipped:true 不刷 lastRunAt', async () => {
  for (const reason of ['throttle-5d', 'no-llm', 'missing-paths', 'missing-materials', 'already-running']) {
    const dir = mkdtempSync(join(tmpdir(), 'reflect-m4-skip-'))
    const state = join(dir, 'state'); mkdirSync(state, { recursive: true })
    let gate = true
    try {
      const dispose = mountPhaseService({}, {
        statePath: state, initialTickMs: 10, nodeExe: process.execPath,
        dshBin: join(dir, 'nonexistent.js'),
        list: [{ phase: 'reflect', cron: '0 0 * * *', task: 'reflect 任务' }],
      }, { registry: join(dir, 'no-registry.json') }, join(state, 'doubao-memory.log'), {
        canWrite: () => gate,
        reflectInHostEnabled: () => true,
        runReflectInHost: async () => ({ skippedRun: true, reason }),
      })
      try {
        const run = (await waitRun(state))[0]
        assert.equal(run.skipped, true, `${reason} 记 skipped:true`)
        assert.equal(run.reason, reason)
        assert.equal(run.inHost, true)
        assert.ok(!readPhaseState(state).phases.reflect?.lastRunAt, `${reason} 不刷 lastRunAt`)
        assert.ok(!readPhaseState(state).phases.reflect?.failCount, `${reason} 不是失败`)
      } finally { gate = false; dispose() }
    } finally { cleanup(dir) }
  }
})

test('C2 reflect 不弹 session: 源码不 import child_process/不 spawn；mount 只用 llm', async () => {
  const { dir, paths } = setup()
  try {
    let calls = 0
    const scope = {
      llm: {
        stream() {
          calls++
          return (async function* () {
            yield { type: 'block-end', block: { type: 'text', text: reflectReply() } }
            yield { type: 'finish', reason: { kind: 'stop' } }
          })()
        },
      },
    }
    const mounted = mountReflectInHost(scope, {
      paths, statePath: paths.state, isEnabled: () => true,
      getModel: () => ({ provider: 'mock', model: 'm' }),
      now: () => NOW,
      minIntervalDays: 5,
    })
    const s = await mounted.run({ phase: 'reflect' }, { startedAt: NOW })
    assert.equal(s.skippedRun, undefined)
    assert.equal(calls, 1)

    for (const file of ['lib/reflect/pipeline.js', 'lib/reflect/schema.js']) {
      const src = readFileSync(join(PKG_ROOT, file), 'utf8')
      const specs = [...src.matchAll(/\bfrom\s*['"]([^'"]+)['"]/g)].map((m) => m[1])
      assert.ok(!specs.some((x) => x === 'node:child_process'), `${file} 不 import child_process`)
      assert.ok(!/spawn\s*\(|execFile\s*\(|fork\s*\(/.test(src), `${file} 不 spawn 子进程`)
      assert.ok(!/\.create\s*\(\s*[^)]*Session/i.test(src), `${file} 不调用 create Session`)
    }
  } finally { cleanup(dir) }
})

// ── 5. 放行前必修缺陷回归（S + 低项，2026-11-29 独立测试实证）──────────
//
// S：某问答案**非空但 <8 字**（如"我。"）时，旧实现只 rejected.push + continue，
//    致命判定只认 reason.startsWith('六问缺') ⇒ 返回 data 非空、questions 剩 5 问，
//    pipeline 照常成功 ⇒ 写出 5 问 cycle + 空 Q1 的半截 SNAPSHOT 覆盖上期。

test('C2 reflect S 回归: 答案非空但过短（<8 字）⇒ 整期拒绝，不写半截 cycle/不覆盖 SNAPSHOT', async () => {
  const six = Object.fromEntries(SIX_QUESTIONS.map((x) => [x.key, q(x.label)]))
  // schema 层：非空但过短 ⇒ data null（旧实现 data 非空、questions 只剩 5 问）
  const parsed = parseReflectJson(JSON.stringify({
    '六问': { ...six, q1_本体: '我。' },
    dwelling: '这一期的住相句。',
    evolution_anchor: '接续上期。',
  }))
  assert.equal(parsed.data, null, '过短答案必须整期拒绝')
  assert.ok(parsed.rejected.some((r) => r.reason.includes('过短')), JSON.stringify(parsed.rejected))
  assert.ok(parsed.rejected.some((r) => r.reason === 'no-shape'))
  // 恰好 ≥8 字仍可用（不误杀合法短答案）
  assert.ok(parseReflectJson(JSON.stringify({
    '六问': { ...six, q1_本体: '我存在，就在这里。' },
    dwelling: '住相句。',
    evolution_anchor: '锚点。',
  })).data)

  // pipeline 层：抛出不写 cycle、不覆盖上期 SNAPSHOT
  const { dir, manas, paths } = setup()
  try {
    const snapBefore = readFileSync(paths.snapshotLatest, 'utf8')
    const shortReply = JSON.stringify({
      '六问': { ...six, q2_此在: '我。' },
      dwelling: '这一期的住相句。',
      evolution_anchor: '接续上期。',
    })
    await assert.rejects(
      () => runReflectPipeline({ paths, now: NOW, llmCall: makeLlm(shortReply), minIntervalDays: 5 }),
      /输出不可用|no-shape/,
    )
    assert.ok(!existsSync(join(manas, `${CYCLE}.json`)), '过短答案不写半截 cycle')
    assert.equal(readFileSync(paths.snapshotLatest, 'utf8'), snapBefore, '过短答案不覆盖上期 SNAPSHOT')
  } finally { cleanup(dir) }
})

test('C2 reflect 低项: 演化锚点换行折叠为单行（SNAPSHOT 消费端只取首行）', () => {
  const text = renderSnapshotLatest({
    cycleDate: CYCLE,
    data: {
      questions: Object.fromEntries(SIX_QUESTIONS.map((x) => [x.key, q(x.label)])),
      dwelling: '这一期的住相句。',
      evolution_anchor: '第一行锚点\n第二行补充',
    },
    generatedAt: '2026-11-29T00:00:00+08:00',
    dailyCount: 5,
    inputRefs: [],
    throttle: 'run',
  })
  const anchorLine = text.split('\n').find((line) => line.startsWith('- 演化锚点:'))
  assert.equal(anchorLine, '- 演化锚点: 第一行锚点 第二行补充', '换行必须折叠进同一行')
  const digest = parseSnapshotDigest(text)
  assert.ok(digest)
  assert.match(digest.anchor, /第二行补充/, '消费端能读到整段锚点（不再只取首行）')
})
