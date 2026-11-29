# Python 遗留归档（python-legacy）

> 2026-11-28 · P2 批次 A（结构审计 item 1）：从 `RUNTIME/manas-system/` 原样迁出，**只归档、不删除**。

## 这里是什么

OpenClaw 时期的 manas / 住相 Python 实现（13 个文件）。DSH 版已用 JS 重写并接线：

| 归档文件 | DSH 现役实现 |
|---|---|
| `src/instrumental.py` | `lib/snapshot/instrumental.js` |
| `src/snapshot_generator.py` | `lib/snapshot/generator.js` |
| `src/snapshot_store.py` | `lib/snapshot/store.js` |
| `src/manas_generator.py` / `src/manas_store.py` / `src/schema.py` | reflect phase（LLM 按 `RUNTIME/prompts/reflect.md` 直写 cycle JSON） |
| `snapshot_to_bootstrap.py` | 住相由插件每轮生成注入（`lib/snapshot/`），不再需要 bootstrap cron |
| `test/*.py` / `tests/*.py` | `test/*.test.js` + `RUNTIME/scripts/test-*.mjs` |

## 为什么迁出

- 包内**没有任何 JS/PS1 代码调用这些 Python 文件**（2026-11-28 grep 全量核实：
  仅文档引用与 Python 彼此 import）；它们随 `files: ["RUNTIME/manas-system/"]`
  白白进 npm 包。
- 机制与数据分离：包只发布 DSH 现役实现；历史方法论源头保留在 git 里可追溯。

## 注意

- 本目录**不在 package.json `files` 里** ⇒ 不随 npm 包发布。
- 文件相对结构保持原样（`src/`、`test/`、`tests/`），git 按 rename 追溯历史。
- 归档文件里的相对 import（`from src.xxx import ...`）以本目录为根仍成立，
  但**不再维护/不再跑**——仅作设计参考。