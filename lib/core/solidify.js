/**
 * core/solidify —— 固化闸门的配置层默认（2026-11-28 · P2 分层解耦）。
 *
 * 原在 memory/export.js，被 lib/config.js 跨域直取（config→memory 内部文件）
 * ⇒ 纯常量下沉到 core；memory/export.js 保留 re-export 兼容。值逐字不变。
 *
 * minRecall 起步必须 0：活库 recall_count 全 0，设 1 仍是 0 产出。
 */

/** 配置层闸门默认（Config `factMemory.solidify` 与宿主写标志文件的回落值）。 */
export const SOLIDIFY_CONFIG_DEFAULTS = { minImportance: 0.6, minRecall: 0, minAgeDays: 3 }