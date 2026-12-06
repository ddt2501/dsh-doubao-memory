# 安装与隔离说明

> 开发仓与安装目录**分离**，避免与其他项目混杂、避免开发改动污染运行中的插件。

## 目录分工
| 角色 | 位置 | 说明 |
|---|---|---|
| **开发仓** | `D:\dev\dsh-doubao-memory` | 独立 git 仓，开发/提交/发布在这里。含 .git、docs、test、archive 等全部 |
| **安装目录** | `C:\Users\ddt\.dsh\profiles\{desktop,web}\node_modules\dsh-doubao-memory` | **真实副本**（非链接），只含运行时文件（lib/RUNTIME/locale/templates/node_modules/package.json/cordis.patch.yml 等） |

- profile 依赖声明已从 `link:` 改为 `file:D:/dev/dsh-doubao-memory`（pnpm 打包成真实副本，隔离于开发仓）。
- 远程仓库：gitee.com/hamapiface/dsh-doubao-memory · github.com/ddt2501/dsh-doubao-memory

## 发布与安装流程（手动，安装由用户决定）

1. **开发**：在 `D:\dev\dsh-doubao-memory` 改代码、跑测试（`node --test`，基线 584）。
2. **发布**：bump 版本 + CHANGELOG → dev main 提交 → 孤儿 release 强推双远程 main + 打 tag（vX.Y.Z）。
3. **是否安装——由用户决定**：发布后**不自动同步**。由用户说"装"才执行下一步。
4. **安装（用户点头后才做）**：把开发仓运行时文件复制到安装目录（手动命令，见下），然后重载/重启 DSH 生效。

```powershell
# 用户确认安装后，手动执行（排除 .git/test/archive 与 PROGRESS.md；docs 必须保留——locale 声明的 DETAIL 文档在其中）
$src='D:\dev\dsh-doubao-memory'
foreach($inst in @('C:\Users\ddt\.dsh\profiles\desktop\node_modules\dsh-doubao-memory','C:\Users\ddt\.dsh\profiles\web\node_modules\dsh-doubao-memory')){
  robocopy $src $inst /E /PURGE /XD .git test archive /XF PROGRESS.md AGENTS.md /R:1 /W:1 /NFL /NDL /NJH /NJS /NP
}
```

> **教训（2026-12-01）**：首次迁移把 `docs/` 也排除了，导致 UI 详情页报"插件声明的详细介绍文件无效"——
> locale 的 `meta.detail` 指向 `docs/DETAIL.md`/`docs/DETAIL.zh.md`，官方规则是**声明的文档必须存在，缺失即报错**（不回退 README）。
> 安装副本的排除清单以 package.json `files` 数组为准：files 里有的（含 docs/）都必须带上。

**纪律**：开发中不碰安装目录；安装目录只在你决定安装时更新一次。测试在开发仓跑，不依赖安装目录。
