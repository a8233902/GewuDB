/**
 * 慢加载中央浮层（参考 DBX DataGridBusyOverlay）的纯逻辑：
 * 短加载不闪浮层，过阈值才在结果区中央显示 spinner + 已耗时 + 停止按钮。
 */

/** 浮层出现延迟：低于此耗时的加载不显示，避免快速翻页/执行闪一下 */
export const BUSY_OVERLAY_DELAY_MS = 300

/** 是否应显示浮层：正在忙且已超过延迟阈值 */
export function shouldShowBusyOverlay(active: boolean, elapsedMs: number): boolean {
  return active && Number.isFinite(elapsedMs) && elapsedMs >= BUSY_OVERLAY_DELAY_MS
}

/**
 * 已耗时秒数，一位小数（与 DBX formatElapsedSeconds 一致：
 * 底部完成耗时也是「x.x s」格式，加载中与完成后不跳格式）。
 */
export function formatBusyElapsedSeconds(ms: number): string {
  return (Math.max(0, Number.isFinite(ms) ? ms : 0) / 1000).toFixed(1)
}
