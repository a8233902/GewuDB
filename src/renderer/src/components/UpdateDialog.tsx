import React, { useEffect, useState } from 'react'
import { Icon } from './Icon'
import { useI18n } from '../i18n'
import { useStore } from '../store/useStore'
import type { UpdateCheckResult } from '@shared/types'

/**
 * 更新中心（更新清单地址内置，无需配置）：
 * - 打开即检查；启动静默检查发现新版本时会传入 initial 直接展示
 * - 有新版本：显示版本对比 + 更新说明 + 「前往下载」/「忽略此版本」
 * - 已忽略：说明忽略的是哪个版本，并给出「恢复提示」，不再假装「已是最新版本」
 * - 已是最新 / 检查失败：各自给出明确说明，不静默
 */
export function UpdateDialog({ onClose, initial }: { onClose: () => void; initial?: UpdateCheckResult | null }) {
  const { t, m } = useI18n()
  const { setSettings } = useStore()
  const [state, setState] = useState<UpdateCheckResult | null>(initial ?? null)
  const [loading, setLoading] = useState(!initial)

  const runCheck = async () => {
    setLoading(true)
    try {
      const r = await window.api.app.checkUpdate()
      setState(r)
      window.dispatchEvent(new CustomEvent('gewudb:update-state', { detail: r }))
    } catch (e: any) {
      setState({ current: '', latest: '', available: false, configured: true, error: m(e?.message || String(e)) })
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    // 启动自动检查发现新版本时会传入 initial：直接展示，不再重复请求接口
    if (initial) return
    void runCheck()
    // 只在挂载时检查一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const ignore = async () => {
    if (!state?.latest) return
    const s = useStore.getState().settings
    const next = { ...s, ignoredUpdateVersion: state.latest } as any
    setSettings(next)
    void window.api.app.saveSettings(next)
    const r = { ...state, available: false, ignored: true }
    setState(r)
    // 标题栏按钮靠这个事件同步，否则「忽略」后按钮还亮着
    window.dispatchEvent(new CustomEvent('gewudb:update-state', { detail: r }))
  }

  /** 取消忽略：清掉记录后立刻重新检查，被忽略的版本会重新提示 */
  const restore = async () => {
    const s = { ...useStore.getState().settings } as any
    delete s.ignoredUpdateVersion
    setSettings(s)
    void window.api.app.saveSettings(s)
    await runCheck()
  }

  const openDownload = () => {
    const u = state?.downloadUrl
    if (u) void window.api.app.openExternal(u)
  }

  const hasUpdate = !!state?.available
  const isIgnored = !!state?.ignored && !hasUpdate
  return <div className="overlay" onMouseDown={e => { if (e.target === e.currentTarget) onClose() }}>
    <div className="modal update-modal">
      <div className="modal-head"><Icon name="cloudDownload" size={17} color="var(--accent)" /> {t('检查更新')}
        <div className="spacer" />
        <button type="button" className="btn ghost icon" title={t('关闭')} aria-label={t('关闭')} onClick={onClose}><Icon name="close" size={16} /></button>
      </div>
      <div className="modal-body update-body">
        <div className="update-hero">
          <div className="update-hero-icon"><Icon name={hasUpdate ? 'cloudDownload' : 'check'} size={30} strokeWidth={1.6} color={hasUpdate ? 'var(--accent)' : 'var(--green)'} /></div>
          <div className="update-hero-text">
            <div className="update-hero-title">{loading ? t('正在检查更新…') : hasUpdate ? t('发现新版本') : state?.error ? t('检查失败') : isIgnored ? t('已忽略此版本') : t('已是最新版本')}</div>
            <div className="update-hero-sub">{t('当前版本')} <code>v{state?.current || '1.0.0'}</code>{state?.latest ? <> · {t('最新版本')} <code>v{state.latest}</code></> : null}</div>
          </div>
        </div>

        {state?.error && !hasUpdate && <div className="msg err" style={{ marginTop: 14 }}>
          {m(state.error)}
          <div className="hint-line" style={{ marginTop: 6 }}>{t('检查更新依赖外部网络，请确认网络可访问后重试。')}</div>
        </div>}

        {isIgnored && <>
          <div className="hint-line" style={{ marginTop: 14 }}>{t('已忽略 v{v}，启动时不再提示。', { v: state?.latest || '' })}</div>
          <div className="update-actions">
            <button type="button" className="btn" onClick={() => void restore()}>{t('恢复提示')}</button>
          </div>
        </>}

        {hasUpdate && <>
          <div className="update-notes">
            <div className="form-section-title">{t('更新说明')}{state.publishedAt ? <span className="update-date"> · {state.publishedAt}</span> : null}</div>
            <div className="update-notes-body">{state.notes ? m(state.notes) : t('未提供更新说明，请前往下载页查看。')}</div>
          </div>
          <div className="update-actions">
            <button type="button" className="btn primary" disabled={!state.downloadUrl} onClick={openDownload}>
              <Icon name="download" size={14} /> {t('前往下载')}
            </button>
            <button type="button" className="btn ghost" onClick={() => void ignore()}>{t('忽略此版本')}</button>
          </div>
        </>}
      </div>
      <div className="modal-foot">
        <button type="button" className="btn" disabled={loading} onClick={() => void runCheck()}><Icon name="refresh" size={14} /> {t('重新检查')}</button>
        <button type="button" className="btn primary" onClick={onClose}>{t('关闭')}</button>
      </div>
    </div>
  </div>
}
