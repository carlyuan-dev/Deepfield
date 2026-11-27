# Deepfield 开发指南

Deepfield 是面向财经记者的 Apple Silicon macOS 桌面研究工具。本文维护环境、运行、分支与交付约定；功能契约见[文档阅读地图](README.md)，验证路径见[按风险选测指南](testing.md)。

开发与修复按本次任务进入对应正式契约、实现和现有回归保护；正式入口见[文档阅读地图](README.md)。

## 分支与版本管理

两个长期分支按 `develop → main` 流转：

- `develop`：开发、修复与验收。
- `main`：稳定分支，仅合入通过验收的变更。

`staging` 已退役，开发构建与验收都在 `develop` 完成。默认不强推、不覆盖已有提交。仓库默认分支为 `main`，本地日常工作分支为 `develop`；临时 worktree 按任务建立与整理。历史发布记录中的三分支流程仅描述当时事实。

版本事实见 [0.1.5 发布记录](releases/2026-11-16-v0.1.5.md)。日常测试打包不要求每次提升正式版本号；正式发布按下述版本标签规则执行。

### 验收批次与提交

开发与修复在 `develop` 完成，通过必要检查与验收后合入 `main`，并同步远端分支。提交前应明确批次范围、同步文档并解决相关阻塞。按风险与收益选择验证；关键行为无法由现有证据覆盖时，按[测试指南](testing.md)做针对性真实验证。未验证部分如实说明，存在关键证据缺口时不晋级；构建通过不代替验收。

提交仅包含范围明确的相关变更，保留其他未完成工作。合并前核对分支、远端差异及验收状态；共享历史默认不改写。冲突、权限不足或提交归属不明时，先解决阻塞再同步。

合入 `main` 的全部提交都须已验收，不能把其他未完成批次随分支一起带入。晋级前核对关键旅程、已知缺陷及迁移／回滚风险；不满足条件就继续在 `develop` 修复。后续开发继续使用 `develop`。

### 正式发布与版本标签

- 每次正式发布在 `main` 对应的已验收提交创建带注释的 `vX.Y.Z` 标签，并显式推送该标签；仅测试打包不创建正式发布标签。
- 发布提交中的应用版本、锁文件、发布说明与最终安装包版本一致；必要的版本更新纳入本批提交，重新打包后核对版本和产物。标签指向实际交付源码，不指向后续开发提交。
- 已发布标签保持不变，不复用或移动；后续修复使用新的版本号。保留现有历史标签，便于定位已发布代码。
- 回退时以标签定位代码及对应产物，先核对数据库／配置兼容性并保护用户数据；代码标签本身不保证数据可降级。不通过强推改写共享历史完成回退。

## 文档同步

