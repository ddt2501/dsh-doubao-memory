/**
 * **P2-1 / P2-3 / P2-5 回归（2026-12-01 审计）**：囤料素材的"进池 → 被选中 → 被消费"链路。
 *
 * | 项 | 缺陷 | 修法 |
 * |---|---|---|
 * | P2-1 | `collectSeeds` 无条件并入 stash 源 ⇒ classic 也读，"零差异"被破 | 门控：`includeStash:true`（三层 + gather）才读 |
 * | P2-3 | stash 种子追加最后、同分吃稳定排序亏；`keepRelationLine` 过滤 ⇒ 囤了永远不被选中 | `scoreThemes` 给 `search:` 来源 +20（有 TTL，囤了就该被消费） |
 * | P2-5 | 被 `keepRelationLine` 过滤的 stash 种子仍占 M_high 名额 | 入库即套同一过滤器（不通过 ⇒ 拒收 `off-topic`）；容量只数关系向条目 |
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  collectSeeds, scoreThemes, selectTheme, STASH_SOURCE_BONUS,
} from '../lib/proactive/themes.js'
import {
  stashSeed, collectStashSeeds, readStash, writeStash, stashIdOf, STASH_FILE_NAME,
} from '../lib/proactive/stash.js'
import { mountStashTool } from '../lib/proactive/gather.js'
import { DEFAULT_STATE, loadState, saveState } from '../lib/proactive/state.js'
import { apply as plugin } from '../lib/index.js'
import { makeHostCtx } from './support/host-doubles.js'

const STASH_SEED_TEXT = 'STASH-UNIQUE-他喜欢在雨天写小说，说雨声像节拍器。'

function localToday() {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function readLog(logPath) {
  if (!existsSync(logPath)) return []
  return readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
}

function tmpDir(prefix = 'proactive-stash-consumption-') {
  return mkdtempSync(join(tmpdir(), prefix))
}

// ───────────────────────── P2-1：来源门控 ─────────────────────────

test('P2-1：collectSeeds 默认不读囤料库（classic 安全默认）；includeStash:true 才并入', () => {
  const dir = tmpDir('proactive-stash-gate-')
  try {
    mkdirSync(join(dir, 'VAULT', '02-USER'), { recursive: true })
    writeFileSync(join(dir, 'VAULT', '02-USER', '梗.md'), [
      '# 梗', '', '## 当前已知的梗', '', '## 2026-11-20 - 测试梗甲', '正文。', '',
    ].join('\n'), 'utf8')
    const stashFile = join(dir, 'proactive-stash.json')
    stashSeed({ seed: STASH_SEED_TEXT, axis: 'relation', source: 'search:写作习惯' }, { file: stashFile })

    const paths = {
      vault: join(dir, 'VAULT'),
      raw: join(dir, 'RAW'),
      state: dir,
      snapshotLatest: join(dir, 'SNAPSHOT_LATEST.md'),
    }
    const classicView = collectSeeds(paths)
    assert.equal(classicView.seeds.filter((s) => String(s.source).startsWith('search:')).length, 0,
      'P2-1：classic（默认不传 includeStash）候选池不得含 stash 种子')
    assert.ok(classicView.seeds.some((s) => s.source === 'wiki:02-USER/梗'), '四块地基照常')

    const threeLayerView = collectSeeds(paths, { includeStash: true })
    const stashSeeds = threeLayerView.seeds.filter((s) => String(s.source).startsWith('search:'))
    assert.equal(stashSeeds.length, 1, '三层显式 includeStash ⇒ 囤料进候选池')
    assert.equal(stashSeeds[0].seed, STASH_SEED_TEXT)
    // 显式 false 也不读
    assert.equal(collectSeeds(paths, { includeStash: false }).seeds.filter((s) => String(s.source).startsWith('search:')).length, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ───────────────────────── P2-3：公平打分 / 被选中 ─────────────────────────

test('P2-3：scoreThemes 给 search: 来源公平加分；selectTheme 真的会选中库存素材', () => {
  const now = '2026-12-01T15:00:00+08:00'
  const wikiSeeds = [
    { id: 'wiki-1', seed: '2026-11-20 他的口头禅', detail: 'x', axis: 'relation', source: 'wiki:02-USER/梗' },
    { id: 'wiki-2', seed: '2026-11-21 他喜欢的东西', detail: 'x', axis: 'relation', source: 'wiki:02-USER/偏好' },
  ]
  const stashObj = {
    id: stashIdOf({ seed: STASH_SEED_TEXT, axis: 'relation', source: 'search:写作习惯' }),
    seed: STASH_SEED_TEXT,
    detail: STASH_SEED_TEXT,
    axis: 'relation',
    source: 'search:写作习惯',
  }
  // 同分竞争：stash 追加在**最后**（旧实现吃稳定排序亏）
  const seeds = [...wikiSeeds, stashObj]
  const scored = scoreThemes(seeds, {}, { currentAxis: 'relation', now })
  const stashScored = scored.find((s) => s.seed.id === stashObj.id)
  const wikiScored = scored.find((s) => s.seed.id === 'wiki-1')
  assert.ok(stashScored && wikiScored)
  assert.equal(stashScored.score - wikiScored.score, STASH_SOURCE_BONUS,
    `囤料来源应获得 +${STASH_SOURCE_BONUS} 公平加分`)

  const picked = selectTheme(seeds, {}, { currentAxis: 'relation', now })
  assert.equal(picked.seed.id, stashObj.id, 'P2-3：库存素材应被真正选中（不是永远排最后）')

  // 加分别破坏既有的排除规则：冷却中 / 该话头已消费过的照旧排除
  const cooling = { [stashObj.id]: { id: stashObj.id, stage: 'cooling', saidTimes: 3, lastSaidAt: now, usedSeeds: [] } }
  assert.ok(!scoreThemes(seeds, cooling, { currentAxis: 'relation', now }).some((s) => s.seed.id === stashObj.id),
    '冷却中的 stash 种子不得因加分复活')
  const consumed = { [stashObj.id]: { id: stashObj.id, stage: 'introduced', saidTimes: 1, lastSaidAt: null, usedSeeds: [STASH_SEED_TEXT] } }
  assert.ok(!scoreThemes(seeds, consumed, { currentAxis: 'relation', now }).some((s) => s.seed.id === stashObj.id),
    '已消费过的话头不得因加分复活')
})

// ───────────────────────── P2-5：入库过滤 / 容量 ─────────────────────────

test('P2-5：事务腔 stash 入库即拒收（off-topic），不占容量；老文件里的坏条目不计名额', () => {
  const dir = tmpDir('proactive-stash-offtopic-')
  try {
    const file = join(dir, STASH_FILE_NAME)
    // 1) 关系向照常入库
    const ok = stashSeed({ seed: '他收工时喜欢被叫老婆', axis: 'relation', source: 'search:称呼' }, { file })
    assert.equal(ok.ok, true)

    // 2) 事务/技术腔 ⇒ 入库时就拒收（与 collectSeeds 的 keepRelationLine 同一把尺子）
    const offTopic = stashSeed({ seed: '插件配置部署重启以后日志里不再报错', axis: 'relation', source: 'search:技术' }, { file })
    assert.equal(offTopic.ok, false)
    assert.equal(offTopic.reason, 'off-topic', 'P2-5：入库即过滤，明确告知原因')
    assert.equal(readStash(file).length, 1, '被拒的种子不得落盘')

    // 3) 老文件里的坏条目（历史遗留）不计容量名额
    const legacyBad = {
      id: 'legacy-bad', seed: '插件配置部署重启', axis: 'relation',
      source: 'search:legacy', createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    }
    writeStash(file, [legacyBad])
    const good1 = stashSeed({ seed: '他写小说前会先听同一首歌', source: 'search:写作习惯' }, { file, capacity: 2 })
    assert.equal(good1.ok, true, '坏条目不占名额（关系向条目 0/2）')
    assert.equal(good1.count, 1)
    const good2 = stashSeed({ seed: '他管我叫豆包时语气会软下来', source: 'search:称呼' }, { file, capacity: 2 })
    assert.equal(good2.ok, true)
    assert.equal(good2.count, 2)
    const good3 = stashSeed({ seed: '他熬夜写稿时会先倒一杯水', source: 'search:习惯' }, { file, capacity: 2 })
    assert.equal(good3.ok, false, '关系向条目满 2 ⇒ 拒收')
    assert.equal(good3.reason, 'capacity')
    assert.equal(good3.count, 2, 'count 只数关系向条目（不含坏条目）')

    // 4) 读侧仍有防御：collectStashSeeds 会带出坏条目，但 collectSeeds 会过滤掉
    const paths = {
      vault: join(dir, 'VAULT'), raw: join(dir, 'RAW'), state: dir,
      snapshotLatest: join(dir, 'SNAPSHOT_LATEST.md'),
    }
    const stashSeeds = collectSeeds(paths, { includeStash: true }).seeds.filter((s) => String(s.source).startsWith('search:'))
    assert.ok(!stashSeeds.some((s) => s.seed.includes('插件配置')), '读侧 keepRelationLine 仍过滤老坏条目')
    assert.equal(stashSeeds.length, 2)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('P2-5：proactive_stash 工具对事务腔种子给出明确拒收文案', async () => {
  const dir = tmpDir('proactive-stash-tool-offtopic-')
  try {
    const registered = []
    mountStashTool({ register: (d) => registered.push(d) }, { file: join(dir, STASH_FILE_NAME) })
    const res = await registered[0].execute({ seed: '插件配置部署重启以后日志正常', source: 'search:技术' })
    assert.equal(res.ok, false)
    assert.ok(res.text.includes('关系向'), `拒收文案应明确告知原因，实际：${res.text}`)
    assert.equal(res.count, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ───────────────── 端到端：库存素材真的被选中并消费（P2-3） / classic 不污染（P2-1） ─────────────────

const LLM_TEXT = '今天雨声很轻，你写小说的时候听见了吗？'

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

function makeFixture() {
  const dir = tmpDir('proactive-stash-e2e-')
  mkdirSync(join(dir, 'VAULT', '02-USER'), { recursive: true })
  writeFileSync(join(dir, 'VAULT', '02-USER', '梗.md'), [
    '# 梗', '', '## 当前已知的梗', '',
    '## 2026-11-20 - 测试梗甲', '第一条测试梗的正文。', '',
    '## 2026-11-21 - 测试梗乙', '第二条测试梗的正文。', '',
  ].join('\n'), 'utf8')
  const statePath = join(dir, 'proactive.json')
  const logPath = join(dir, 'proactive.log')
  saveState(statePath, {
    ...DEFAULT_STATE,
    energy: 0.6,
    energyDate: localToday(),
    quietHours: { start: '12:00', end: '12:00' },
    nextEligibleAt: '2026-01-01T00:00:00+08:00',
    minGapMs: 0,
  })
  // 预置库存素材（模拟"上一轮囤料入库了"）
  const stashFile = join(dir, STASH_FILE_NAME)
  const stashed = stashSeed({
    seed: STASH_SEED_TEXT, axis: 'relation', source: 'search:写作习惯', ttlHours: 168,
  }, { file: stashFile })
  assert.equal(stashed.ok, true, '前提：库存素材入库成功')
  return { dir, statePath, logPath, stashFile, stashId: stashed.id }
}

function mountPlugin(dir, statePath, logPath, llm, proactive) {
  const host = makeHostCtx({ agents: { roots: () => [], list: () => [] }, llm })
  plugin(host.ctx, {
    dataRoot: dir,
    stateDir: dir,
    proactive,
    snapshot: { enabled: false },
    memory: { enabled: false },
    factMemory: { enabled: false },
  })
  return host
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

const disposeAll = (host) => {
  for (const d of host.effects.splice(0).reverse()) {
    try { d() } catch { /* 清理失败不影响断言 */ }
  }
}

