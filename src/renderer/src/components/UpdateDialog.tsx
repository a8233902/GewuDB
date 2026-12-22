import { useEffect, useState } from 'react'
import { Icon } from './Icon'
import { useI18n } from '../i18n'
import { useEscClose } from '../utils/useEscClose'
import { useStore } from '../store/useStore'
import type { UpdateCheckResult, UpdateDownloadState } from '@shared/types'
import { currentVersionDisplay } from '@shared/lowExpC'

/**
 * 更新中心（更新清单地址内置，无需配置）：
 * - 打开即检查；启动静默检查发现新版本时会传入 initial 直接展示
 * - 有新版本：版本对比 + 更新说明 + 「后台下载 / 忽略此版本」
 * - 后台下载：主进程下载到系统下载目录，进度条 + 取消；关掉弹窗继续下载，重开恢复状态
 * - 下载完成：提示「重启并更新」，用户点击后才安装并重启（NSIS 安装包静默安装并自动重启）
 * - 已忽略：说明忽略的是哪个版本，并给出「恢复提示」，不再假装「已是最新版本」
 * - 已是最新 / 检查失败：各自给出明确说明，不静默
 */
export function UpdateDialog({ onClose, initial }: { onClose: () => void; initial?: UpdateCheckResult | null }) {
  const { t, m } = useI18n()
  useEscClose(onClose)
  // selector 化（性能组 11）：裸 useStore() 会让任意 store 变化（toast/状态栏/标签）都重渲染本弹窗
  const setSettings = useStore(s => s.setSettings)
  const [state, setState] = useState<UpdateCheckResult | null>(initial ?? null)
  // 真实当前版本（主进程 app.getVersion()，即 package 版本）：打开即取，
  // 检查结果回来前也直接显示它，不再拿写死的 1.0.0 顶替闪一下旧号
  const [appVersion, setAppVersion] = useState(initial?.current || '')
  const [loading, setLoading] = useState(!initial)
  const [dl, setDl] = useState<UpdateDownloadState>({ status: 'idle' })
  const [dlReady, setDlReady] = useState(false)
  const [installError, setInstallError] = useState('')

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
    void window.api.app.version().then(v => { if (v) setAppVersion(String(v)) }).catch(() => {})
    // 启动自动检查发现新版本时会传入 initial：直接展示，不再重复请求接口
    if (initial) return
    void runCheck()
    // 只在挂载时检查一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    // 下载在主进程：重开弹窗时恢复进度 / 完成态（含重启后从落盘记录恢复），之后靠事件持续刷新
    let alive = true
    void window.api.app.updateDownloadState()
      .then(s => { if (alive) setDl(s) })
      .catch(() => {})
      .finally(() => { if (alive) setDlReady(true) })
    const off = window.api.onUpdateDownloadProgress(s => { if (alive) setDl(s) })
    return () => { alive = false; off() }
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

  /** 后台下载：只下载，不安装；完成停在 done，等用户点「重启并更新」 */
  const startDownload = () => {
    if (!state?.fileUrl) return
    setInstallError('')
    setDl({ status: 'downloading', version: state.latest, loaded: 0, total: 0, percent: null })
    void window.api.app.downloadUpdate(state.fileUrl, state.latest, state.fileName, state.fileUrlAlt).then(path => {
      setDl(prev => prev.status === 'downloading'
        ? { status: 'done', version: state.latest, path, loaded: prev.loaded ?? 0, total: prev.total ?? 0, percent: 100 }
        : prev)
    }).catch((e: any) => {
      if (e?.name === 'CanceledError') return
      setDl(prev => prev.status === 'downloading'
        ? { status: 'error', version: state.latest, error: m(e?.message || String(e)) }
        : prev)
    })
  }

  /** 用户确认后安装：主进程启动 NSIS 安装包静默覆盖安装并自动重启；失败则回到 done 允许重试 */
  const startInstall = () => {
    if (!dl.path) return
    setInstallError('')
    setDl(prev => ({ ...prev, status: 'installing' }))
    void window.api.app.installUpdate(dl.path, state?.latest || dl.version).catch((e: any) => {
      setInstallError(m(e?.message || String(e)))
      setDl(prev => ({ ...prev, status: 'done' }))
    })
  }

  const cancelDownload = () => { void window.api.app.cancelUpdateDownload() }

  const downloading = dl.status === 'downloading'
  const installing = dl.status === 'installing'
  // 已下载的版本必须就是清单里的最新版本：清单又发了新版本时，旧安装包不能再拿来「重启并更新」
  const downloaded = dl.status === 'done' && !!dl.path && dl.version === state?.latest
  const dlError = dl.status === 'error' ? dl.error : ''
  const hasUpdate = !!state?.available
  const isIgnored = !!state?.ignored && !hasUpdate
  return <div className="overlay" onMouseDown={e => { if (e.target === e.currentTarget) onClose() }}>
    <div className="modal update-modal">
      <div className="modal-head"><Icon name="cloudDownload" size={17} color="var(--accent-ink)" /> {t('检查更新')}
        <div className="spacer" />
        <button type="button" className="btn ghost icon" title={t('关闭')} aria-label={t('关闭')} onClick={onClose}><Icon name="close" size={16} /></button>
      </div>
      <div className="modal-body update-body">
        <div className="update-hero">
          <div className="update-hero-icon"><Icon name={hasUpdate ? 'cloudDownload' : 'check'} size={30} strokeWidth={1.6} color={hasUpdate ? 'var(--accent-ink)' : 'var(--green)'} /></div>
          <div className="update-hero-text">
            <div className="update-hero-title">{loading ? t('正在检查更新…') : hasUpdate ? t('发现新版本') : state?.error ? t('检查失败') : isIgnored ? t('已忽略此版本') : t('已是最新版本')}</div>
            <div className="update-hero-sub">{t('当前版本')} <code>{currentVersionDisplay(state?.current, appVersion) ? `v${currentVersionDisplay(state?.current, appVersion)}` : '…'}</code>{state?.latest ? <> · {t('最新版本')} <code>v{state.latest}</code></> : null}</div>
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
            <div className="update-notes-body">{state.notes ? m(state.notes) : t('未提供更新说明。')}</div>
          </div>

          {(dlError || installError) && <div className="msg err" style={{ marginTop: 10 }}>{m(dlError || installError)}</div>}
          {!state.fileUrl && <div className="hint-line" style={{ marginTop: 10 }}>{t('清单未配置安装包直链，无法在应用内更新。')}</div>}

          {downloaded && <div className="hint-line" style={{ marginTop: 10 }}>{t('新版本 v{v} 已下载，重启即可更新', { v: dl.version || state.latest || '' })}</div>}

          <div className="update-actions">
            {!downloading && !installing && <button type="button" className="btn ghost" onClick={() => void ignore()}>{t('忽略此版本')}</button>}

            {downloading || installing ? (
              <div className="update-dl-progress">
                <div className="update-dl-line">
                  <span>{installing ? t('正在安装，应用即将重启…') : dl.percent == null ? t('正在下载…') : t('下载中 {p}%', { p: dl.percent })}</span>
                  {downloading && <button type="button" className="btn ghost icon" title={t('取消下载')} aria-label={t('取消下载')} onClick={cancelDownload}><Icon name="close" size={13} /></button>}
                </div>
                <div className="update-dl-track">
                  <div className={(installing || dl.percent == null) ? 'update-dl-fill indeterminate' : 'update-dl-fill'} style={installing || dl.percent == null ? undefined : { width: `${Math.max(2, dl.percent)}%` }} />
                </div>
              </div>
            ) : downloaded ? (
              <button type="button" className="btn primary" disabled={!dl.path} onClick={startInstall}>
                <Icon name="refresh" size={14} /> {t(installError ? '重试更新' : '重启并更新')}
              </button>
            ) : (
              <button type="button" className="btn primary" disabled={!state.fileUrl || !dlReady} title={!state.fileUrl ? t('清单未配置安装包直链，无法在应用内更新。') : undefined} onClick={startDownload}>
                <Icon name="download" size={14} /> {t(dlError ? '重试下载' : '后台下载')}
              </button>
            )}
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
