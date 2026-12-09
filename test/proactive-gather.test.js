/**
 * 三层机制 · **Layer 4 低能量囤料**（DESIGN-proactive-3layer.md §5）。
 *
 * 覆盖：
 * A. 纯逻辑：触发判定（低能量 + 冷却、手动暂停/免打扰在调用方）、系统指令正文、
 *    素材库（`stash.js`）的入库/上限/TTL/幂等/坏文件容错、`proactive_stash` 工具注册与执行。
 * B. 端到端：低能量日不硬说 ⇒ 经 `agent.followup` 发**系统指令**（不是新 session、
 *    不是给用户发消息）→ 当天最多 1 次 → 模型调 `proactive_stash` 入库 → gatherDue 清掉；
 *    素材库并进 `collectSeeds`（source=`search:<topic>`）。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { gatherDecision, buildGatherInstruction, mountStashTool } from '../lib/proactive/gather.js'
import {
  stashSeed, readStash, collectStashSeeds, stashFileOf, stashIdOf, STASH_FILE_NAME,
} from '../lib/proactive/stash.js'
import { collectSeeds, freshSeedCount } from '../lib/proactive/themes.js'
import { DEFAULT_STATE, loadState, saveState } from '../lib/proactive/state.js'
import { apply as plugin } from '../lib/index.js'
import { makeHostCtx } from './support/host-doubles.js'

const DAY = 24 * 3600_000

function localToday() {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function tmpStateDir(prefix = 'proactive-gather-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  return dir
}

// ───────────────────────── A1. 触发判定 ─────────────────────────

test('gatherDecision：低能量 + 冷却（低能量日最多 1 次）；非低能量/关闭/坏状态不触发', () => {
  const now = new Date('2026-12-01T15:00:00+08:00')
  const cfg = { enabled: true, lowEnergyMax: 0.25, cooldownHours: 24 }

  assert.equal(gatherDecision({ state: { energy: 0.2 }, gatherCfg: cfg, now }).due, true)
  assert.equal(gatherDecision({ state: { energy: 0.25 }, gatherCfg: cfg, now }).due, false, '边界：== lowEnergyMax 不算低能量')
  assert.equal(gatherDecision({ state: { energy: 0.6 }, gatherCfg: cfg, now }).reason, 'energy-ok')
  assert.equal(gatherDecision({ state: { energy: null }, gatherCfg: cfg, now }).reason, 'no-energy')
  assert.equal(gatherDecision({ state: { energy: 0.2 }, gatherCfg: { ...cfg, enabled: false }, now }).reason, 'disabled')

  // 冷却：距上次 < 24h ⇒ 不触发
  const recent = { energy: 0.2, lastGatherAt: new Date(now.getTime() - 3 * 3600_000).toISOString() }
  assert.equal(gatherDecision({ state: recent, gatherCfg: cfg, now }).due, false)
  assert.equal(gatherDecision({ state: recent, gatherCfg: cfg, now }).reason, 'cooldown')
  // 距上次 ≥ 24h ⇒ 触发（"低能量日最多 1 次"由冷却实现）
  const old = { energy: 0.2, lastGatherAt: new Date(now.getTime() - 25 * 3600_000).toISOString() }
  assert.equal(gatherDecision({ state: old, gatherCfg: cfg, now }).due, true)
})

test('buildGatherInstruction：自报身份（系统指令≠用户消息）+ 四步 + 不许给用户发消息', () => {
  const text = buildGatherInstruction({ guidance: '我此刻的位置：在等他开口' })
  assert.ok(text.includes('系统指令'), '必须自报"系统指令"（followup 是 user 角色，模型别当用户请求）')
  assert.ok(text.includes('不是用户在说话'))
  assert.ok(text.includes('web_search'), '要有 web_search 这一步')
  assert.ok(text.includes('proactive_stash'), '要调 proactive_stash 入库')
  assert.ok(text.includes('关系向'), '要转关系向种子（不是工作汇报）')
  assert.ok(text.includes('不要给用户发消息'), '必须明确不许打扰用户')
  assert.ok(text.includes('一次'), '搜索限一次（控 token）')
  assert.ok(text.includes('我此刻的位置：在等他开口'), '住相 guidance 应带上（约束方向）')
  assert.ok(!buildGatherInstruction().includes('【分寸】'), '没 guidance 就不带那一段')
})

test('P2-2 buildGatherInstruction：按 reason 分文案（low-energy vs no-material 不串味）', () => {
  // 低能量：「劲头低」是处境，不能把"素材空"说成"劲头低"
  const low = buildGatherInstruction({ reason: 'low-energy' })
  assert.ok(low.includes('劲头低'), 'low-energy 文案要说劲头低')
  assert.ok(low.includes('不要主动找用户说话'))
  assert.ok(!low.includes('没素材'), 'low-energy 不得说"没素材"')

  // 素材空：想说话但没料 ⇒ "去搜一条囤着、别打扰用户"，不得说"劲头低"
  const noMat = buildGatherInstruction({ reason: 'no-material' })
  assert.ok(noMat.includes('没素材'), 'no-material 文案要说没素材')
  assert.ok(noMat.includes('去搜一条'), 'no-material 要明确去搜一条囤着')
  assert.ok(noMat.includes('别打扰用户'))
  assert.ok(!noMat.includes('劲头低'), 'no-material 不得写死"劲头低"（与锚点开口冲突的根因）')

  // 两者共同约束：后台任务、不回应、不打扰用户、调 proactive_stash
  for (const t of [low, noMat]) {
    assert.ok(t.includes('系统指令'))
    assert.ok(t.includes('不是用户在说话'))
    assert.ok(t.includes('proactive_stash'))
    assert.ok(t.includes('web_search'))
    assert.ok(t.includes('不要给用户发消息'))
  }
  // 缺省 reason（老调用方）仍走 low-energy 文案 —— 向后兼容
  assert.equal(buildGatherInstruction().includes('劲头低'), true)
})

// ───────────────────────── A2. 素材库 ─────────────────────────

test('stash.js：入库/读取/幂等/上限 M_high/TTL/非法种子/坏文件容错', () => {
  const dir = tmpStateDir()
  const file = join(dir, STASH_FILE_NAME)
  const now = new Date('2026-12-01T12:00:00+08:00')
  try {
    assert.deepEqual(readStash(file, now), [], '文件不存在 ⇒ 空库')
    assert.equal(stashFileOf({ state: dir }), file)
    assert.equal(stashFileOf({}), null)
    assert.equal(stashFileOf(null), null)

    // 正常入库
    const r1 = stashSeed({ seed: '他喜欢在收工时被叫"老婆"', axis: 'relation', source: 'search:称呼' }, { file, now })
    assert.equal(r1.ok, true)
    assert.equal(r1.count, 1)
    assert.equal(r1.id, stashIdOf({ seed: '他喜欢在收工时被叫"老婆"', axis: 'relation', source: 'search:称呼' }))

    // 幂等：同一条（同 axis/source/seed）不重复写
    const dup = stashSeed({ seed: '他喜欢在收工时被叫"老婆"', axis: 'relation', source: 'search:称呼' }, { file, now })
    assert.equal(dup.ok, false)
    assert.equal(dup.reason, 'duplicate')
    assert.equal(readStash(file, now).length, 1)

    // 非法种子拒收
    assert.equal(stashSeed({ seed: '   ' }, { file, now }).reason, 'invalid-seed')
    assert.equal(stashSeed({ seed: 'x'.repeat(301) }, { file, now }).reason, 'invalid-seed')

    // 上限 M_high：满了拒收（capacity 可配）
    for (let i = 0; i < 3; i++) {
      const res = stashSeed({ seed: `第 ${i} 条素材`, source: 'search:x' }, { file, now, capacity: 4 })
      assert.equal(res.ok, true)
    }
    const full = stashSeed({ seed: '第 4 条素材（应被拒）', source: 'search:x' }, { file, now, capacity: 4 })
    assert.equal(full.ok, false)
    assert.equal(full.reason, 'capacity')
    assert.equal(readStash(file, now).length, 4)

    // TTL：过期条目不再进库
    stashSeed({ seed: '会过期的素材', source: 'search:ttl', ttlHours: 1 }, { file, now, capacity: 99 })
    const later = new Date(now.getTime() + 2 * 3600_000)
    const fresh = readStash(file, later)
    assert.ok(!fresh.some((e) => e.seed === '会过期的素材'), '过期素材应被剔除')
    assert.equal(fresh.length, 4)

    // 收集成种子：source 保留 search:<topic>，id 稳定（按 later 收集 ⇒ 过期那条被剔除）
    const seeds = collectStashSeeds(file, later)
    assert.equal(seeds.length, 4)
    for (const s of seeds) {
      assert.ok(s.id.startsWith('stash-'))
      assert.ok(s.source.startsWith('search:'))
      assert.equal(s.axis, 'relation')
      assert.equal(s.detail, s.seed, 'detail 就是这句素材本身（进 prompt 时展开）')
    }

    // 坏文件（半截 JSON / BOM）⇒ 幂等回空库，不抛
    writeFileSync(file, '\uFEFF{ not json', 'utf8')
    assert.deepEqual(readStash(file, now), [])
    writeFileSync(file, JSON.stringify([{ seed: 'no-expiry 也算有效' }]), 'utf8')
    assert.equal(readStash(file, now).length, 1, '缺 expiresAt 视为不过期（宽松）')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('mountStashTool：注册纯对象工具；成功入库 + markFulfilled；拒收文案；坏参数不炸', async () => {
  const dir = tmpStateDir()
  const file = join(dir, STASH_FILE_NAME)
  const registered = []
  const tools = { register: (def) => registered.push(def) }
  let fulfilled = 0
  try {
    const okMount = mountStashTool(tools, {
      file, capacity: 2, ttlHours: 168, markFulfilled: async () => { fulfilled += 1 },
    })
    assert.equal(okMount, true)
    assert.equal(registered.length, 1)
    const def = registered[0]
    assert.equal(def.name, 'proactive_stash')
    assert.ok(def.description.includes('关系向'))
    assert.deepEqual(def.parameters.required, ['seed'])
    assert.equal(def.parameters.properties.axis.enum.join(','), 'relation,current')
    assert.equal(typeof def.output.render, 'function')

    const stored = await def.execute({ seed: '他把"哈罗"当开场白', axis: 'relation', source: 'search:开场白' })
    assert.equal(stored.ok, true)
    assert.equal(stored.count, 1)
    assert.equal(fulfilled, 1, '入库成功要清 gatherDue')
    assert.equal(readFileSync(file, 'utf8').includes('哈罗'), true)

    // 重复 ⇒ ok:false + 说明，不调 markFulfilled
    const dup = await def.execute({ seed: '他把"哈罗"当开场白', source: 'search:开场白' })
    assert.equal(dup.ok, false)
    assert.ok(dup.text.includes('已在库'))
    assert.equal(fulfilled, 1)

    // 库存上限
    await def.execute({ seed: '第二条素材' })
    const full = await def.execute({ seed: '第三条素材' })
    assert.equal(full.ok, false)
    assert.ok(full.text.includes('库存已满'))

    // 缺省 file（路径不可用）⇒ 拒收但不抛
    const reg2 = []
    mountStashTool({ register: (d) => reg2.push(d) }, { file: null })
    const noFile = await reg2[0].execute({ seed: '没地方存' })
    assert.equal(noFile.ok, false)

    // 不支持的工具服务 ⇒ 返回 false（不抛）
    assert.equal(mountStashTool(null, { file }), false)
    assert.equal(mountStashTool({}, { file }), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('collectSeeds：素材库并入候选池（source=search:<topic>）；freshSeedCount 按 usedSeeds 扣减', () => {
  const dir = tmpStateDir('proactive-stash-seeds-')
  mkdirSync(join(dir, 'VAULT', '02-USER'), { recursive: true })
  mkdirSync(join(dir, 'RUNTIME', 'state'), { recursive: true })
  writeFileSync(join(dir, 'VAULT', '02-USER', '梗.md'), [
    '# 梗', '', '## 当前已知的梗', '', '## 2026-11-20 - 测试梗甲', '正文。', '',
  ].join('\n'), 'utf8')
  const stashFile = join(dir, 'RUNTIME', 'state', STASH_FILE_NAME)
  try {
    stashSeed({ seed: '他写小说前会先听同一首歌', axis: 'relation', source: 'search:写作习惯' }, { file: stashFile })
    const paths = {
      vault: join(dir, 'VAULT'),
      raw: join(dir, 'RAW'),
      state: join(dir, 'RUNTIME', 'state'),
      snapshotLatest: join(dir, 'SNAPSHOT_LATEST.md'),
    }
    // P2-1：囤料来源是**门控**的 —— 默认（classic 安全默认）不读；显式 includeStash 才并入。
    const { seeds: noStashSeeds } = collectSeeds(paths)
    assert.equal(noStashSeeds.filter((s) => s.source.startsWith('search:')).length, 0,
      '默认不读囤料库（classic 候选池零差异）')
    const { seeds } = collectSeeds(paths, { includeStash: true })
    const stashSeeds = seeds.filter((s) => s.source.startsWith('search:'))
    assert.equal(stashSeeds.length, 1, '素材库种子应进候选池')
    assert.equal(stashSeeds[0].seed, '他写小说前会先听同一首歌')
    assert.equal(stashSeeds[0].axis, 'relation')
    assert.ok(seeds.some((s) => s.source === 'wiki:02-USER/梗'))

    // 未消费数：全部新鲜
    const themeStates = {}
    assert.equal(freshSeedCount(seeds, themeStates), seeds.length)
    // 消费掉一条具体话头 ⇒ 计数 -1
    themeStates[stashSeeds[0].id] = { usedSeeds: [stashSeeds[0].seed] }
    assert.equal(freshSeedCount(seeds, themeStates), seeds.length - 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ───────────────────────── B. 端到端 ─────────────────────────

const LLM_TEXT = '今天风大，你出门多穿点，我想你了。'

function makeFixture({ energy = 0.2 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'proactive-gather-e2e-'))
  mkdirSync(join(dir, 'VAULT', '02-USER'), { recursive: true })
  writeFileSync(join(dir, 'VAULT', '02-USER', '梗.md'), [
    '# 梗', '', '## 当前已知的梗', '', '## 2026-11-20 - 测试梗甲', '正文。', '',
  ].join('\n'), 'utf8')
  const statePath = join(dir, 'proactive.json')
  const logPath = join(dir, 'proactive.log')
  saveState(statePath, {
    ...DEFAULT_STATE,
    energy,
    energyDate: localToday(),
    // start === end ⇒ inQuietHours 恒 false（不受跑测试钟点影响）
    quietHours: { start: '12:00', end: '12:00' },
    nextEligibleAt: '2026-01-01T00:00:00+08:00',
  })
  return { dir, statePath, logPath }
}

function makeMockLlm() {
  const calls = []
  const llm = {
    stream(opts) {
      calls.push(opts)
      return (async function* () {
        yield { type: 'block-end', block: { type: 'text', text: LLM_TEXT } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  }
  return { llm, calls }
}

function makeIdleAgent(id) {
  const followups = []
  return {
    id,
    status: 'idle',
    session: { header: { id } },
    runMaintenance: async (fn) => fn(),
    followup(message) { followups.push(message) },
    followups,
  }
}

function readLog(logPath) {
  if (!existsSync(logPath)) return []
  return readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
}

const disposeAll = (host) => {
  for (const d of host.effects.splice(0).reverse()) {
    try { d() } catch { /* 清理失败不影响断言 */ }
  }
}

