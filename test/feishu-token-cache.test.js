/**
 * P2 回归：飞书 token 缓存按 **appId + sha256(secret)** 建键（2026-11-28）。
 *
 * 旧实现是单个 `{token,expiresAt}`：换应用/轮换密钥后仍命中旧 token
 * ⇒ "Invalid access token"（HMR 不重建 ESM 模块，缓存能活几小时）。
 *
 * 用假的 globalThis.fetch 计数 token 端点调用次数来断言缓存行为。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { sendFeishuText, invalidateToken, tokenCacheKey } from '../lib/proactive/feishu.js'

const TOKEN_URL = 'https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal'

/** 装一个假 fetch：token 端点按调用 mkToken；消息端点成功 */
function installFetch() {
  const calls = { token: 0, send: 0 }
  const prev = globalThis.fetch
  globalThis.fetch = async (url) => {
    if (String(url) === TOKEN_URL) {
      calls.token += 1
      return {
        json: async () => ({ code: 0, tenant_access_token: `tok-${calls.token}`, expire: 7200 }),
      }
    }
    calls.send += 1
    return { json: async () => ({ code: 0, data: { message_id: 'm1' } }) }
  }
  return { calls, restore: () => { globalThis.fetch = prev } }
}

test('P2：tokenCacheKey 区分 appId 与 secret 指纹（不存明文）', () => {
  const a = tokenCacheKey('app-1', 'secret-1')
  assert.equal(a, tokenCacheKey('app-1', 'secret-1'), '同 appId+secret ⇒ 同键')
  assert.notEqual(a, tokenCacheKey('app-1', 'secret-2'), '换 secret ⇒ 换键')
  assert.notEqual(a, tokenCacheKey('app-2', 'secret-1'), '换 appId ⇒ 换键')
  assert.ok(!a.includes('secret-1'), '键里不得出现明文 secret')
})

test('P2：同凭证第二次发送命中缓存；换秘密/换应用后重新取 token 并生效', async () => {
  invalidateToken()
  const { calls, restore } = installFetch()
  try {
    const base = { text: 'hi', chatId: 'chat-1' }

    const r1 = await sendFeishuText({ ...base, appId: 'app-1', appSecret: 's1' })
    assert.equal(r1.ok, true)
    assert.equal(calls.token, 1, '首次应取 token')

    const r2 = await sendFeishuText({ ...base, appId: 'app-1', appSecret: 's1' })
    assert.equal(r2.ok, true)
    assert.equal(calls.token, 1, '同凭证应命中缓存（不重复取 token）')
    assert.equal(calls.send, 2)

    // 轮换 secret ⇒ 缓存键变 ⇒ 必须重新取 token（旧实现这里会命中旧 token）
    const r3 = await sendFeishuText({ ...base, appId: 'app-1', appSecret: 's2' })
    assert.equal(r3.ok, true)
    assert.equal(calls.token, 2, '换 secret 后必须重新取 token')

    // 换应用 ⇒ 同样重新取
    const r4 = await sendFeishuText({ ...base, appId: 'app-2', appSecret: 's1' })
    assert.equal(r4.ok, true)
    assert.equal(calls.token, 3, '换 appId 后必须重新取 token')

    // 手动失效（token 错误码命中时用）⇒ 下次重新取
    invalidateToken()
    const r5 = await sendFeishuText({ ...base, appId: 'app-1', appSecret: 's1' })
    assert.equal(r5.ok, true)
    assert.equal(calls.token, 4, 'invalidateToken() 后必须重新取 token')
  } finally {
    restore()
    invalidateToken()
  }
})
