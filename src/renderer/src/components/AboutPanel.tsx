import React, { useEffect, useState } from 'react'
import { Icon } from './Icon'
import { useI18n } from '../i18n'
import type { SystemInfo } from '@shared/types'

const REPOS = [
  { key: 'gitee', name: 'Gitee', url: 'https://gitee.com/yanjie001/gewu-db', label: 'gitee.com/yanjie001/gewu-db' },
  { key: 'github', name: 'GitHub', url: 'https://github.com/a8233902/GewuDB', label: 'github.com/a8233902/GewuDB' }
] as const

const WECHAT_GROUP = { name: '微信交流群', url: 'https://docs.qq.com/doc/DT3Vid3NxaWJDcVpL', label: '腾讯文档 · 入群二维码' } as const

/**
 * 设置 → 关于我们：应用版本 / 运行环境 / 数据目录 / 一键复制支持信息 / 支持服务（仓库与交流群）。
 */
export function AboutPanel() {
  const { t } = useI18n()
  const [info, setInfo] = useState<SystemInfo | null>(null)
  const [copied, setCopied] = useState(false)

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
      <div className="form-section-title" style={{ marginTop: 0 }}>{t('支持服务')}</div>
      <div className="about-repos">
        {REPOS.map(r => (
          <button key={r.key} type="button" className="about-repo" title={r.url} onClick={() => open(r.url)}>
            <span className={`about-repo-icon ${r.key}`}><Icon name={r.key} size={18} /></span>
            <span className="about-repo-text">
              <span className="about-repo-name">{r.name}</span>
              <span className="about-repo-url" title={r.url}>{r.label}</span>
            </span>
            <Icon name="external" size={14} />
          </button>
        ))}
        <button type="button" className="about-repo about-repo-wide about-repo-community" title={WECHAT_GROUP.url} onClick={() => open(WECHAT_GROUP.url)}>
          <span className="about-repo-icon wechat"><Icon name="wechat" size={18} /></span>
          <span className="about-repo-text">
            <span className="about-repo-name">{t(WECHAT_GROUP.name)}</span>
            <span className="about-repo-url" title={WECHAT_GROUP.url}>{t(WECHAT_GROUP.label)}</span>
          </span>
          <Icon name="external" size={14} />
        </button>
      </div>
    </div>

    <div className="about-footer">{t('GewuDB · 本地优先，数据不出机')}</div>
  </div>
}
