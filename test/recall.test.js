/**
 * 记忆召回信用单测（实验依据：内部研究）。
 *
 * PR1-c 起另含一条相层纯度用例：`relevantThemes` **忽略** credit
 *（信用只属于 jitrl 召回域，不得进入相层生成输入）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { loadRecallCredit, recallScore, rankRecall, charOverlap } from '../lib/jitrl/recall.js'
import { relevantThemes } from '../lib/snapshot/inputs.js'

test('recall: charOverlap is 0-1', () => {
  assert.equal(charOverlap('abc', 'abc'), 1)
  assert.equal(charOverlap('abc', 'xyz'), 0)
  assert.ok(charOverlap('他今天加班', '加班') > 0)
})

test('recall: without credit the score is monotonic in similarity', () => {
  const a = recallScore({ text: '工作加班', desc: '工作' })
  const b = recallScore({ text: '工作加班', desc: '跑步' })
  assert.ok(a > b)
})

test('recall: credit dominates similarity', () => {
  const credit = { '工作': 40, '跑步': 90 }
  // 字面重合：工作更高；但信用：跑步更高，0.8 权重应压过 0.2 的字面
  const work = recallScore({ text: '工作加班', desc: '工作', credit })
  const run = recallScore({ text: '工作加班', desc: '跑步', credit })
  assert.ok(run > work, `expected credit to dominate: run=${run} work=${work}`)
})

test('recall: rankRecall sorts and does not mutate input', () => {
  const entries = [{ desc: '工作' }, { desc: '跑步' }, { desc: '加班' }]
  const before = JSON.stringify(entries)
  const ranked = rankRecall(entries, '工作加班', { '工作': 90, '跑步': 95, '加班': 60 })
  assert.equal(JSON.stringify(entries), before)
  assert.equal(ranked.length, 3)
  assert.ok(ranked[0].score >= ranked[1].score && ranked[1].score >= ranked[2].score)
})

test('recall: loadRecallCredit degrades to null on missing/corrupt file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'recall-'))
  try {
    const file = join(dir, 'credit.json')
    assert.equal(loadRecallCredit(file), null)
    writeFileSync(file, '{not json')
    assert.equal(loadRecallCredit(file), null)
    writeFileSync(file, JSON.stringify({ version: 1, topics: { 工作: 90 } }))
    assert.deepEqual(loadRecallCredit(file), { 工作: 90 })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

/**
 * relevantThemes：PR1-c 设计变更 —— credit 被忽略（红线：数值分不进相层输入）。
 *
 * 该用例原为「with credit picks a high-credit weak-sim topic」，
 * 从「证明 credit 生效」改为「证明 credit 被忽略，且存量 credit 数据不会激活旧行为」。
 */
test('relevantThemes: credit 数据被忽略（红线：数值分不进相层输入）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'recall-idx-'))
  try {
    const file = join(dir, '07-INDEX.md')
    writeFileSync(file, [
      '- [[工作页]] — 工作 加班 项目',
      '- [[跑步页]] — 跑步 配速 马拉松',
      '',
    ].join('\n'))

    // 正向：去 credit 不等于把功能删成 null —— 有字面重合的主题仍能被选中
    const literal = relevantThemes(file, '工作加班', 3, 100)
    assert.ok(literal?.includes('工作'), `应选中字面命中的「工作」: ${literal}`)

    // 反向：模拟存量 credit 数据（跑步信用 90、字面重合 0）。
    // 旧实现靠 credit>=70 在零字面重合时放行；现在第 5 参必须被忽略。
    const legacyCredit = { '跑步 配速 马拉松': 90 }
    const withCredit = relevantThemes(file, '工作加班', 3, 100, legacyCredit)
    assert.ok(!withCredit?.includes('跑步'), `零字面重合的主题不得因高信用入选: ${withCredit}`)
    assert.ok(
      withCredit === null || withCredit.split('；').every((desc) => charOverlap('工作加班', desc) > 0),
      `返回值只能是 null 或纯字面命中项: ${withCredit}`,
    )

    // 零字面重合的消息 + 存量 credit ⇒ 必须 null（绝不因高分量凭空召回）
    assert.equal(relevantThemes(file, 'zzzz', 3, 100, legacyCredit), null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
