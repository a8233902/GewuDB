/**
 * Esc 关闭浮层的栈（纯逻辑，可单测）。
 *
 * 多个弹窗叠开时（还原确认层盖在还原窗上、授权预览盖在监控窗上），
 * Esc 只应关闭最上层一个。每个浮层挂载时入栈、卸载时出栈，
 * 栈顶即最后挂载的浮层。enabled=false 的条目（如备份运行中不可关）
 * 跳过——但它下面的浮层也不能被顺手关掉，所以只认栈顶条目：
 * 栈顶禁用时整次 Esc 不处理任何浮层。
 */

export interface EscEntry {
  close: () => void
  enabled: () => boolean
  /** 禁用时是否拦截下层（如备份运行中：自己不能关，也不许关下面的） */
  blocking?: () => boolean
}

export class EscStack {
  private entries: EscEntry[] = []

  push(entry: EscEntry): () => void {
    this.entries.push(entry)
    return () => {
      const i = this.entries.indexOf(entry)
      if (i >= 0) this.entries.splice(i, 1)
    }
  }

  /**
   * 处理一次关闭键：从栈顶往下找第一个可用浮层并关闭，返回 true。
   * inactive 条目（条件层未打开）跳过；blocking 条目（运行中不可关）
   * 拦截整次按键，不关它下面的浮层。
   */
  handle(): boolean {
    for (let i = this.entries.length - 1; i >= 0; i--) {
      const entry = this.entries[i]
      if (entry.enabled()) {
        entry.close()
        return true
      }
      if (entry.blocking?.()) return false
    }
    return false
  }

  get size(): number {
    return this.entries.length
  }
}
