import React, { useEffect, useState } from 'react'
import { Icon } from './Icon'
import { useI18n } from '../i18n'
import { useStore } from '../store/useStore'
import type { SystemInfo, UpdateCheckResult } from '@shared/types'

const PROJECT_URL = 'https://gitee.com/explore/dbmanager?order=starred'
const ISSUES_URL = 'https://gitee.com/explore/dbmanager?order=starred'

/**
 * 设置 → 关于我们：应用版本 / 运行环境 / 数据目录 / 一键复制支持信息 /
 * 项目链接 / 检查更新。更新地址已内置，无需用户配置。
 */
export function AboutPanel() {
  const { t, m } = useI18n()
  const { settings, setSettings, toast } = useStore()
  const [info, setInfo] = useState<SystemInfo | null>(null)
  const [copied, setCopied] = useState(false)
  const [update, setUpdate] = useState<UpdateCheckResult | null>(null)
  const [checking, setChecking] = useState(false)

  useEffect(() => {
    void window.api.app.systemInfo().then(setInfo).catch(() => setInfo(null))
    // 打开页面即检查一次，直接展示当前是否最新版本
    setChecking(true)
    void window.api.app.checkUpdate().then(setUpdate).catch(() => setUpdate(null)).finally(() => setChecking(false))
  }, [])

  const supportText = info
    ? [
        `GewuDB ${info.version}`,
        `Electron ${info.electron} / Node ${info.node} / Chromium ${info.chrome}`,
        `${info.os} (${info.platform}, ${info.arch})`,
        `Data: ${info.dataDir}`
      ].join('\n')
    : ''

  const copyInfo = async () => {
    if (!supportText) return
    try { await navigator.clipboard.writeText(supportText) } catch { return }
    setCopied(true)
    setTimeout(() => setCopied(false), 1800)
  }

  const checkNow = async () => {
    setChecking(true)
    try { setUpdate(await window.api.app.checkUpdate()) } catch { setUpdate(null) }
    setChecking(false)
  }

  const toggleAuto = async () => {
    const s = useStore.getState().settings
    const next = { ...s, autoCheckUpdate: s.autoCheckUpdate === false } as any
    setSettings(next)
    await window.api.app.saveSettings(next)
  }

  const open = (url: string) => void window.api.app.openExternal(url)

  const rows: Array<[string, string]> = info ? [
    [t('版本'), `v${info.version}`],
    [t('Electron'), info.electron],
    [t('Node.js'), info.node],
    [t('Chromium'), info.chrome],
    [t('操作系统'), info.os],
    [t('系统架构'), info.arch],
    [t('数据目录'), info.dataDir]
  ] : []

  return <div className="about-panel">
    <div className="about-hero">
      <div className="about-logo">G</div>
      <div className="about-hero-text">
        <div className="about-title">GewuDB</div>
        <div className="about-subtitle">{t('跨平台多数据库管理工作台')}</div>
        <div className="about-version">{t('版本 {v}', { v: info?.version || '1.0.0' })} · MIT License</div>
      </div>
    </div>

    <div className="opt-card">
      <div className="about-card-head">
        <div>
          <div className="form-section-title" style={{ margin: 0 }}>{t('支持信息')}</div>
          <div className="hint-line" style={{ margin: '4px 0 0' }}>{t('反馈问题时附上这些信息，便于定位环境差异。')}</div>
        </div>
        <button type="button" className="btn" onClick={() => void copyInfo()} disabled={!info}>
          <Icon name={copied ? 'check' : 'copy'} size={13} /> {copied ? t('已复制') : t('复制支持信息')}
        </button>
      </div>
      <div className="about-rows">
        {rows.map(([k, v]) => <div className="about-row" key={k}>
          <div className="about-k">{k}</div>
          <div className="about-v" title={v}>{v}</div>
        </div>)}
        {!info && <div className="hint-line">{t('正在读取环境信息…')}</div>}
      </div>
    </div>

    <div className="opt-card">
      <div className="form-section-title" style={{ marginTop: 0 }}>{t('项目与文档')}</div>
      <div className="about-links">
        <button type="button" className="about-link" onClick={() => open(PROJECT_URL)}>
          <Icon name="database" size={16} /> <span>{t('Gitee 项目主页')}</span><Icon name="chevron" size={13} />
        </button>
        <button type="button" className="about-link" onClick={() => open(ISSUES_URL)}>
          <Icon name="warning" size={16} /> <span>{t('问题反馈 / Issues')}</span><Icon name="chevron" size={13} />
        </button>
        <button type="button" className="about-link" onClick={() => window.api.app.openStorageDir('config').then(() => toast(t('已打开配置目录'), 'ok')).catch(() => toast(t('打开失败'), 'err'))}>
          <Icon name="folder" size={16} /> <span>{t('打开配置与数据目录')}</span><Icon name="chevron" size={13} />
        </button>
      </div>
      <div className="hint-line" style={{ marginTop: 8 }}>{t('使用说明随安装包提供，也可在设置 → 存储中查看数据目录。')}</div>
    </div>

    <div className="opt-card">
      <div className="form-section-title" style={{ marginTop: 0 }}>{t('检查更新')}</div>
      <div className="hint-line" style={{ margin: '0 0 8px' }}>{t('更新地址已内置（读取仓库 update/latest.json），无需配置。发现新版本时启动会自动提醒并显示更新内容。')}</div>
      <div className="about-update-row">
        <label className="checkbox" style={{ margin: 0 }}>
          <input type="checkbox" checked={settings.autoCheckUpdate !== false} onChange={() => void toggleAuto()} />
          {t('启动时自动检查更新')}
        </label>
        <button type="button" className="btn" style={{ marginLeft: 'auto' }} disabled={checking} onClick={() => void checkNow()}>
          <Icon name="refresh" size={13} /> {checking ? t('检查中…') : t('立即检查')}
        </button>
      </div>
      {update && <div className={`about-update-state ${update.available ? 'has' : ''}`} style={{ marginTop: 10 }}>
        <Icon name={update.available ? 'cloudDownload' : update.error ? 'warning' : 'check'} size={14} />
        <span>{m(update.error || (update.available
          ? t('发现新版本 v{v}', { v: update.latest })
          : update.ignored
            ? t('已忽略新版本 v{v}', { v: update.latest })
            : t('已是最新版本 v{v}', { v: update.latest || update.current })))}</span>
        {update.available && update.downloadUrl && <button type="button" className="btn" onClick={() => open(update.downloadUrl!)}>{t('前往下载')}</button>}
      </div>}
    </div>

    <div className="about-footer">{t('GewuDB · 本地优先，数据不出机')}</div>
  </div>
}