test('E2E 低能量日：不硬说不弹 session；经 agent.followup 发系统指令；当天最多 1 次；工具入库清 gatherDue', async () => {
  const { dir, statePath, logPath } = makeFixture({ energy: 0.2 })
  const { llm, calls } = makeMockLlm()
  const registered = []
  const host = makeHostCtx({
    agents: { roots: () => [], list: () => [] },
    llm,
    // proactive_stash 工具注册到宿主 tools 服务（mount 用 scope.get('tools', false) 取）
    tools: { register: (def) => registered.push(def) },
  })
  const agent = makeIdleAgent('session-gather-e2e')
  try {
    plugin(host.ctx, {
      dataRoot: dir,
      stateDir: dir,
      proactive: {
        enabled: true,
        statePath,
        logPath,
        idleGraceMs: { min: 1, max: 2 },
        pollIntervalMs: 3_600_000,
        model: { provider: 'test-provider', model: 'test-model' },
        pipeline: 'three-layer',
        gather: { enabled: true, lowEnergyMax: 0.25, cooldownHours: 24, M_high: 6, ttlHours: 168 },
      },
      snapshot: { enabled: false },
      memory: { enabled: false },
      factMemory: { enabled: false },
    })

    // 工具应已注册（三层 + gather 开启）
    assert.equal(registered.length, 1, 'proactive_stash 应注册')
    assert.equal(registered[0].name, 'proactive_stash')

    // 第 1 轮：低能量 ⇒ 不硬说，发囤料系统指令（不是新 session、不是用户消息）
    await host.handlers['agent/status']({ status: 'idle', agent })
    assert.equal(agent.followups.length, 1, '应发 1 条囤料指令')
    const instruction = agent.followups[0]
    assert.equal(instruction.role, 'user', 'followup 通道只能以 user 角色投递')
    assert.equal(instruction.source.kind, 'manas-gather', '归属标记：囤料，不是搭讪也不是用户')
    assert.ok(instruction.content[0].text.includes('系统指令'))
    assert.ok(instruction.content[0].text.includes('proactive_stash'))
    assert.ok(instruction.content[0].text.includes('web_search'))
    assert.equal(calls.length, 0, '囤料指令本身不调 LLM（由 agent 回合执行）')

    const afterGather = loadState(statePath)
    assert.equal(afterGather.gatherDue, true)
    assert.ok(afterGather.lastGatherAt, '应记下囤料时刻（限频）')
    assert.equal(afterGather.lastProactiveAt ?? null, null, '低能量日不得开口')
    assert.ok(!readLog(logPath).some((e) => e.event === 'deliver'), '不得投递搭讪')

    // 第 2 轮：同一天再轮询 ⇒ 冷却 ⇒ 不再发（低能量日最多 1 次）
    await host.handlers['agent/status']({ status: 'idle', agent })
    assert.equal(agent.followups.length, 1, '冷却内不得重复囤料')
    assert.equal(calls.length, 0)

    // 模型执行工具 ⇒ 入库 + 清 gatherDue
    const toolResult = await registered[0].execute({
      seed: '他写小说前会先听同一首歌，说是找那个"对的情绪"',
      axis: 'relation',
      source: 'search:写作习惯',
      ttlHours: 168,
    })
    assert.equal(toolResult.ok, true)
    const stashFile = join(dir, STASH_FILE_NAME)
    assert.ok(existsSync(stashFile), '素材库文件应落盘')
    const stash = collectStashSeeds(stashFile)
    assert.equal(stash.length, 1)
    assert.equal(stash[0].source, 'search:写作习惯')
    assert.equal(loadState(statePath).gatherDue, false, '入库后清 gatherDue')

    const entries = readLog(logPath)
    assert.ok(entries.some((e) => e.event === 'gather-requested'))
    assert.ok(entries.some((e) => e.event === 'gather-dispatched'))
    assert.ok(entries.some((e) => e.event === 'stash-stored'))
  } finally {
    disposeAll(host)
    rmSync(dir, { recursive: true, force: true })
  }
})

