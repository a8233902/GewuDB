import React, { useEffect, useState } from 'react'
import { Icon } from './Icon'
import { useI18n } from '../i18n'
import { useStore } from '../store/useStore'
import type { SystemInfo, UpdateCheckResult } from '@shared/types'

const PROJECT_URL = 'https://gitee.com/explore/dbmanager?order=starred'
const ISSUES_URL = 'https://gitee.com/explore/dbmanager?order=starred'

/**
 * 设置 → 关于我们：应用版本 / 运行环境 / 数据目录 / 一键复制支持信息 /
 * 项目链接 / 更新接口配置。文案与 DBX 的 About 页对齐，链接改为本项目自己的。
 */
export function AboutPanel() {
  const { t, m } = useI18n()
  const { settings, setSettings, toast } = useStore()
  const [info, setInfo] = useState<SystemInfo | null>(null)
  const [copied, setCopied] = useState(false)
  const [urlDraft, setUrlDraft] = useState(settings.updateUrl || '')
  const [saved, setSaved] = useState(false)
  const [update, setUpdate] = useState<UpdateCheckResult | null>(null)
  const [checking, setChecking] = useState(false)

  useEffect(() => {
    void window.api.app.systemInfo().then(setInfo).catch(() => setInfo(null))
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

  const saveUpdateSettings = async () => {
    const url = urlDraft.trim()
    const s = useStore.getState().settings
    const next = { ...s, updateUrl: url } as any
    setSettings(next)
    await window.api.app.saveSettings(next)
    setSaved(true)
    setTimeout(() => setSaved(false), 1800)
    // 配置变更后顺手检查一次，让设置者立刻看到接口是否可用
    setChecking(true)
    try { setUpdate(await window.api.app.checkUpdate(url || undefined)) } catch { setUpdate(null) }
    setChecking(false)
  }

  const toggleAuto = async () => {
    const s = useStore.getState().settings
    const next = { ...s, autoCheckUpdate: !s.autoCheckUpdate } as any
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
      <div className="hint-line" style={{ margin: '0 0 8px' }}>{t('填写你自己的更新接口，返回 JSON（version 必填，notes / url / publishedAt 可选）。留空则禁用更新检查。')}</div>
      <div className="about-update-row">
        <input className="input" value={urlDraft} onChange={e => { setUrlDraft(e.target.value); setSaved(false) }}
          placeholder="https://example.com/version.json" spellCheck={false} />
        <button type="button" className="btn primary" disabled={checking} onClick={() => void saveUpdateSettings()}>
          {checking ? t('检查中…') : saved ? t('已保存') : t('保存并检查')}
        </button>
      </div>
      <div className="about-update-row" style={{ marginTop: 8 }}>
        <label className="checkbox" style={{ margin: 0 }}>
          <input type="checkbox" checked={!!settings.autoCheckUpdate} onChange={() => void toggleAuto()} />
          {t('启动时自动检查更新')}
        </label>
      </div>
      {update && <div className={`about-update-state ${update.available ? 'has' : ''}`} style={{ marginTop: 10 }}>
        <Icon name={update.available ? 'download' : update.error ? 'warning' : 'check'} size={14} />
        <span>{m(update.error || (update.available
          ? t('发现新版本 v{v}', { v: update.latest })
          : update.configured ? t('已是最新版本 v{v}', { v: update.latest || update.current }) : t('未配置更新接口')))}</span>
        {update.available && update.downloadUrl && <button type="button" className="btn" onClick={() => open(update.downloadUrl!)}>{t('前往下载')}</button>}
      </div>}
    </div>

    <div className="about-footer">{t('GewuDB · 本地优先，数据不出机')}</div>
  </div>
}
