/**
 * 还原备份确认文案：按实际勾选的对象动态生成。
 * 旧文案无条件称「全部现有的表和数据将被备份替换」，只备份/只还原 1 张表时
 * 严重夸大影响范围。返回 i18n 词条 key + 参数，由渲染层 t() 翻译。
 */
export interface RestoreConfirmText {
  key: string
  params: { db: string; names: string; n: number }
}

export function restoreConfirmText(opts: {
  database: string
  /** 已勾选要还原的对象名（表/视图/函数/事件合并） */
  picked: string[]
  /** 是否覆盖同名现有对象（高级页「覆盖现有的表」等开关的综合结果） */
  overwrite: boolean
}): RestoreConfirmText {
  const names = opts.picked.slice(0, 3).join('、')
  const params = { db: opts.database, names, n: opts.picked.length }
  if (opts.picked.length <= 1) {
    return {
      key: opts.overwrite
        ? '你确定吗？警告：数据库 {db} 中的「{names}」现有数据将被备份中的内容替换，未选中的对象不受影响。'
        : '你确定吗？将把备份中的「{names}」还原到数据库 {db}（未开启覆盖，未选中的对象不受影响）。',
      params
    }
  }
  return {
    key: opts.overwrite
      ? '你确定吗？警告：数据库 {db} 中以下 {n} 个对象的现有数据将被备份中的内容替换：{names} 等。未选中的对象不受影响。'
      : '你确定吗？将把备份中的 {n} 个对象（{names} 等）还原到数据库 {db}（未开启覆盖，未选中的对象不受影响）。',
    params
  }
}
