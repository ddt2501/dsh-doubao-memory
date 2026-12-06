/**
 * P2-2 回归：运行时文件被 git 忽略（2026-11-28）。
 *
 * stateDir 下的 `views/`、`plugin.owner.json`、`.doubao-phase-binding.json`、
 * 原子写临时名 `*.tmp-*` 落在 git 跟踪的人格目录里 ⇒ 必须 ignore。
 * 本测试在**临时 git 仓库**里播种模板 .gitignore，用真实 `git check-ignore`
 * 断言这些运行时文件被忽略，而人格/记忆文件（IDENTITY/VAULT）不被忽略。
 *
 * ⚠️ 只写 mkdtemp 临时目录；读模板/人格 .gitignore 是只读引用。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const PKG_ROOT = fileURLToPath(new URL('..', import.meta.url))
const TEMPLATE_IGNORE = join(PKG_ROOT, 'templates', '.gitignore')

/** 在临时目录建一个 git 仓库并放入给定 .gitignore 内容 */
function tempRepo(ignoreContent) {
  const root = mkdtempSync(join(tmpdir(), 'gitignore-rt-'))
  const run = (args) => spawnSync('git', args, { cwd: root, encoding: 'utf8' })
  run(['init', '-q'])
  writeFileSync(join(root, '.gitignore'), ignoreContent, 'utf8')
  return { root, run }
}

test('P2-2：模板 .gitignore 让运行时文件被忽略、人格/记忆文件保留', () => {
  assert.ok(existsSync(TEMPLATE_IGNORE), 'templates/.gitignore 应存在（自举播种用）')
  const content = readFileSync(TEMPLATE_IGNORE, 'utf8')
  const { root, run } = tempRepo(content)
  try {
    // 运行时文件（应被忽略）
    const ignored = [
      'RUNTIME/state/views/personas.json',
      'RUNTIME/state/views/facts.json',
      'RUNTIME/state/plugin.owner.json',
      'RUNTIME/state/.doubao-phase-binding.json',
      'RUNTIME/state/proactive.json.tmp-1234-abc-1-def',
      'VAULT/08-LOGS.md.tmp-9999-zzz-2-aaa',
    ]
    for (const rel of ignored) {
      const abs = join(root, rel)
      mkdirSync(dirname(abs), { recursive: true })
      writeFileSync(abs, '{}', 'utf8')
      const r = run(['check-ignore', '-q', rel])
      assert.equal(r.status, 0, `运行时文件应被忽略：${rel}（git check-ignore 退出 ${r.status}）`)
    }
    // 人格/记忆文件（不应被忽略）
    const kept = ['IDENTITY/SOUL.md', 'VAULT/00-INDEX.md', 'MEMORY.md', 'RAW/conversations/2026-11-28.md']
    for (const rel of kept) {
      const abs = join(root, rel)
      mkdirSync(dirname(abs), { recursive: true })
      writeFileSync(abs, '# x', 'utf8')
      const r = run(['check-ignore', '-q', rel])
      assert.notEqual(r.status, 0, `人格/记忆文件不得被忽略：${rel}`)
    }
  } finally {
    try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch { /* ignore */ }
  }
})

test('P2-2：现有人格 .gitignore 含运行时规则（*.tmp-* / views/ / owner / binding）', () => {
  // 只读引用现有人格目录的 .gitignore（不写）
  const personaIgnore = join(PKG_ROOT, '..', '..', 'persona', '豆包', '.gitignore')
  if (!existsSync(personaIgnore)) return   // 开源 clone 没有该人格目录 ⇒ 跳过
  const text = readFileSync(personaIgnore, 'utf8')
  for (const needle of ['*.tmp-*', 'RUNTIME/state/views/', 'plugin.owner.json', '.doubao-phase-binding.json']) {
    assert.ok(text.includes(needle), `人格 .gitignore 应含规则：${needle}`)
  }
})