import React from 'react'
import { DB_BRAND_ICON } from '../dbBrandIcons'

/** 内联 SVG 图标集 —— 避免依赖图标库，打包体积更小 */
const paths: Record<string, React.ReactNode> = {
  database: <><ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v6c0 1.7 3.6 3 8 3s8-1.3 8-3V5"/><path d="M4 11v6c0 1.7 3.6 3 8 3s8-1.3 8-3v-6"/></>,
  table: <><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 10h18M9 10v10M15 10v10"/></>,
  view: <><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></>,
  collection: <><path d="M4 7h16M4 12h16M4 17h16"/><circle cx="2.5" cy="7" r=".6" fill="currentColor"/><circle cx="2.5" cy="12" r=".6" fill="currentColor"/><circle cx="2.5" cy="17" r=".6" fill="currentColor"/></>,
  function: <><path d="M8 20h3l2-5h3M6 4h3l2 11h3"/><path d="M4 4v16"/></>,
  procedure: <><rect x="4" y="3" width="16" height="18" rx="2"/><path d="M8 8h8M8 12h8M8 16h5"/></>,
  index: <><path d="M4 18L18 4M8 20L20 8"/><path d="M4 8h4M4 12h4"/></>,
  trigger: <><path d="M13 2L4 14h7l-1 8 9-12h-7l1-8z"/></>,
  server: <><rect x="3" y="3" width="18" height="7" rx="2"/><rect x="3" y="14" width="18" height="7" rx="2"/><path d="M7 6.5h.01M7 17.5h.01"/></>,
  plus: <path d="M12 5v14M5 12h14"/>,
  plusCircle: <><circle cx="12" cy="12" r="9"/><path d="M12 8.5v7M8.5 12h7"/></>,
  minusCircle: <><circle cx="12" cy="12" r="9"/><path d="M8.5 12h7"/></>,
  extract: <><path d="M4 17c1-7 5.5-10 13-10"/><path d="M13 3.5l4 3.5-4 3.5"/></>,
  search: <><circle cx="11" cy="11" r="7"/><path d="M20 20l-4-4"/></>,
  refresh: <><path d="M20 11a8 8 0 10-2.3 5.7"/><path d="M20 5v6h-6"/></>,
  play: <path d="M6 4l14 8-14 8V4z"/>,
  stop: <rect x="6" y="6" width="12" height="12" rx="1"/>,
  save: <><path d="M5 3h12l4 4v14H3V3h2z"/><path d="M7 3v6h10V3M7 21v-7h10v7"/></>,
  download: <><path d="M12 3v12M7 10l5 5 5-5"/><path d="M4 21h16"/></>,
  cloudDownload: <><path d="M12 13v8l-4-4"/><path d="m12 21 4-4"/><path d="M4.393 15.269A7 7 0 1 1 15.71 8h1.79a4.5 4.5 0 0 1 2.436 8.284"/></>,
  upload: <><path d="M12 21V9M7 14l5-5 5 5"/><path d="M4 3h16"/></>,
  copy: <><rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V4H4v12h4"/></>,
  trash: <><path d="M4 7h16M9 7V4h6v3M6 7l1 14h10l1-14"/></>,
  edit: <><path d="M4 20h4l10-10-4-4L4 16v4z"/><path d="M14 6l4 4"/></>,
  close: <path d="M6 6l12 12M18 6L6 18"/>,
  info: <><circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7h.01"/></>,
  settings: <><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 00.3 1.9l.1.1-2 2-.1-.1a1.7 1.7 0 00-1.9-.3 1.7 1.7 0 00-1 1.6V21h-3v-.2a1.7 1.7 0 00-1.1-1.6 1.7 1.7 0 00-1.9.3l-.1.1-2-2 .1-.1a1.7 1.7 0 00.3-1.9 1.7 1.7 0 00-1.6-1H3v-3h.2a1.7 1.7 0 001.6-1.1 1.7 1.7 0 00-.3-1.9l-.1-.1 2-2 .1.1a1.7 1.7 0 001.9.3H9a1.7 1.7 0 001-1.6V3h3v.2a1.7 1.7 0 001 1.6 1.7 1.7 0 001.9-.3l.1-.1 2 2-.1.1a1.7 1.7 0 00-.3 1.9V9a1.7 1.7 0 001.6 1H21v3h-.2a1.7 1.7 0 00-1.4 2z"/></>,
  history: <><path d="M3 12a9 9 0 109-9 9 9 0 00-7 3.3"/><path d="M3 4v5h5M12 7v5l3 2"/></>,
  swap: <><path d="M7 7h13l-3-3M17 17H4l3 3"/></>,
  sync: <><path d="M20 7a8 8 0 00-14-2L4 7"/><path d="M4 3v4h4"/><path d="M4 17a8 8 0 0014 2l2-2"/><path d="M20 21v-4h-4"/></>,
  shield: <><path d="M12 2l8 3v6c0 5-3.5 9-8 11-4.5-2-8-6-8-11V5l8-3z"/><path d="M9 12l2 2 4-4"/></>,
  chevron: <path d="M9 6l6 6-6 6"/>,
  chevronDown: <path d="M6 9l6 6 6-6"/>,
  chevronLeft: <path d="M15 6l-6 6 6 6"/>,
  skipStart: <><path d="M18 5.5v13"/><path d="M15.5 12L7 6.2v11.6L15.5 12z"/></>,
  skipEnd: <><path d="M6 5.5v13"/><path d="M8.5 12L17 6.2v11.6L8.5 12z"/></>,
  check: <path d="M4 12l5 5L20 6"/>,
  warning: <><path d="M12 3l10 18H2L12 3z"/><path d="M12 9v5M12 18h.01"/></>,
  moon: <path d="M20 14a8 8 0 11-10-10 7 7 0 0010 10z"/>,
  sun: <><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></>,
  monitor: <><rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/></>,
  folder: <path d="M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v9a2 2 0 01-2 2H5a2 2 0 01-2-2V7z"/>,
  panel: <><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M15 4v16"/></>,
  code: <><path d="M9 18l-6-6 6-6M15 6l6 6-6 6"/></>,
  key: <><circle cx="7.5" cy="15.5" r="4"/><path d="M10.5 12.5L20 3M17 3h3v3"/></>,
  palette: <><path d="M12 3a9 9 0 100 18c1.2 0 1.9-.9 1.9-1.8 0-1.4-1.2-1.7-1.2-2.8 0-.9.7-1.6 1.6-1.6H16a5 5 0 005-5c0-3.9-4-6.8-9-6.8z"/><circle cx="7.5" cy="11" r="1"/><circle cx="10" cy="7" r="1"/><circle cx="15" cy="7.5" r="1"/><circle cx="17.5" cy="11" r="1"/></>,
  columns: <><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M12 4v16M3 9h18"/></>,
  er: <><rect x="2" y="4" width="8" height="6" rx="1.5"/><rect x="14" y="14" width="8" height="6" rx="1.5"/><path d="M10 7h4a2 2 0 012 2v5"/></>,
  chart: <><path d="M4 20V10M10 20V4M16 20v-8M22 20H2"/></>,
  book: <><path d="M4 4h7a3 3 0 013 3v13a2 2 0 00-2-2H4V4z"/><path d="M20 4h-3a3 3 0 00-3 3v13a2 2 0 012-2h4V4z"/></>,
  gitee: <path fill="currentColor" stroke="none" d="M11.984 0A12 12 0 0 0 0 12a12 12 0 0 0 12 12 12 12 0 0 0 12-12A12 12 0 0 0 12 0a12 12 0 0 0-.016 0zm6.09 5.333c.328 0 .593.266.592.593v1.482a.594.594 0 0 1-.593.592H9.777c-.982 0-1.778.796-1.778 1.778v5.63c0 .327.266.592.593.592h5.63c.982 0 1.778-.796 1.778-1.778v-.296a.593.593 0 0 0-.592-.593h-4.15a.592.592 0 0 1-.592-.592v-1.482a.593.593 0 0 1 .593-.592h6.815c.327 0 .593.265.593.592v3.408a4 4 0 0 1-4 4H5.926a.593.593 0 0 1-.593-.593V9.778a4.444 4.444 0 0 1 4.445-4.444h8.296Z"/>,
  github: <path fill="currentColor" stroke="none" d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12"/>,
  wechat: <path fill="currentColor" stroke="none" d="M8.691 2.188C3.891 2.188 0 5.476 0 9.53c0 2.212 1.17 4.203 3.002 5.55a.59.59 0 0 1 .213.665l-.39 1.48c-.019.07-.048.141-.048.213 0 .163.13.295.29.295a.326.326 0 0 0 .167-.054l1.903-1.114a.864.864 0 0 1 .717-.098 10.16 10.16 0 0 0 2.837.403c.276 0 .543-.027.811-.05-.857-2.578.157-4.972 1.932-6.446 1.703-1.415 3.882-1.98 5.853-1.838-.576-3.583-4.196-6.348-8.596-6.348zM5.785 5.991c.642 0 1.162.529 1.162 1.18a1.17 1.17 0 0 1-1.162 1.178A1.17 1.17 0 0 1 4.623 7.17c0-.651.52-1.18 1.162-1.18zm5.813 0c.642 0 1.162.529 1.162 1.18a1.17 1.17 0 0 1-1.162 1.178 1.17 1.17 0 0 1-1.162-1.178c0-.651.52-1.18 1.162-1.18zm5.34 2.867c-1.797-.052-3.746.512-5.28 1.786-1.72 1.428-2.687 3.72-1.78 6.22.942 2.453 3.666 4.229 6.884 4.229.826 0 1.622-.12 2.361-.336a.722.722 0 0 1 .598.082l1.584.926a.272.272 0 0 0 .14.047c.134 0 .24-.111.24-.247 0-.06-.023-.12-.038-.177l-.327-1.233a.582.582 0 0 1-.023-.156.49.49 0 0 1 .201-.398C23.024 18.48 24 16.82 24 14.98c0-3.21-2.931-5.837-6.656-6.088zm-3.34 4.968c.535 0 .969.44.969.983a.976.976 0 0 1-.969.983.976.976 0 0 1-.969-.983c0-.542.434-.983.97-.983zm4.727 0c.535 0 .969.44.969.983a.976.976 0 0 1-.969.983.976.976 0 0 1-.969-.983c0-.542.434-.983.97-.983z"/>,
  external: <><path d="M14 4h6v6"/><path d="M20 4l-9 9"/><path d="M18 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4"/></>,
  sparkles: <><path d="M12 3l1.8 4.6L18 9l-4.2 1.4L12 15l-1.8-4.6L6 9l4.2-1.4L12 3z"/><path d="M18.5 15l.8 2 2 .8-2 .8-.8 2-.8-2-2-.8 2-.8.8-2z"/></>,
  // 分类图标
  query: <><path d="M4 5h16M4 10h11M4 15h16M4 20h8"/><path d="M18 17l3 2-3 2"/></>,
  /** 「查询」分类：漏斗（筛选）图标 */
  funnel: <><path d="M3 4.5h18l-6.8 8v6.2l-4.4 2.3V12.5L3 4.5z"/></>,
  /** 已保存的查询文件：纸张 + 左上蓝色小圆点 */
  queryFile: <><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/><circle cx="8.6" cy="15.6" r="1.7" fill="#3d8ee0" stroke="none"/><path d="M11.4 15.6H17"/></>,
  backup: <><path d="M12 3l7 3v5c0 4.5-3 8-7 10-4-2-7-5.5-7-10V6l7-3z"/><path d="M9 12h6M12 9v6"/></>,
  clock: <><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></>,
  usergroup: <><circle cx="9" cy="8" r="3"/><path d="M3 20v-2a6 6 0 0112 0v2"/><path d="M16 5a3 3 0 010 6M17 14a5 5 0 014 5v1"/></>,
  group: <><path d="M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v9a2 2 0 01-2 2H5a2 2 0 01-2-2V7z"/></>,
  // 数据库圆柱：打开=绿色实心，关闭=银灰实心
  dbOpen: <><path d="M4.5 6v11.5c0 1.8 3.4 3.2 7.5 3.2s7.5-1.4 7.5-3.2V6" fill="#2fb862" stroke="#218c4c" strokeWidth=".5"/><ellipse cx="12" cy="6" rx="7.5" ry="3" fill="#43cf74" stroke="#218c4c" strokeWidth=".5"/><path d="M4.5 10c0 1.8 3.4 3.2 7.5 3.2s7.5-1.4 7.5-3.2" fill="none" stroke="#8aecc0" strokeWidth=".7" opacity=".55"/><ellipse cx="12" cy="6" rx="5" ry="1.8" fill="#6ee098" stroke="none" opacity=".5"/></>,
  dbClosed: <><path d="M4.5 6v11.5c0 1.8 3.4 3.2 7.5 3.2s7.5-1.4 7.5-3.2V6" fill="#8d98a3" stroke="#6f7a85" strokeWidth=".5"/><ellipse cx="12" cy="6" rx="7.5" ry="3" fill="#a7b1bb" stroke="#6f7a85" strokeWidth=".5"/><path d="M4.5 10c0 1.8 3.4 3.2 7.5 3.2s7.5-1.4 7.5-3.2" fill="none" stroke="#d3dae1" strokeWidth=".7" opacity=".55"/><ellipse cx="12" cy="6" rx="5" ry="1.8" fill="#c4ccd4" stroke="none" opacity=".45"/></>,
  // 线条叶子（MongoDB，与其余线条图标同风格）
  leafLine: <><path d="M12 2.5c3.1 3.1 4.8 6.2 4.8 9.7 0 3.9-1.9 6.8-4.8 9.3-2.9-2.5-4.8-5.4-4.8-9.3 0-3.5 1.7-6.6 4.8-9.7z"/><path d="M12 5v16"/></>,
  // 连接方块内的白色图标（带深色细节，直接上色，不用 filter 抹平）
  dolphinW: <><path d="M3.5 8.2c.3-1.9 1.9-3.3 3.9-3.5.3-1.6 1.5-2.8 3-3.2-.5 1.3-.5 2.6.1 3.8 2.3.5 4.3 1.9 5.6 3.9 1.9-1.1 4-1.5 6.1-1.2-1.2 1.1-2 2.5-2.4 4.1.9.6 1.8.9 2.8 1-2.3.7-4.4.4-6.2-.6-.9 1.9-2.5 3.3-4.5 4-.6-1.7-.7-3.5-.3-5.2-2.3-.3-4.4-1.5-5.8-3.3-.9.5-1.9.6-2.9.4.5-.6.8-1.4.6-2.2z" fill="#fff" stroke="none"/><circle cx="6.7" cy="7.7" r=".95" fill="#1b1b1b" stroke="none"/></>,
  cylinderW: <><path d="M5 6v10c0 1.7 3.1 3 7 3s7-1.3 7-3V6" fill="#f4f5f6" stroke="none"/><ellipse cx="12" cy="6" rx="7" ry="3" fill="#fff" stroke="none"/><path d="M5 10c0 1.7 3.1 3 7 3s7-1.3 7-3" fill="none" stroke="#2e3338" strokeWidth="1.1"/><ellipse cx="12" cy="6" rx="7" ry="3" fill="none" stroke="#2e3338" strokeWidth="1"/></>,
  leafW: <><path d="M12 2c3.2 3.2 5 6.4 5 10 0 4-2 7-5 10-3-3-5-6-5-10 0-3.6 1.8-6.8 5-10z" fill="#fff" stroke="#2f7d26" strokeWidth=".8"/><path d="M12 4v15" stroke="#3d9433" strokeWidth="1.2" fill="none"/></>,
  // —— 标题栏 / 侧栏工具按钮——
  /** 「窗口置顶」：图钉（上一版造型，按用户要求不动）。
      置顶与未置顶共用同一枚，靠按钮底色区分——小尺寸上叠一道斜线只会糊成「X」 */
  pin: <><path d="M12 17.5V22"/><path d="M9 10.8a2 2 0 0 1-1.1 1.8l-1.8.9A2 2 0 0 0 5 15.2v.8a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.8a2 2 0 0 0-1.1-1.8l-1.8-.9A2 2 0 0 1 15 10.8V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/></>,
  chevronsRight: <><path d="M13 7l5 5-5 5"/><path d="M6 7l5 5-5 5"/></>,
  chevronsLeft: <><path d="M11 7l-5 5 5 5"/><path d="M18 7l-5 5 5 5"/></>,
  collapseAll: <><path d="M7 20l5-5 5 5"/><path d="M7 4l5 5 5-5"/></>,
  minus: <path d="M5 12h14"/>,
  square: <rect x="5" y="5" width="14" height="14" rx="1.5"/>,
  restore: <><rect x="3.5" y="8" width="11" height="11" rx="1.5"/><path d="M8 8V6.5A1.5 1.5 0 0 1 9.5 5h9A1.5 1.5 0 0 1 20 6.5v9a1.5 1.5 0 0 1-1.5 1.5H17"/></>,
  filePlus: <><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/><path d="M12 12v5M9.5 14.5h5"/></>,
  keyboard: <><rect x="2" y="6" width="20" height="12" rx="2"/><path d="M6 10h.01M10 10h.01M14 10h.01M18 10h.01M7 14h10"/></>,
  // 数据库专用彩色图标（fill 用 currentColor / 固定色，由 wrapper 控制）
  mysql: <><path d="M3 16c3-1 5-4 8-6 2-1.4 4-2 6-2l3-3-1 4 2 2-3 1c-1 3-4 5-7 5-3 0-5-1-8-1z" fill="#00758f" stroke="none"/><circle cx="16.5" cy="9" r="1" fill="#fff" stroke="none"/><path d="M4 17c2 1 4 1.5 6 1.5" stroke="#f29111" strokeWidth="1.6" fill="none"/></>,
  mssql: <><ellipse cx="12" cy="5" rx="8" ry="3" fill="#ba2d24" stroke="none"/><path d="M4 5v6c0 1.7 3.6 3 8 3s8-1.3 8-3V5" fill="#ba2d24" stroke="none"/><path d="M4 11v6c0 1.7 3.6 3 8 3s8-1.3 8-3v-6" fill="#a12720" stroke="none"/></>,
  mongodb: <><path d="M12 2c3 3 5 6 5 10 0 4-2 7-5 10-3-3-5-6-5-10 0-4 2-7 5-10z" fill="#4db33d" stroke="none"/><path d="M12 4v16" stroke="#2f7d26" strokeWidth="1.2"/></>,
  postgres: <><ellipse cx="12" cy="5" rx="8" ry="3" fill="#336791" stroke="none"/><path d="M4 5v6c0 1.7 3.6 3 8 3s8-1.3 8-3V5" fill="#336791" stroke="none"/><path d="M4 11v6c0 1.7 3.6 3 8 3s8-1.3 8-3v-6" fill="#2b577a" stroke="none"/></>
}

