/**
 * **P2-4（2026-12-01 审计）：无素材输出不得编造具体事实。**
 *
 * 病根：锚点保底开口时 `materialBlock` 为空，旧 `validate()` 只拦 5 个禁句 /
 * 事务词 ⇒ 模型仍能写出"你昨天说的那份东西"这种**具体事实断言**，
 * 读起来像"我真的记得"，是最伤信任的一类编造。
 *
 * 本文件覆盖：
 * 1. `validate(text, {hasMaterial:false})` 拦截具体指涉（人/事/日期/指示代词+对象）；
 * 2. 泛问候 / 表达惦记**不误杀**；`hasMaterial:true` 时行为零变化（有素材不查这张表）；
 * 3. `buildPrompt` 有显式硬约束（提示词层）；
 * 4. E2E：无素材锚点轮 + 模型编造 ⇒ 整条不投递（宁可不说话）。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { validate, buildPrompt } from '../lib/proactive/llm.js'
import { localDate } from '../lib/proactive/decide.js'
import { DEFAULT_STATE, loadState, saveState } from '../lib/proactive/state.js'
import { apply as plugin } from '../lib/index.js'
import { makeHostCtx } from './support/host-doubles.js'

function localToday() {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

// ─────────────────── 1. validate 硬闸 ───────────────────

test('P2-4 validate：无素材时具体事实断言不合格；有素材/泛问候不误杀', () => {
  const fabricated = [
    '你昨天说的那份东西，我一直记着。',
    '记得你上次提到的那个项目，进展还顺吗？',
    '11-14 那天你说的话我没忘。',
    '你说的那件事，后来怎么样了？',
    '那份材料我看了，写得真好。',
    '你前天讲的那个计划，要不要一起捋捋。',
  ]
  for (const t of fabricated) {
    assert.equal(validate(t, { hasMaterial: false }), false, `无素材应拦截：${t}`)
    assert.equal(validate(t, { hasMaterial: true }), true, `有素材时不得误杀：${t}`)
  }

  const generic = [
    '今天风有点凉，你那边也降温了吧，多穿点。',
    '忙完记得歇一会儿，我想你了。',
    '有点惦记你，今天过得怎么样？',
    '晚上好，今天也按你的节奏来。',
  ]
  for (const t of generic) {
    assert.equal(validate(t, { hasMaterial: false }), true, `泛问候不得误杀：${t}`)
    assert.equal(validate(t), true, `默认参数也应通过：${t}`)
  }

  // 向后兼容：不传 opts 时保持旧口径（不查具体事实），老调用方零变化
  assert.equal(validate('你昨天说的那份东西，我一直记着。'), true)
  // 旧闸照旧生效
  assert.equal(validate('在吗', { hasMaterial: false }), false)
  assert.equal(validate('自动化任务已经跑完了。', { hasMaterial: false }), false)
})

// ─────────────────── 2. 提示词硬约束 ───────────────────

test('P2-4 buildPrompt：无素材时必须写明"不得指涉具体事/人名/日期"', () => {
  const state = { ...DEFAULT_STATE, recentProactive: [] }
  const prompt = buildPrompt(
    state,
    { motive: 'anchor:morning', anchor: { label: '早上（他刚起那会儿）' } },
    new Date(2026, 11, 1, 8, 30, 0),
  )
  assert.ok(prompt.includes('没有素材时不得指涉任何具体的事'), '显式硬约束（提示词层）')
  assert.ok(prompt.includes('具体人名'), '点名"具体人名"')
  assert.ok(prompt.includes('具体日期'), '点名"具体日期"')
  assert.ok(prompt.includes('只能泛泛问候或表达惦记'), '给出允许范围，避免模型走极端')
  assert.ok(prompt.includes('没有可用话题'), '无素材轮次 topics 段应为空')
})

// ─────────────────── 3. E2E：编造 ⇒ 宁可不投递 ───────────────────

const FABRICATED_TEXT = '你昨天说的那份东西，我一直记着。'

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

function makeMockLlm(text) {
  const calls = []
  const llm = {
    stream(opts) {
      calls.push(opts)
      return (async function* () {
        yield { type: 'block-end', block: { type: 'text', text } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  }
  return { llm, calls }
}

const disposeAll = (host) => {
  for (const d of host.effects.splice(0).reverse()) {
    try { d() } catch { /* 清理失败不影响断言 */ }
  }
}

test('P2-4 E2E：无素材锚点轮 + 模型编造具体事实 ⇒ validate 拦下，整条不投递', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'proactive-llm-guard-e2e-'))
  mkdirSync(join(dir, 'VAULT'), { recursive: true })   // 空 vault ⇒ 无素材
  const statePath = join(dir, 'proactive.json')
  const logPath = join(dir, 'proactive.log')
  saveState(statePath, {
    ...DEFAULT_STATE,
    energy: 0.6,
    energyDate: localToday(),
    quietHours: { start: '12:00', end: '12:00' },
    nextEligibleAt: '2026-01-01T00:00:00+08:00',
    lastProactiveAt: new Date(Date.now() - 3 * 86400_000).toISOString(),
    lastUserMessageAt: new Date(Date.now() - 3 * 86400_000).toISOString(),
    minGapMs: 0,
  })
  const { llm, calls } = makeMockLlm(FABRICATED_TEXT)
  const host = makeHostCtx({ agents: { roots: () => [], list: () => [] }, llm })
  const agent = makeIdleAgent('session-llm-guard-e2e')
  try {
    plugin(host.ctx, {
      dataRoot: dir, stateDir: dir,
      proactive: {
        enabled: true, statePath, logPath,
        idleGraceMs: { min: 1, max: 2 }, pollIntervalMs: 3_600_000,
        model: { provider: 'test-provider', model: 'test-model' },
        pipeline: 'three-layer',
        cadence: { tier: 'frequent', dial: true, jitterMs: 0 },
        gather: { enabled: false },
      },
      snapshot: { enabled: false }, memory: { enabled: false }, factMemory: { enabled: false },
    })

    const before = loadState(statePath)
    await host.handlers['agent/status']({ status: 'idle', agent })

    // 确实调了一次模型（不是没触发就断言"没投递"）
    assert.equal(calls.length, 1, '锚点轮应生成一次')
    const prompt = calls[0]?.messages?.[0]?.content?.[0]?.text ?? ''
    assert.ok(prompt.includes('没有素材时不得指涉任何具体的事'), '生成用的 prompt 带硬约束')

    assert.equal(agent.followups.length, 0, '无素材却编造具体事实 ⇒ 宁可不说话（不得投递）')
    const after = loadState(statePath)
    assert.equal(after.lastProactiveAt, before.lastProactiveAt, '不投递就不能记账为已开口（lastProactiveAt 不变）')
    assert.equal(after.todayCount, before.todayCount ?? 0)
    const entries = existsSync(logPath)
      ? readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
      : []
    assert.ok(
      entries.some((e) => e.event === 'error' && e.where === 'generate' && e.failure === 'validate-failed'),
      '拦截要可审计（generate failure=validate-failed）',
    )
    assert.ok(!entries.some((e) => e.event === 'deliver'), '不得投递')
  } finally {
    disposeAll(host)
    rmSync(dir, { recursive: true, force: true })
  }
})