功能、验收或交付状态变化时，同步对应正式设计与必要发布记录，区分实现状态、证据范围与剩余限制。文档归属、过程材料存放和维护规则统一见[文档阅读地图](README.md#文档归属与生命周期)。纯文档改动检查内容、链接与 diff，无需打包。

## 环境与安装

- macOS（Apple Silicon / arm64）。
- Node.js ≥ 24.17（`package.json` 的 engines 要求），npm 11.x。
- SQLite 使用 Node 内置 `node:sqlite`；凭据由 Electron `safeStorage`（macOS Keychain）保护。

在仓库根目录运行：

```bash
npm install
npm run dev
```

若 Electron 安装缺少 `path.txt` 或 `dist/`，可运行其官方安装脚本恢复：

```bash
node node_modules/electron/install.js
```

优先使用官方 Electron 下载源；使用第三方镜像前须评估其供应链信任。

## 开发与验证命令

```bash
npm run dev          # electron-vite dev
npm run typecheck    # 全仓 TypeScript 检查
npm run test         # 默认 Vitest 单元／集成测试
npm run check        # typecheck + test
npm run build        # 桌面构建 + Capability 构建 → out/
```

无需真实凭据的界面调试：

```bash
DEEPFIELD_AGENT_MODE=fake npm run dev
```

Fake Agent 固定回复“测试回复”，自动对话标题保留本地默认值，不发起标题模型请求，适合验证界面与接线。此开关并非全局网络隔离：手动连接测试等其他入口仍使用各自配置。真实模式在设置页分别配置、保存并启用 LLM / Search Profile；联网功能需要可用的当前 Search Profile。凭据加密保存，页面不回显已保存的 key。配置与连接诊断契约见 [Base.Config](base/base.config.设计文档.md)，用量口径见 [Base.Usage](base/base.usage.设计文档.md)。

默认 Vitest 发现 `apps/`、`packages/`、`capabilities/`、`scripts/`、`tests/` 下的测试，排除 live 与构建输出等目录。真实 Provider / 搜索测试显式使用 `vitest.live.config.ts` 或 `test:providers:live` 等专用脚本；联网与系统权限仍按实际环境执行。

### Electron E2E

macOS 运行前确认 GUI 权限，并显式启用：

```bash
DEEPFIELD_ALLOW_ELECTRON_E2E=1 npm run test:e2e
```

脚本先构建，再由 Playwright 驱动真实 Electron；配置在 `playwright.config.ts`，串行运行且不重试。启动保护禁止在 macOS Seatbelt sandbox 内运行，不能绕过或反复重试。测试使用 Fake Agent 和独立临时 userData，只清理自身目录。规格与覆盖范围以 `tests/e2e/` 为准；手动补验路径见[测试指南](testing.md)。

统一启动入口为 [electron-launch.ts](../tests/e2e/electron-launch.ts)：先用 `createElectronUserData()` 新建隔离目录，再由 `launchElectronE2E({ userDataDir })` 启动并等待首窗口。默认 Fake，可显式选 real；端测默认隐藏窗口且不激活应用，仍通过真实 Renderer 与 IPC 验证；打包执行文件通过 `executablePath` 或 `DEEPFIELD_E2E_EXECUTABLE` 指定。必须复制应用时使用 `copyElectronAppForE2E()`。调用者关闭 app 后使用 `cleanupElectronUserData()` 清理；进程退出未确认时保留目录供排查。入口检查包内链接与关键资源，首次失败锁止本轮启动并做有界关闭；诊断只报告实际取得的脱敏证据，helper 独立退出信息可能不可用。

优先复用已验证的启动入口；必须复制 `.app` 时保留相对 symlink（如 `fs.cpSync` 设置 `verbatimSymlinks: true`），启动前只读核对 Framework 资源及目标隔离 userData。首次启动失败即停止重试，先收集 main/helper 的 stderr 与退出状态并定位原因，复核诊断依据后才再次启动；不得仅修改日志或猜改包布局后反复启动。

真实端测复用生产 `safeStorage` 密文时，使用同产品身份的打包 app 与独立 userData，发送前确认凭据可解密且能力 ready；未打包 Electron 的设置视图可读不代表运行时凭据可用。

## 数据与资源目录

| 环境 | `DEEPFIELD_USER_DATA_DIR` |
| --- | --- |
| 开发（未打包） | 非空时生效，否则用 `app.getPath("userData")` |
| E2E（`DEEPFIELD_E2E=1`，含打包 app） | 非空时生效 |
| 生产（已打包且非 E2E） | 忽略，始终用 `app.getPath("userData")` |

userData 包含 `deepfield.sqlite`、`secrets.json`、`settings.json`、`attachments/` 和宿主管理的 `capability-config/`。普通配置与内部凭据引用存入配置目录，凭据仍由加密 SecretStore 保存；包通过 `config.v1` 访问，禁用／移除包保留配置。详细契约见 [Base.Config](base/base.config.设计文档.md)。

内置 Skill 在开发态从仓库 `skills/` 读取，打包态位于 `Deepfield.app/Contents/Resources/skills/`，由 `electron-builder.yml` 的 `extraResources` 携带。当前包含 `structured-brief`。

## 执行追踪

Trace 默认将执行元数据写入 userData 的独立 `trace.sqlite`，`DEEPFIELD_TRACE=0` 可关闭持久化。先列出根，再查询调用树与已有 Usage：

```sh
npm run trace:export -- <userData>/trace.sqlite --list
npm run trace:export -- <userData>/trace.sqlite <rootTraceId> <userData>/deepfield.sqlite
npm run trace:phoenix -- <userData>/trace.sqlite <rootTraceId> <userData>/deepfield.sqlite
```

Phoenix 默认只预览导出，显式 `--send` 才发送本地接收端。正文默认关闭，需按请求显式授权并独立存储。字段、容量、正文权限和开发者接口以 [Base.Trace](base/base.trace.设计文档.md) 为准。元数据、正文、导出及实验材料均为运行数据，不提交到仓库。

## 本地打包（arm64）

本地安装包用于验收；打包前完成相关检查并确认目标应用已退出。独立安装的 Capability 有更新时同步测试所需能力包并保留可恢复备份；暂存目录须在扫描根目录之外，结束后清理空暂存目录并确认 catalog 无额外条目。保留用户数据库、报告、配置与密钥。

```bash
npm run dist:dir     # build + arm64 app → release/mac-arm64/Deepfield.app
npm run dist:local   # build + arm64 dmg / zip，identity=null
```

配置见 `electron-builder.yml`：appId 为 `com.deepfield.desktop`，启用 asar，安装包命名为 `Deepfield-${version}-${arch}.${ext}`。

若构建成功但下载 Electron 受阻，仅当 `node_modules/electron/dist` 与声明版本、目标 arm64 架构一致时，可复用已安装的 Electron 和当前构建输出：

```bash
node_modules/.bin/electron-builder --mac --arm64 --dir --config.electronDist=node_modules/electron/dist
```

检查产物架构：

```bash
file release/mac-arm64/Deepfield.app/Contents/MacOS/Deepfield
```

预期包含 `Mach-O 64-bit executable arm64`。冒烟通过现有启动保护，使用 Fake Agent、`DEEPFIELD_E2E=1` 与独立 userData，避免触及正在使用的应用数据。

`release/`、`out/` 与测试输出已忽略；清理前区分可重建输出与独有笔记、快照，后者先保留或归档。清理范围不得包含私人文件、用户文档、应用 userData 或密钥。

## 签名与更新

当前产物为未正式签名的本地构建（`identity: null`，仅 adhoc/linker 签名）。公开分发需完成 Developer ID Application 签名与公证。自动更新尚未实现；手动更新安装保留 userData。

## Coding 执行组件构建

原生执行器统一从以下入口构建，默认输出 `out/execution/DeepfieldExecutionProbe`。脚本固定使用 Release，核对 arm64 并执行开发签名；第二个位置参数指定 Swift scratch 目录以复用依赖构建；模块缓存可通过 `CLANG_MODULE_CACHE_PATH` 指定。

```sh
node scripts/execution/build-runtime-helper.ts out/execution/DeepfieldExecutionProbe /tmp/deepfield-execution-native-build
node scripts/execution/stage-bundle.ts out/execution/DeepfieldExecutionProbe <固定组件目录> <固定内核文件>
```

`stage-bundle.ts` 核验执行 helper 签名、内核与 OCI 版本，并构建用于确认写回的 Apply helper；打包器将 `out/execution` 作为应用资源携带。已安装本地 Electron 时可用 `--config.electronDist=node_modules/electron/dist` 复用它完成离线打包。正式发布签名、公证遵循发布流程。

运行镜像通过 `scripts/execution/assemble-runtime.py <Python OCI> <Node OCI> <输出 OCI> --typescript <typescript-5.9.3.tgz>` 离线组装。TypeScript 官方 npm 归档的 SHA-512 在脚本中固定；组装只读归档内容、不执行安装脚本，保留许可证与声明文件。编译器位于 guest 系统目录，通过 `tsc` 使用。生成的运行镜像摘要须同步更新原生准备/启动检查与打包检查；镜像版本更新后使用新的环境存储目录。

基础工具层通过固定锁清单准备，下载仅发生在开发者构建阶段；终端用户使用随包组件。先下载到可复用缓存，再离线追加至上述 OCI：

```sh
python3 -P scripts/execution/coding-toolchain.py download --cache <工具缓存>
python3 -P scripts/execution/coding-toolchain.py append --runtime <基础 OCI> --cache <工具缓存> --output <新版 OCI>
```

追加工具层会生成新的 `runtime-3` 引用及内容摘要，保留旧镜像。准备评测镜像的 `prepareCodingImage` 同样校验这份清单并安装工具，两个对照 Agent 使用同一准备镜像；可传入 `toolchainCache`，默认缓存为 `out/execution/toolchain-cache`。基础工具准备与项目依赖安装分别处理，缺少固定资产时先完成构建缓存，不在模型任务中临时联网安装。