/**
 * 图标尺寸按调用方写的 size 原样渲染，恢复 11–20px 的尺寸层级
 * （菜单勾/树节点小、工具栏中、弹窗标题大）。
 * 旧版 ICON_MIN=16 把 83% 写了 11–15px 的调用点全部钳成 16px，
 * 调小图标毫无变化、层级被抹平，已去掉钳制（ICON_MIN 保留为 0 兼容旧引用）。
 * 小尺寸下按比例补偿线宽，避免 12px 图标细线发虚（UX-12）。
 */
export const ICON_MIN = 0
export function Icon({ name, size = 16, color, style, strokeWidth }: { name: string; size?: number; color?: string; style?: React.CSSProperties; strokeWidth?: number }) {
  const s = Math.max(ICON_MIN, size)
  const sw = strokeWidth ?? (s <= 12 ? 2.2 : s <= 14 ? 2.0 : 1.8)
  return (
    <svg width={s} height={s} viewBox="0 0 24 24" fill="none" stroke={color || 'currentColor'} strokeWidth={sw}
      strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0, ...style }} aria-hidden="true" focusable="false">
      {paths[name] || paths.info}
    </svg>
  )
}

export const dbGlyph: Record<string, string> = { mysql: '🐬', mariadb: '🐬', mssql: '🟦', mongodb: '🍃', postgres: '🐘', sqlite: '📄', redis: '🔵' }
export const dbLabel: Record<string, string> = { mysql: 'MySQL', mariadb: 'MariaDB', mssql: 'SQL Server', mongodb: 'MongoDB', postgres: 'PostgreSQL', sqlite: 'SQLite', redis: 'Redis' }