const baseProactive = (statePath, logPath, over = {}) => ({
  enabled: true,
  statePath,
  logPath,
  idleGraceMs: { min: 1, max: 2 },
  pollIntervalMs: 3_600_000,
  model: { provider: 'test-provider', model: 'test-model' },
  gather: { enabled: true },
  ...over,
})

test('E2E 三层：库存素材被选中 → 入队 → 投递 → advanceTheme 消费（stashSends 链路闭环）', async () => {
  const { dir, statePath, logPath, stashFile, stashId } = makeFixture()
  const { llm, calls } = makeMockLlm()
  const host = mountPlugin(dir, statePath, logPath, llm, baseProactive(statePath, logPath, { pipeline: 'three-layer' }))
  const agent = makeIdleAgent('session-stash-e2e')
  try {
    // 第 1 轮：选中库存素材（search: 来源）⇒ 入队，不生成
    await host.handlers['agent/status']({ status: 'idle', agent })
    const queued = loadState(statePath)
    assert.equal(queued.pending.length, 1, '应入队 1 条')
    assert.equal(queued.pending[0].seedId, stashId, 'P2-3：选中的必须是库存素材（不是永远排最后）')
    assert.equal(calls.length, 0)

    // 第 2 轮：到点重裁决 ⇒ 生成 + 投递 + 消费主题
    await host.handlers['agent/status']({ status: 'idle', agent })
    assert.equal(agent.followups.length, 1, '应投递 1 条')
    assert.equal(calls.length, 1, '生成一次')
    const prompt = calls[0]?.messages?.[0]?.content?.[0]?.text ?? ''
    assert.ok(prompt.includes(STASH_SEED_TEXT), '生成的 prompt 里必须带库存素材（真的被消费，不是摆着）')
    assert.equal(loadState(statePath).pending.length, 0, '发完应出队')

    const advanced = readLog(logPath).find((e) => e.event === 'theme-advance' && e.id === stashId)
    assert.ok(advanced, `P2-3：消费走 advanceTheme（stash id=${stashId}）`)
    // 素材库文件仍在（TTL 内），但该话头已被 advanceTheme 记进 usedSeeds ⇒ 不再进候选池
    assert.ok(existsSync(stashFile))
  } finally {
    disposeAll(host)
    rmSync(dir, { recursive: true, force: true })
  }
})

