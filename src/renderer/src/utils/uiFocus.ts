/**
 * 最近一次鼠标按下发生在哪个区域。
 *
 * Ctrl+C / Ctrl+V 要在「对象树」和「数据网格」之间分流，只看 `document.activeElement`
 * 不行：td / tr / div 都不可聚焦，点完网格后 activeElement 还是 body，
 * 侧栏就会把网格里的粘贴当成「粘贴表」抢走（曾导致复制数据时反复弹「复制表为」）。
 * 所以在两边的根节点上记录 mousedown 落点，按键处理时按这个标记让位。
 */
export type FocusArea = 'grid' | 'tree' | 'other'

let area: FocusArea = 'other'

export const setFocusArea = (a: FocusArea) => { area = a }
export const getFocusArea = () => area
