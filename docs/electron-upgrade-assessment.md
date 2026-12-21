# Electron 升级评估（2026-12-19）

> 结论先行：**应该升级，但不要直接跳最新版一把梭。** 当前 Electron 30.5.1
> （Chromium 124 / Node 20）早已超出 Electron 官方支持窗口（官方只维护最近
> 3 个大版本，约每 8 周一个大版本），Chromium/Node 安全补丁已经拿不到。
> 建议单开分支，按「工具链先行 → Electron 逐大版本或分两跳 → 真机回归」
> 的节奏升到「最新稳定版往前一个大版本」，全程不与功能改动混在一起。
> 本次只做评估，未实际升级。

## 现状盘点

| 项 | 当前版本 | 说明 |
|---|---|---|
| electron | 30.5.1 | Chromium 124 / Node 20.11，已 EOL |
| electron-vite | 2.3.0 | 与 vite 5 配套；新版 electron-vite 需 vite 6/7 |
| vite | 5.4.x | 渲染层构建 |
| electron-builder | 24.13.3 | NSIS 打包；26.x 为当前大版本线 |
| typescript | 5.7.2 | 与 Electron 升级无强耦合 |
| react | 18.3.1 | 渲染层，与 Electron 升级解耦 |

Electron API 使用面（全仓 7 处 `from 'electron'`）：`app`、`BrowserWindow`、
`ipcMain`、`dialog`、`shell`、`nativeImage`、`Menu`、`Tray`、`Notification`、
`protocol.registerSchemesAsPrivileged` + `protocol.handle`、preload 的
`contextBridge`/`ipcRenderer`。均为长期稳定的核心 API，没有用 `remote`
（早已移除的模块）、没有 webview、没有原生 Node 插件
（`npmRebuild: false`，sql.js 是 WASM，ssh2 的原生加速是可选依赖），
这是升级风险低的主要原因。

## 收益

1. **安全补丁**：这是最主要收益。Electron 30 的 Chromium 124 自 2025 年初
   起不再获得安全更新；GewuDB 渲染层展示大量不可信内容（表数据、注释、
   DDL），且 preload 暴露面大（见测试报告 H1），Chromium 漏洞的暴露面真实存在。
2. **性能与体积**：新版 Chromium 的渲染/JS 引擎改进对大网格、CodeMirror
   编辑器有直接帮助；Node 大版本升级带来主进程运行时改进。
3. **工具链解套**：electron-vite 2 / vite 5 / electron-builder 24 都已是
   上一代，继续停留会让后续任何依赖升级（包括安全修复）越来越难。
4. 顺带可评估开启 `sandbox: true`（当前为 false，见报告 H1）：新版 Electron
   对 sandboxed preload 的支持更成熟，preload 只用 contextBridge/ipcRenderer，
   理论上可兼容，应在升级分支上实测。

## 风险

| 风险 | 等级 | 说明 / 缓解 |
|---|---|---|
| 跨多个大版本的破坏性变更累积 | 中 | 30 之后每个大版本都有少量 breaking changes（如部分 API 弃用、默认行为变化、Windows 通知/托盘细节）。缓解：逐大版本看官方 breaking-changes 文档，或分两跳（先到中间版本验证，再到目标版本），不要无脑跳最新。 |
| electron-vite / vite / electron-builder 联动升级 | 中 | electron-vite 新版要求 vite 大版本同步升；electron-builder 24→26 有配置与 NSIS 行为变化。缓解：工具链与 Electron 分开提交，每步 `typecheck + test + build + dist:dir` 验证；打包脚本 installer.nsh、更新链路（downloader/updater）单独回归。 |
| Windows 真机行为差异 | 中 | 托盘、通知、无边框窗口、协议处理（gewudb://）、文件对话框、shell.openExternal 都是 OS 耦合面，VM 里验不了。缓解：升级分支必须在爸爸的 PC 上 `npm run dev` + 本地 `dist:win` 实测安装/升级/卸载。 |
| 依赖的 Node ABI / 引擎要求 | 低 | 无原生插件；mysql2/mssql/mongodb/redis/pg/ssh2/sql.js/xlsx 均为纯 JS 或 WASM，新版 Node 向后兼容性好。ssh2 可选原生依赖 cpu-features 若装不上会自动回退纯 JS。 |
| 渲染层兼容 | 低 | React 18 + CodeMirror 6 在新 Chromium 上无已知问题；主要回归大网格滚动、编辑器、主题/高 DPI 缩放。 |
| 安装包体积/杀毒误报 | 低 | 新版 Electron 二进制体积略增；无代码签名现状不变，误报风险与现在同级。 |

## 建议步骤（单独分支，一次只动一层）

1. **基线**：在当前 master 上跑通 `npm run typecheck && npm test && npm run build`
   （本次已补齐测试套件与 CI，CI 在 windows-latest 上做门禁）。
2. **工具链先行**：升 electron-builder 到当前大版本线、electron-vite + vite
   到配套版本（仍配 Electron 30 若兼容矩阵允许；不允许则与第 3 步合并为一跳），
   本地 `dist:win` 验证 NSIS 安装/卸载/覆盖升级。
3. **Electron 分跳升级**：目标 = 升级当日的「最新稳定版往前一个大版本」
   （避开刚发布的大版本初期问题）。每跳一个提交：改 `electron` 版本 →
   `npm install` → typecheck/test/build → PC 真机冒烟（启动、连接各库、
   查询、导入导出、托盘、更新检查、协议加载渲染层）。
   逐跳对照官方 breaking-changes 清单勾掉与本仓 API 面相关的条目。
4. **安全项顺带验证**：在升级分支试 `sandbox: true` 与 CSP（报告 H1），
   能开就开，不能开记录阻塞原因，不要阻塞升级本身。
5. **发布节奏**：升级版先发给自己真机用几天，再随正常版本发布；
   保留上一个安装包可回滚。版本号按正常发版流程走，不在升级分支里偷改。

## 不建议做的事

- 不要在功能开发分支里顺手升 Electron——出问题时无法二分定位。
- 不要为了升级顺带换打包工具/改更新链路，一次只动一层。
- 不要跳过真机回归只看 CI 绿：CI 只能证明能编译打包，证明不了
  托盘/通知/安装升级在 Windows 上行为正常。

## 2026-12-21 复核（第四部分 L4，只评估不升级）

- 现状未变：仍 Electron 30.5.1 / electron-vite 2.3.0 / vite 5.4.x /
  electron-builder 24.13.3，本批次按爸爸要求**未实际升级**，版本号未动。
- 本批次已把升级前的门禁补齐，可直接作为升级分支的回归基线：
  `npm run typecheck`（已开 noUnusedLocals/noUnusedParameters 并清零）、
  `npm run lint`（零依赖，error 门禁 + 存量警告分级）、`npm test`、
  `npm run build`，CI（windows-latest）四步全跑。
- `package.json` 已补 `engines.node >= 20`（开发机 Node 与 Electron 30
  内置 Node 20 的差异面收窄；CI 固定 Node 22）。
- 升级时仍按上文节奏：单开分支、工具链先行、Electron 分跳、爸爸 PC
  真机回归（启动/各库连接/查询/导入导出/托盘/更新检查/NSIS 覆盖升级），
  不与功能改动混提。驱动大版本（mongodb 5→7、redis 4→6、mssql 11→12、
  react 18→19）与 Electron 解耦，逐个评估、逐个回归，不打包一起升。
- 待爸爸决定：升级目标版本与时间窗口（建议取「最新稳定版往前一个大版本」，
  避开刚发布大版本的初期问题）；决定后单开分支执行，本评估不预设结论。