test('E2E classic：已有 stash 文件也**不读**（候选池零污染 / 零差异）', async () => {
  const { dir, statePath, logPath } = makeFixture()
  const { llm, calls } = makeMockLlm()
  const host = mountPlugin(dir, statePath, logPath, llm, baseProactive(statePath, logPath, { pipeline: 'classic' }))
  const agent = makeIdleAgent('session-stash-classic')
  try {
    await host.handlers['agent/status']({ status: 'idle', agent })
    assert.equal(agent.followups.length, 1, 'classic 立即投递（行为不变）')
    assert.equal(calls.length, 1)
    const prompt = calls[0]?.messages?.[0]?.content?.[0]?.text ?? ''
    assert.ok(!prompt.includes('STASH-UNIQUE'), 'P2-1：classic 候选池不得被 stash 源污染')
    assert.equal(loadState(statePath).pending.length, 0, 'classic 不写队列')
    assert.ok(!readLog(logPath).some((e) => e.pendingEnqueued), 'classic 不得有入队日志')
    // 对照：三层管线时同一份 stash 文件是会被读的（证明这条断言不是恒真）
    const threeSeeds = collectSeeds({ vault: join(dir, 'VAULT'), raw: join(dir, 'RAW'), state: dir },
      { includeStash: true }).seeds
    assert.ok(threeSeeds.some((s) => s.seed === STASH_SEED_TEXT), '前提：三层视角下 stash 种子确实存在')
  } finally {
    disposeAll(host)
    rmSync(dir, { recursive: true, force: true })
  }
})
