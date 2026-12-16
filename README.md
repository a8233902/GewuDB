# GewuDB

一款本地桌面数据库管理工作台，支持 **MySQL / SQL Server / MongoDB / Redis / PostgreSQL / SQLite**，覆盖连接、查询、编辑、导入导出、结构同步、备份与计划任务等高频场景。

界面与交互桌面端习惯设计，支持中英文切换、多套主题与字体、绿色版免安装使用。

> 全部数据保存在本机，不上传、不联网（检查更新会请求仓库内置的版本清单地址，可在设置中关闭）。

## 功能

- **多数据库连接**：MySQL、SQL Server、MongoDB、Redis、PostgreSQL、SQLite；支持 SSL/TLS 与 SSH 隧道，密码使用 AES-256-GCM 加密并绑定本机，不明文存储
- **对象树**：连接 → 数据库 → 对象分类 → 对象，按类型着色、右键菜单直达操作
- **SQL 编辑器**：CodeMirror 6，语法高亮、自动补全、字段/表结构悬停、多标签结果集、执行计划、分批加载
- **数据浏览与编辑**：虚拟滚动大表、单元格就地编辑、筛选排序、CSV / Excel / SQL 导入导出
- **表设计器与对象管理**：可视化建表/改表，视图、函数、存储过程、索引与外键
- **数据同步与结构同步**：类型感知比对，保留精度，生成外键配置
- **转储与计划任务**：结构/数据 SQL 转储、定时备份，失败通知
- **个性化**：13 套主题、界面字体与缩放、亮/暗/跟随系统、密度与圆角可调，中英文即时切换
- **检查更新与关于**：更新地址内置（读取仓库 `update/latest.json`），启动自动检查，发现新版本时弹窗提示版本号与更新内容并跳转下载页

完整操作说明见 [`使用说明.md`](./使用说明.md)。

## 快速开始

### 方式 A：运行源码（开发模式）

需要 Node.js 18+。

```bash
git clone https://github.com/a8233902/GewuDB.git
cd GewuDB
npm install
npm run dev
```

### 方式 B：构建安装包

```bash
npm run build          # 构建到 out/
npm run dist:win       # Windows NSIS 安装包
npm run dist:portable  # Windows 免安装绿色版
```

构建产物在 `dist/`，已被 `.gitignore` 忽略。

> 应用无需本机预装 mysql / mongo 命令行工具，数据库驱动已内置。

## 技术栈

| 层 | 技术 |
|---|---|
| 桌面壳 | Electron 30 |
| 构建 | electron-vite、Vite |
| UI | React 18、zustand、CodeMirror 6 |
| 语言 | TypeScript |
| 打包 | electron-builder |

## 项目结构

```
src/
  main/          主进程：IPC、数据库驱动、服务（同步/备份/导出/更新）
  preload/       预加载脚本，桥接主进程 API
  renderer/      React 渲染层：组件、状态、样式
  shared/        共享类型、i18n、工具
```

## 许可

[MIT](./LICENSE)
