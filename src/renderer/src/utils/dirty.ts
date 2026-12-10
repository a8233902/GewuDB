/** 判断查询标签是否存在未落盘的内容（标签名前的 * 号、「关闭前提示」都依赖它）。
 *
 *  抽成公共模块的原因：重启应用（数据目录变更）前也要做同样的判断——那条路径
 *  走的是 app.exit()，不会经过 before-quit 的询问，只能由调用方自己先把关。
 *
 *  新建（从未保存过）的查询是否算脏由 promptNew 决定，对齐 Navicat 的
 *  「在关闭前提示保存新建的查询或配置文件」选项：默认不提示（临时查一下就关掉很常见），
 *  用户勾选后才拦。已保存过的查询被改动则一律算脏。 */
export type DirtyTab = { kind: string; sql?: string; queryId?: string; savedSql?: string }

export const isDirty = (tab: DirtyTab, promptNew = false): boolean =>
  tab.kind === 'query' &&
  (tab.queryId ? (tab.sql || '') !== (tab.savedSql ?? '') : promptNew && !!(tab.sql || '').trim())
