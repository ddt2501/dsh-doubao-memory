/**
 * 检索策略（Retriever）—— 召回的"相关性"来源，可插拔。
 *
 * ## 接口（冗余扩展点）
 *   Retriever.retrieve(query, gists, opts) → gists 附 `sim`（0-1 相关性）。
 *   召回编排器（recall.js）只依赖这个接口，不关心相关性怎么算。于是：
 *     - 现在：LexicalRetriever（字面 charOverlap，零依赖、零调用）。
 *     - 未来：SemanticRetriever（embedding 余弦）、HybridRetriever（字面+语义加权）、
 *       GraphRetriever（实体关系多跳）——都实现同一接口，配置切换，不改编排器。
 *
 * ## 为什么先字面
 *   事实按实体/关键词查时字面足够；零依赖零成本。语义检索要 embedding（依赖/调用），
 *   是后续项。接口先留好，届时插入即可。
 */

import { charOverlap } from '../core/text.js'

/** 事实的自然语言描述（相关性计算与展示用） */
export function factDesc(m) {
  return `${m.subject} ${m.predicate} ${m.object}`.trim()
}

/**
 * 字面检索器：charOverlap（字符集重合），大小写归一（gitee ↔ Gitee）。
 * 对传入的候选池逐条算 sim（池已由温度层收窄，量级可控）。
 */
export class LexicalRetriever {
  constructor(opts = {}) { this.opts = opts }
  /** @returns {Array} gists 附 sim（不修改输入） */
  retrieve(query, gists /* , opts */) {
    const q = String(query ?? '').toLowerCase()
    return (gists ?? []).map((g) => ({
      ...g,
      sim: charOverlap(q, factDesc(g).toLowerCase()),
    }))
  }
}

/** 默认检索器（编排器未显式指定时用）。未来可经配置换成 semantic/hybrid。 */
export const defaultRetriever = new LexicalRetriever()

/**
 * 语义检索器占位（接口冗余，尚未实装）。
 * 实装时：embed(query) 与 gist 向量余弦 → sim；向量存 memory_vector（schema 追加迁移）。
 * 保留此类是为了让"换检索策略"的扩展点显式可见，而非散落注释。
 */
export class SemanticRetriever {
  constructor(/* embedder, vectorStore */) {
    throw new Error('SemanticRetriever 尚未实装（规划中：embedding + memory_vector）')
  }
}

/**
 * 按配置名选一个 Retriever 实例（2026-11-28 · P2.5 扩展点接线）。
 *
 * 编排器（recall.js）只依赖 Retriever 接口；本函数是"配置 → 实现"的唯一选择点：
 *  - 'lexical'（默认）⇒ LexicalRetriever（现成，零依赖）。
 *  - 'semantic' ⇒ 试 new SemanticRetriever()；**尚未实装（构造即抛）⇒ 优雅降级回
 *    LexicalRetriever + 记一条 retriever-degraded 日志，绝不把异常抛给召回管线**。
 *  - 未知值 ⇒ 回落 lexical（记 retriever-unknown），不抛。
 *
 * 于是"换检索策略"只改 factMemory.retriever 配置；未来 semantic 实装后这里自动生效，
 * 编排器一行不动。
 *
 * @param {string} [name] - 'lexical' | 'semantic'（大小写/空白容忍）
 * @param {object} [opts]
 * @param {(event:string, data:object)=>void} [opts.log] - 降级/未知值留痕（可选）
 * @returns {{retrieve: Function}} Retriever 实例
 */
export function resolveRetriever(name, opts = {}) {
  const log = typeof opts.log === 'function' ? opts.log : null
  const want = String(name ?? 'lexical').trim().toLowerCase()
  if (want === 'semantic') {
    try {
      return new SemanticRetriever()
    } catch (err) {
      log?.('retriever-degraded', {
        requested: 'semantic', using: 'lexical',
        reason: String(err?.message ?? err),
      })
      return new LexicalRetriever()
    }
  }
  if (want !== 'lexical') {
    log?.('retriever-unknown', { requested: want, using: 'lexical' })
  }
  return new LexicalRetriever()
}

/**
 * 造一个"现读配置名 → Retriever 实例"的选择器（volatile 配置每次召回现读）。
 *
 * 按名缓存实例：同名复用（LexicalRetriever 无状态，复用安全）；名字变化才重解析。
 * ⇒ 降级日志只在**切换到 semantic 的那一刻**记一次，不会每次召回都刷日志。
 *
 * @param {() => string} getName - 现读配置名（wiring 传 () => unwrap(config.factMemory.retriever)）
 * @param {(event:string, data:object)=>void} [log]
 * @returns {() => {retrieve: Function}}
 */
export function createRetrieverSelector(getName, log) {
  let lastName
  let instance
  return () => {
    const name = String(typeof getName === 'function' ? getName() : 'lexical').trim().toLowerCase()
    if (instance && name === lastName) return instance
    lastName = name
    instance = resolveRetriever(name, { log })
    return instance
  }
}