/**
 * P1-4 回归测试：**测试代码不得写活目录**（静态护栏）。
 *
 * 2026-11-28 全量 review 的整改要求：
 *   所有 `test/*.js` 与 `RUNTIME/scripts/test-*.mjs` **不得写工作区/人格目录**；
 *   写路径一律来自 `mkdtemp()` / 临时 `DSH_HOME`。
 *   已知事故：测试把 `.doubao-facts.json` 写到了工作区根（`D:\dsh`，count:0 的假视图），
 *   还把临时数据写进过真实人格目录。
 *
 * 本测试只做**静态扫描**（运行期还会另做 mtime 哈希验证）：
 *   - 在同一行里同时出现「写文件 API」与「活目录字面量」⇒ 违规；
 *   - `process.env.DSH_HOME = '<活目录>'` ⇒ 违规（必须指向临时目录）。
 *
 * 只读引用（`import('file:///D:/dsh/packages/...')`、`readFileSync('D:/dsh/...')`）
 * 不在此列：计划 §2.1 明确「import 用绝对包路径可保留（只读）」。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join, relative } from 'node:path'

const PKG_ROOT = fileURLToPath(new URL('..', import.meta.url))
const SELF = fileURLToPath(import.meta.url)

/** 写文件 API（命中任意一个都算"要写盘"） */
const WRITE_API = /\b(writeFileSync|writeFile|appendFileSync|appendFile|mkdirSync|rmSync|unlinkSync|renameSync|copyFileSync|createWriteStream|openSync)\s*\(/

/**
 * "活目录"字面量：工作区根 / 真实 DSH home / 真实人格目录。
 * ⚠️ 只匹配**字面量**（引号里的绝对路径），临时目录（mkdtemp 的返回值）不会命中。
 */
const LIVE_PATH = /(['"`])(?:[A-Za-z]:[\\/]+(?:dsh|tools[\\/]+dsh)[\\/]|C:[\\/]+Users[\\/]+[^\\/'"`]+[\\/]+\.dsh[\\/]|persona[\\/]+(?:豆包|助手)[\\/])/

/** 收集 `test/` 与 `RUNTIME/scripts/test-*.mjs` 下的测试源文件 */
function testSources() {
  const out = []
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, entry.name)
      if (entry.isDirectory()) {
        // 跳过 node_modules（包内本来就没有，防御性）
        if (entry.name !== 'node_modules') walk(p)
      } else if (/\.(?:js|mjs|cjs)$/.test(entry.name)) {
        if (p === SELF) continue
        out.push(p)
      }
    }
  }
  walk(join(PKG_ROOT, 'test'))
  const scriptsDir = join(PKG_ROOT, 'RUNTIME', 'scripts')
  for (const entry of readdirSync(scriptsDir, { withFileTypes: true })) {
    if (entry.isFile() && /^test-.*\.mjs$/.test(entry.name)) out.push(join(scriptsDir, entry.name))
  }
  const fixtures = join(scriptsDir, 'fixtures')
  for (const entry of readdirSync(fixtures, { withFileTypes: true })) {
    if (entry.isFile() && /\.mjs$/.test(entry.name)) out.push(join(fixtures, entry.name))
  }
  return out
}

test('测试源码不得"写文件 + 活目录字面量"出现在同一行', () => {
  const violations = []
  for (const file of testSources()) {
    const lines = readFileSync(file, 'utf8').split(/\r?\n/)
    lines.forEach((line, i) => {
      if (WRITE_API.test(line) && LIVE_PATH.test(line)) {
        violations.push(`${relative(PKG_ROOT, file)}:${i + 1}: ${line.trim()}`)
      }
    })
  }
  assert.deepEqual(violations, [], `测试不得写活目录（改用 mkdtemp/临时 DSH_HOME）：\n${violations.join('\n')}`)
})

test('测试里的 DSH_HOME 必须指向临时目录（不得是真实 home 字面量）', () => {
  const violations = []
  for (const file of testSources()) {
    const lines = readFileSync(file, 'utf8').split(/\r?\n/)
    lines.forEach((line, i) => {
      if (/process\.env\.DSH_HOME\s*=/.test(line) && LIVE_PATH.test(line)) {
        violations.push(`${relative(PKG_ROOT, file)}:${i + 1}: ${line.trim()}`)
      }
    })
  }
  assert.deepEqual(violations, [], `DSH_HOME 必须指向临时目录：\n${violations.join('\n')}`)
})