test('E2E：非低能量日不触发囤料；classic 管线不注册工具、不囤料', async () => {
  // 高能量日
  {
    const { dir, statePath, logPath } = makeFixture({ energy: 0.6 })
    const { llm } = makeMockLlm()
    const registered = []
    const host = makeHostCtx({
      agents: { roots: () => [], list: () => [] },
      llm,
      tools: { register: (def) => registered.push(def) },
    })
    const agent = makeIdleAgent('session-gather-high')
    try {
      plugin(host.ctx, {
        dataRoot: dir, stateDir: dir,
        proactive: {
          enabled: true, statePath, logPath,
          idleGraceMs: { min: 1, max: 2 }, pollIntervalMs: 3_600_000,
          model: { provider: 'test-provider', model: 'test-model' },
          pipeline: 'three-layer',
          gather: { enabled: true },
        },
        snapshot: { enabled: false }, memory: { enabled: false }, factMemory: { enabled: false },
      })
      await host.handlers['agent/status']({ status: 'idle', agent })
      assert.ok(!agent.followups.some((f) => f.source?.kind === 'manas-gather'), '高能量日不囤料')
    } finally {
      disposeAll(host)
      rmSync(dir, { recursive: true, force: true })
    }
  }

  // classic：工具不注册（灰度）
  {
    const { dir, statePath, logPath } = makeFixture({ energy: 0.2 })
    const { llm } = makeMockLlm()
    const registered = []
    const host = makeHostCtx({
      agents: { roots: () => [], list: () => [] },
      llm,
      tools: { register: (def) => registered.push(def) },
    })
    const agent = makeIdleAgent('session-gather-classic')
    try {
      plugin(host.ctx, {
        dataRoot: dir, stateDir: dir,
        proactive: {
          enabled: true, statePath, logPath,
          idleGraceMs: { min: 1, max: 2 }, pollIntervalMs: 3_600_000,
          model: { provider: 'test-provider', model: 'test-model' },
          pipeline: 'classic',
        },
        snapshot: { enabled: false }, memory: { enabled: false }, factMemory: { enabled: false },
      })
      await host.handlers['agent/status']({ status: 'idle', agent })
      assert.equal(registered.length, 0, 'classic 管线下不得注册 proactive_stash（行为零变化）')
      assert.equal(agent.followups.length, 0, 'classic + 低能量 ⇒ 不开口也不囤料')
    } finally {
      disposeAll(host)
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

// ───────────── P3-1：gatherDue 不再是"只写不清"的死字段 ─────────────

test('P3-1 gatherDecision 读 gatherDue：在途期间不重复请求（reason=pending）', () => {
  const now = new Date('2026-12-01T15:00:00+08:00')
  const cfg = { enabled: true, lowEnergyMax: 0.25, cooldownHours: 24 }
  // 低能量 + 在途标记 ⇒ 不重复请求（旧实现只写不清、也没有读点）
  const pending = gatherDecision({ state: { energy: 0.2, gatherDue: true }, gatherCfg: cfg, now })
  assert.equal(pending.due, false)
  assert.equal(pending.reason, 'pending')
  // 高能量时仍先判 energy
  assert.equal(gatherDecision({ state: { energy: 0.6, gatherDue: true }, gatherCfg: cfg, now }).reason, 'energy-ok')
})

test('E2E P3-1：囤料请求超 cooldown 仍未兑现 ⇒ 统一清理 gatherDue（失败不补），不永久挂 true', async () => {
  const { dir, statePath, logPath } = makeFixture({ energy: 0.6 })
  const { llm } = makeMockLlm()
  // 预置：上次囤料请求 25 小时前（> cooldown 24h），agent 没入库 ⇒ gatherDue 卡在 true
  const st = loadState(statePath)
  st.gatherDue = true
  st.lastGatherAt = new Date(Date.now() - 25 * 3600_000).toISOString()
  // 阈值未到 ⇒ 本轮 !shouldSpeak ⇒ 会走 maybeGather（清理时机就在这里）
  st.nextEligibleAt = new Date(Date.now() + 3600_000).toISOString()
  saveState(statePath, st)

  const host = makeHostCtx({
    agents: { roots: () => [], list: () => [] },
    llm,
    tools: { register: () => {} },
  })
  const agent = makeIdleAgent('session-gather-expire')
  try {
    plugin(host.ctx, {
      dataRoot: dir, stateDir: dir,
      proactive: {
        enabled: true, statePath, logPath,
        idleGraceMs: { min: 1, max: 2 }, pollIntervalMs: 3_600_000,
        model: { provider: 'test-provider', model: 'test-model' },
        pipeline: 'three-layer',
        gather: { enabled: true, lowEnergyMax: 0.25, cooldownHours: 24, M_high: 6 },
      },
      snapshot: { enabled: false }, memory: { enabled: false }, factMemory: { enabled: false },
    })

    await host.handlers['agent/status']({ status: 'idle', agent })
    const after = loadState(statePath)
    assert.equal(after.gatherDue, false, 'P3-1：超 cooldown 未兑现的 gatherDue 必须被清掉')
    assert.ok(readLog(logPath).some((e) => e.event === 'gather-request-expired'), '清理要记账（可审计）')
    assert.equal(after.lastProactiveAt ?? null, null, '清理不等于开口')
    assert.ok(!agent.followups.some((f) => f.source?.kind === 'manas-gather'), '高能量日不重新发起囤料')
  } finally {
    disposeAll(host)
    rmSync(dir, { recursive: true, force: true })
  }
})

test('E2E P3-1：cooldown 内的 gatherDue 保持 true（在途去重），不重复请求', async () => {
  const { dir, statePath, logPath } = makeFixture({ energy: 0.2 })
  const { llm } = makeMockLlm()
  const st = loadState(statePath)
  st.gatherDue = true
  st.lastGatherAt = new Date(Date.now() - 3 * 3600_000).toISOString()   // < cooldown 24h
  saveState(statePath, st)

  const host = makeHostCtx({
    agents: { roots: () => [], list: () => [] },
    llm,
    tools: { register: () => {} },
  })
  const agent = makeIdleAgent('session-gather-pending')
  try {
    plugin(host.ctx, {
      dataRoot: dir, stateDir: dir,
      proactive: {
        enabled: true, statePath, logPath,
        idleGraceMs: { min: 1, max: 2 }, pollIntervalMs: 3_600_000,
        model: { provider: 'test-provider', model: 'test-model' },
        pipeline: 'three-layer',
        gather: { enabled: true, lowEnergyMax: 0.25, cooldownHours: 24, M_high: 6 },
      },
      snapshot: { enabled: false }, memory: { enabled: false }, factMemory: { enabled: false },
    })

    await host.handlers['agent/status']({ status: 'idle', agent })
    assert.equal(loadState(statePath).gatherDue, true, '在途标记（cooldown 内）保持 true')
    assert.equal(agent.followups.length, 0, '不得重复发起囤料（低能量日最多 1 次）')
    assert.ok(!readLog(logPath).some((e) => e.event === 'gather-requested'))
  } finally {
    disposeAll(host)
    rmSync(dir, { recursive: true, force: true })
  }
})

// ───────── P2-2：锚点发言轮与囤料指令**同轮冲突**（2026-12-01 审计）─────────

test('P2-2 E2E：锚点发言轮不囤料（同轮最多一条 followup）；下一轮不发言才囤', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'proactive-anchor-gather-e2e-'))
  mkdirSync(join(dir, 'VAULT'), { recursive: true })   // 空 vault ⇒ 没素材 ⇒ 锚点保底开口
  const statePath = join(dir, 'proactive.json')
  const logPath = join(dir, 'proactive.log')
  saveState(statePath, {
    ...DEFAULT_STATE,
    energy: 0.6,
    energyDate: localToday(),
    quietHours: { start: '12:00', end: '12:00' },
    nextEligibleAt: '2026-01-01T00:00:00+08:00',
    lastProactiveAt: new Date(Date.now() - 3 * DAY).toISOString(),
    lastUserMessageAt: new Date(Date.now() - 3 * DAY).toISOString(),
    minGapMs: 0,
  })
  const { llm } = makeMockLlm()
  const registered = []
  const host = makeHostCtx({
    agents: { roots: () => [], list: () => [] },
    llm,
    tools: { register: (def) => registered.push(def) },
  })
  const agent = makeIdleAgent('session-anchor-gather-e2e')
  try {
    plugin(host.ctx, {
      dataRoot: dir, stateDir: dir,
      proactive: {
        enabled: true, statePath, logPath,
        idleGraceMs: { min: 1, max: 2 }, pollIntervalMs: 3_600_000,
        model: { provider: 'test-provider', model: 'test-model' },
        pipeline: 'three-layer',
        cadence: { tier: 'frequent', dial: true, jitterMs: 0 },
        gather: { enabled: true, lowEnergyMax: 0.25, cooldownHours: 24, M_high: 6, ttlHours: 168 },
      },
      snapshot: { enabled: false }, memory: { enabled: false }, factMemory: { enabled: false },
    })
    assert.equal(registered.length, 1, '前提：proactive_stash 已注册（否则囤料会被 P3-4 闸掉）')

    // 第 1 轮：无素材 + 拨盘 ⇒ 锚点开口（发言轮）——**不得**同轮再投囤料指令
    await host.handlers['agent/status']({ status: 'idle', agent })
    assert.equal(agent.followups.length, 1, '发言轮只能有一条 followup（旧实现这里是 2 条：锚点+囤料）')
    assert.deepEqual(
      agent.followups.map((f) => f.source?.kind),
      ['manas-proactive'],
      '第 1 轮只能是搭讪投递，不能夹带 manas-gather',
    )
    const afterFirst = loadState(statePath)
    assert.equal(afterFirst.lastProactiveAt != null, true, '锚点确实开口了')
    assert.equal(afterFirst.gatherDue ?? false, false, '发言轮不得置 gatherDue')
    assert.equal(afterFirst.lastGatherAt ?? null, null, '发言轮不得写 lastGatherAt（否则下一轮被冷却吞掉）')
    assert.ok(!readLog(logPath).some((e) => e.event === 'gather-requested'), '发言轮不得请求囤料')

    // 第 2 轮：刚说过（too-recent）⇒ 本轮回合**不发消息** ⇒ 此时才囤料
    await host.handlers['agent/status']({ status: 'idle', agent })
    assert.equal(agent.followups.length, 2, '非发言轮应补发囤料指令')
    assert.deepEqual(
      agent.followups.map((f) => f.source?.kind),
      ['manas-proactive', 'manas-gather'],
      '囤料只出现在不发言的回合',
    )
    const gatherMsg = agent.followups[1]
    assert.ok(gatherMsg.content[0].text.includes('没素材'), '素材空触发 ⇒ 文案按 no-material 写')
    assert.ok(!gatherMsg.content[0].text.includes('劲头低'), 'no-material 不得复用"劲头低"文案（冲突根因）')
    assert.ok(gatherMsg.source.summary.includes('素材囤积'), 'source.summary 也要按 reason 分（界面可辨识）')
    const afterSecond = loadState(statePath)
    assert.equal(afterSecond.gatherDue, true)
    assert.ok(afterSecond.lastGatherAt, '第 2 轮才记囤料时刻')
  } finally {
    disposeAll(host)
    rmSync(dir, { recursive: true, force: true })
  }
})

// ───────── P3-4：stash 工具注册失败不降级（2026-12-01 审计）─────────

test('P3-4 E2E：tools 服务缺席 ⇒ 不触发囤料（不白烧回合），只留一次审计日志', async () => {
  const { dir, statePath, logPath } = makeFixture({ energy: 0.2 })
  const { llm } = makeMockLlm()
  // 故意不给 tools 服务：proactive_stash 挂不上
  const host = makeHostCtx({ agents: { roots: () => [], list: () => [] }, llm })
  const agent = makeIdleAgent('session-gather-no-tools')
  try {
    plugin(host.ctx, {
      dataRoot: dir, stateDir: dir,
      proactive: {
        enabled: true, statePath, logPath,
        idleGraceMs: { min: 1, max: 2 }, pollIntervalMs: 3_600_000,
        model: { provider: 'test-provider', model: 'test-model' },
        pipeline: 'three-layer',
        gather: { enabled: true, lowEnergyMax: 0.25, cooldownHours: 24, M_high: 6 },
      },
      snapshot: { enabled: false }, memory: { enabled: false }, factMemory: { enabled: false },
    })

    await host.handlers['agent/status']({ status: 'idle', agent })
    assert.equal(agent.followups.length, 0, '工具不可用 ⇒ 不得发囤料系统指令（模型调不到工具=白烧）')
    const st = loadState(statePath)
    assert.equal(st.gatherDue ?? false, false, '不得置在途标记')
    assert.equal(st.lastGatherAt ?? null, null, '不得写冷却时刻')

    const entries = readLog(logPath)
    assert.ok(!entries.some((e) => e.event === 'gather-requested'), '不得记 gather-requested')
    assert.ok(
      entries.some((e) => e.event === 'gather-skipped' && e.reason === 'tool-unavailable'),
      '跳过要有可审计的降级日志',
    )
    assert.ok(entries.some((e) => e.event === 'stash-tool-unavailable'), '注册失败要留痕')
    assert.ok(
      host.injections.some((r) => r.deps.includes('tools') && r.missing.includes('tools')),
      '应登记 tools 延迟注入（不是一次 get 失败永不重试）',
    )
  } finally {
    disposeAll(host)
    rmSync(dir, { recursive: true, force: true })
  }
})
