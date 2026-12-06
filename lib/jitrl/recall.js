/**
 * 记忆召回信用 —— 兼容 shim（2026-11-28 · P2 分层解耦）。
 *
 * 实现已下沉 core：
 *   - charOverlap                        → core/text.js
 *   - loadRecallCredit/recallScore/rankRecall/DEFAULT_WEIGHTS → core/recall-credit.js
 * 本文件保留 re-export，旧入口（jitrl/recall.js）的导出形状不变，
 * 测试与既有调用方无需改动。信用文件格式与算法说明见 core/recall-credit.js。
 */

export { charOverlap } from '../core/text.js'
export { DEFAULT_WEIGHTS, loadRecallCredit, recallScore, rankRecall } from '../core/recall-credit.js'