/** 纯品牌图标（无状态点）：用于「新建连接」类型卡片与已选提示 */
export function DbBrandIcon({ type, size = 16 }: { type: string; size?: number }) {
  const src = DB_BRAND_ICON[CONN_ASSET[type] || type] || DB_BRAND_ICON.mysql
  return <img className="db-brand" src={src} alt="" draggable={false} style={{ width: size, height: size }} />
}

/** 连接类型：图标（内联 data URI）+ 在线状态点 */
const CONN_ASSET: Record<string, string> = {
  mysql: 'mysql', mariadb: 'mariadb', mssql: 'sqlserver', postgres: 'postgres', mongodb: 'mongodb', sqlite: 'sqlite', redis: 'redis'
}
export function DbTypeIcon({ type, size = 16, connected = true }: { type: string; size?: number; connected?: boolean }) {
  const src = DB_BRAND_ICON[CONN_ASSET[type] || 'mysql'] || DB_BRAND_ICON.mysql
  return <span className={`conn-type-line ${connected ? 'on' : 'off'}`} title={dbLabel[type] || type}
    style={{ width: size, height: size }}>
    <img className="ct-img" src={src} alt="" draggable={false}
      style={{ width: size, height: size }} />
    <i className="ct-dot" />
  </span>
}

/** 数据库节点：线条圆柱（颜色交给 CSS —— 默认灰、打开强调色、选中跟随前景） */
export function DbCylIcon({ size = 18, opened = false }: { size?: number; opened?: boolean }) {
  return <span className={`db-cyl ${opened ? 'open' : ''}`}>
    <Icon name="database" size={size - 3} />
  </span>
}
