import React, { useEffect, useState } from 'react'
import { Icon } from './Icon'
import { useI18n } from '../i18n'
import { useStore } from '../store/useStore'
import type { UpdateCheckResult } from '@shared/types'

/**
 * 更新中心（对齐 DBX 的更新对话框）：
 * - 打开即自动检查一次（除非明确点了「稍后检查」）
 * - 有新版本：显示版本对比 + 更新说明 + 「前往下载」/「忽略此版本」
 * - 已是最新 / 未配置接口 / 检查失败：各自给出明确说明，不静默
 */
export function UpdateDialog({ onClose }: { onClose: () => void }) {
  const { t, m } = useI18n()
  const { settings, setSettings } = useStore()
  const [state, setState] = useState<UpdateCheckResult | null>(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [urlDraft, setUrlDraft] = useState(settings.updateUrl || '')
  const [showConfig, setShowConfig] = useState(!settings.updateUrl)

  const runCheck = async (url?: string) => {
    setLoading(true)
    // 空地址直接落到未配置态：既不发无谓 IPC，也避免接口缓存导致旧状态残留
    if (url === '' || (!url && !useStore.getState().settings.updateUrl)) {
      const empty: UpdateCheckResult = {
        current: '', latest: '', available: false, configured: false,
        error: t('未配置更新接口，请在下方填写接口地址后保存。')
      }
      setState(empty)
      window.dispatchEvent(new CustomEvent('gewudb:update-state', { detail: empty }))
      setLoading(false)
      if (url === '') {
        const s = useStore.getState().settings
        const next = { ...s, updateUrl: '' } as any
        setSettings(next)
        void window.api.app.saveSettings(next)
      }
      return
    }
    try {
      const r = await window.api.app.checkUpdate(url)
      setState(r)
      window.dispatchEvent(new CustomEvent('gewudb:update-state', { detail: r }))
      if (url !== undefined) {
        // 注意：zustand 的 set 不会同步反映到 getState()（React 18 批处理），
        // 持久化必须用刚拼好的 next，不能重新读 getState()，否则写回的是旧值
        const s = useStore.getState().settings
        const next = { ...s, updateUrl: url } as any
        setSettings(next)
        void window.api.app.saveSettings(next)
      }
    } catch (e: any) {
      setState({ current: '', latest: '', available: false, configured: !!settings.updateUrl, error: m(e?.message || String(e)) })
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    if (settings.updateUrl) void runCheck()
    else {
      setState({ current: '', latest: '', available: false, configured: false,
        error: t('未配置更新接口，请在下方填写接口地址后保存。') })
      setLoading(false)
    }
    // 只在挂载时检查一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const saveUrl = async () => {
    const url = urlDraft.trim()
    setBusy(true)
    await runCheck(url)
    setBusy(false)
    setShowConfig(false)
  }

  const ignore = async () => {
    if (!state?.latest) return
    const s = useStore.getState().settings
    const next = { ...s, ignoredUpdateVersion: state.latest } as any
    setSettings(next)
    void window.api.app.saveSettings(next)
    setState({ ...state, available: false })
  }

  const openDownload = () => {
    const u = state?.downloadUrl || settings.updateUrl
    if (u) void window.api.app.openExternal(u)
  }

  const hasUpdate = !!state?.available
  return <div className="overlay" onMouseDown={e => { if (e.target === e.currentTarget) onClose() }}>
    <div className="modal update-modal">
      <div className="modal-head"><Icon name="download" size={17} color="var(--accent)" /> {t('检查更新')}
        <div className="spacer" />
        <button type="button" className="btn ghost icon" title={t('关闭')} aria-label={t('关闭')} onClick={onClose}><Icon name="close" size={16} /></button>
      </div>
      <div className="modal-body update-body">
        <div className="update-hero">
          <div className="update-hero-icon"><Icon name={hasUpdate ? 'download' : 'check'} size={30} strokeWidth={1.6} color={hasUpdate ? 'var(--accent)' : 'var(--green)'} /></div>
          <div className="update-hero-text">
            <div className="update-hero-title">{loading ? t('正在检查更新…') : hasUpdate ? t('发现新版本') : state?.error ? t('检查失败') : t('已是最新版本')}</div>
            <div className="update-hero-sub">{t('当前版本')} <code>v{state?.current || '1.0.0'}</code>{state?.latest ? <> · {t('最新版本')} <code>v{state.latest}</code></> : null}</div>
          </div>
        </div>

        {state?.error && !hasUpdate && <div className="msg err" style={{ marginTop: 14 }}>
          {m(state.error)}
          <div className="hint-line" style={{ marginTop: 6 }}>{t('检查更新依赖外部接口，请在下方确认接口地址是否正确、可访问。')}</div>
        </div>}

        {hasUpdate && <>
          <div className="update-notes">
            <div className="form-section-title">{t('更新说明')}{state.publishedAt ? <span className="update-date"> · {state.publishedAt}</span> : null}</div>
            <div className="update-notes-body">{state.notes ? m(state.notes) : t('未提供更新说明，请前往下载页查看。')}</div>
          </div>
          <div className="update-actions">
            <button type="button" className="btn primary" disabled={!state.downloadUrl && !settings.updateUrl} onClick={openDownload}>
              <Icon name="download" size={14} /> {t('前往下载')}
            </button>
            <button type="button" className="btn ghost" onClick={() => void ignore()}>{t('忽略此版本')}</button>
          </div>
        </>}

        <div className="update-config">
          <button type="button" className="update-config-toggle" onClick={() => setShowConfig(v => !v)}>
            <Icon name="settings" size={13} /> {t('更新接口地址')} <Icon name={showConfig ? 'chevronDown' : 'chevron'} size={12} />
          </button>
          {showConfig && <div className="update-config-body">
            <div className="hint-line" style={{ margin: '0 0 8px' }}>{t('返回 JSON，其中 version 为最新版本号（必填），notes / url / publishedAt 可选。例如：{"version":"1.2.0","notes":"修复若干问题","url":"https://…"}')}</div>
            <div className="update-config-row">
              <input className="input" value={urlDraft} onChange={e => setUrlDraft(e.target.value)} placeholder="https://example.com/version.json" spellCheck={false} />
              <button type="button" className="btn" disabled={busy || !urlDraft.trim()} onClick={() => void saveUrl()}>{busy ? t('检查中…') : t('保存并检查')}</button>
            </div>
          </div>}
        </div>
      </div>
      <div className="modal-foot">
        <button type="button" className="btn" disabled={loading} onClick={() => void runCheck()}><Icon name="refresh" size={14} /> {t('重新检查')}</button>
        <button type="button" className="btn primary" onClick={onClose}>{t('关闭')}</button>
      </div>
    </div>
  </div>
}
