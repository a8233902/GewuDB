import React from 'react'
import { tPlain } from '../i18n'

type Props = {
  /** 出错时展示的标题（如「表设计器」「查询」） */
  label?: string
  /** 关闭回调（关掉当前崩溃的弹窗或标签） */
  onReset?: () => void
  children: React.ReactNode
}

type State = { error: Error | null }

/**
 * 渲染错误边界：任何组件抛错时只让该区域变成提示，不再整屏黑掉。
 * 容错行为——单个窗口异常不影响主界面。
 */
export class ErrorBoundary extends React.Component<Props, State> {
  state: State = { error: null }

  static getDerivedStateFromError(error: Error): State {
    return { error }
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    // 保留到控制台，便于定位（打包后仍可在 DevTools 看到）
    console.error('[render-error]', this.props.label || '', error, info?.componentStack)
  }

  /** 重试：只清掉错误、重新挂载子树；不能连带关标签/关弹窗，否则用户的 SQL 和状态全丢 */
  private retry = () => {
    this.setState({ error: null })
  }

  /** 关闭：清掉错误并走 onReset（关标签/关弹窗） */
  private close = () => {
    this.setState({ error: null })
    this.props.onReset?.()
  }

  render() {
    const { error } = this.state
    if (!error) return this.props.children
    return (
      <div className="err-boundary">
        <div className="eb-box">
          <div className="eb-title">{tPlain('{name}渲染失败', { name: this.props.label || tPlain('界面') })}</div>
          <div className="eb-msg">{error.message || String(error)}</div>
          <div className="eb-actions">
            <button className="btn primary" onClick={this.retry}>{tPlain('重试')}</button>
            <button className="btn ghost" onClick={this.close}>{tPlain('关闭')}</button>
          </div>
        </div>
      </div>
    )
  }
}
