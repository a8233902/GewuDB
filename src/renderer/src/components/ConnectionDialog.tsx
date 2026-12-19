import React, { useState } from 'react'
import { Icon, dbLabel, DbBrandIcon } from './Icon'
import type { ConnectionConfig, DbType } from '@shared/types'
import { useStore } from '../store/useStore'
import { useI18n } from '../i18n'
import { useEscClose } from '../utils/useEscClose'

const defaultPort: Record<DbType, number> = { mysql: 3306, mariadb: 3306, mssql: 1433, mongodb: 27017, postgres: 5432, sqlite: 0, redis: 6379 }
const defaultUser: Partial<Record<DbType, string>> = { mysql: 'root', mariadb: 'root', mssql: 'sa', postgres: 'postgres', redis: '' }
const defaultDb: Partial<Record<DbType, string>> = { mongodb: 'admin', redis: '0' }

const empty = (type: DbType = 'mysql'): ConnectionConfig => ({
  id: '', name: '', type, host: '127.0.0.1', port: defaultPort[type] || 3306, user: defaultUser[type] ?? 'root', password: '',
  database: defaultDb[type] ?? '', color: '#1f82c5', group: '', ssh: { enabled: false, host: '', port: 22, user: '', password: '', privateKeyPath: '' },
  ssl: { enabled: false, rejectUnauthorized: true }, createdAt: Date.now()
})

/**
 * 新建连接可选类型：与产品实际支持的驱动一一对应（MySQL / SQL Server / MongoDB / Redis）。
 * sql = 关系型数据库，document = 文档/缓存/检索。
 */
const TYPES: Array<{ type: DbType; label: string; category: 'sql' | 'document' }> = [
  { type: 'mysql', label: 'MySQL', category: 'sql' },
  { type: 'mssql', label: 'SQL Server', category: 'sql' },
  { type: 'mongodb', label: 'MongoDB', category: 'document' },
  { type: 'redis', label: 'Redis', category: 'document' }
]
const CATEGORIES: Array<{ key: 'sql' | 'document'; title: string }> = [
  { key: 'sql', title: '关系型数据库' },
  { key: 'document', title: '文档/缓存/检索' }
]

const COLORS = ['#1f82c5', '#1faadb', '#4caf78', '#d4a24c', '#dc6b6b', '#7d97d4', '#c98bd0', '#9aa1ab']

/** 选中类型时只重置与类型强相关的字段，保留用户已填的名称/分组/颜色 */
function pickType(c: ConnectionConfig, type: DbType): Partial<ConnectionConfig> {
  return {
    type,
    port: defaultPort[type],
    user: defaultUser[type] ?? '',
    database: defaultDb[type] ?? '',
    host: c.host === 'local' ? '127.0.0.1' : c.host
  }
}

export function ConnectionDialog({ edit, onClose, onSaved }: { edit?: ConnectionConfig; onClose: () => void; onSaved: () => void }) {
  const [cfg, setCfg] = useState<ConnectionConfig>(edit ? { ...edit, ssh: edit.ssh ? { ...edit.ssh } : undefined, ssl: edit.ssl ? { ...edit.ssl } : undefined } : empty())
  // 先选类型（左侧分类 + 右侧卡片），再填参数；编辑已有连接直接进入参数页
  const [step, setStep] = useState<'select' | 'form'>(edit ? 'form' : 'select')
  const [cat, setCat] = useState<'sql' | 'document'>(
    edit ? (TYPES.find(x => x.type === edit.type)?.category || 'sql') : 'sql'
  )
  const [tab, setTab] = useState<'general' | 'ssh' | 'ssl' | 'http'>('general')
  const [testing, setTesting] = useState(false)
  const [testMsg, setTestMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const [saving, setSaving] = useState(false)
  // 已存密码解不开时（凭据密钥更换/丢失）提示重新输入，用户改动密码后提示消失
  const [secretLost, setSecretLost] = useState(!!edit?.credentialLost)
  const toast = useStore(s => s.toast)
  const { t, m } = useI18n()
  useEscClose(onClose)

  const patch = (p: Partial<ConnectionConfig>) => setCfg(c => ({ ...c, ...p }))
  const isMongo = cfg.type === 'mongodb'
  const isRedis = cfg.type === 'redis'
  const isSqlite = cfg.type === 'sqlite'

  const doTest = async () => {
    setTesting(true); setTestMsg(null)
    // 渲染进程兜底：主进程已有 3 秒硬超时，这里再保险一层，确保按钮不会一直转圈
    const guard = new Promise<{ ok: boolean; message: string; version?: string }>(resolve => {
      setTimeout(() => resolve({ ok: false, message: t('连接超时（3 秒）：服务器无响应或地址/端口不可达') }), 3000)
    })
    try {
      const r = await Promise.race([window.api.connections.test(cfg), guard])
      setTestMsg({ ok: r.ok, text: m(r.message) + (r.version ? ` (${r.version})` : '') })
    } catch (e: any) { setTestMsg({ ok: false, text: m(e?.message || String(e)) }) }
    finally { setTesting(false) }
  }

  const doSave = async () => {
    if (!cfg.name.trim()) { toast(t('请填写连接名称'), 'err'); return }
    setSaving(true)
    try {
      const saved = { ...cfg, id: cfg.id || `conn-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, createdAt: cfg.createdAt || Date.now() }
      await window.api.connections.save(saved)
      onSaved(); onClose()
      toast(edit ? t('连接已更新') : t('连接已保存'), 'ok')
    } catch (e: any) { toast(m(e?.message) || t('保存失败'), 'err') }
    finally { setSaving(false) }
  }

  return (
    <div className="overlay" onMouseDown={e => { if (e.target === e.currentTarget) onClose() }}>
      <div className={`modal ${step === 'select' ? 'wide' : ''} conn-modal`}>
        <div className="modal-head">
          {step === 'form' && !edit
            ? <button className="btn ghost icon" title={t('上一步')} aria-label={t('上一步')} onClick={() => setStep('select')}><Icon name="chevronLeft" /></button>
            : <Icon name="database" size={17} color="var(--accent)" />}
          {edit ? t('编辑连接') : step === 'select' ? t('新建连接') : `${t('新建连接')} · ${dbLabel[cfg.type] || cfg.type}`}
          <div className="spacer" />
          <button className="btn ghost icon" onClick={onClose} title={t('关闭')} aria-label={t('关闭')}><Icon name="close" /></button>
        </div>

        {step === 'select' ? <>
          <div className="modal-body conn-picker">
            <div className="conn-picker-sub">{t('选择数据库类型')}</div>
            <div className="conn-picker-body">
              <nav className="conn-cats" aria-label={t('数据库类型')}>
                {CATEGORIES.map(c => (
                  <button key={c.key} type="button"
                    className={`conn-cat ${cat === c.key ? 'active' : ''}`}
                    aria-current={cat === c.key ? 'page' : undefined}
                    onClick={() => {
                      setCat(c.key)
                      // 切分类时若当前类型不属于该分类，自动选中该分类的第一项
                      const first = TYPES.find(x => x.category === c.key)
                      if (first && TYPES.find(x => x.type === cfg.type)?.category !== c.key) {
                        setCfg(prev => ({ ...prev, ...pickType(prev, first.type) }))
                      }
                    }}>{t(c.title)}</button>
                ))}
              </nav>
              <div className="conn-cards">
                {TYPES.filter(x => x.category === cat).map(x => (
                  <button key={x.type} type="button"
                    className={`conn-card ${cfg.type === x.type ? 'active' : ''}`}
                    aria-pressed={cfg.type === x.type}
                    onClick={() => setCfg(c => ({ ...c, ...pickType(c, x.type) }))}
                    onDoubleClick={() => { setCfg(c => ({ ...c, ...pickType(c, x.type) })); setStep('form') }}>
                    <span className="conn-card-icon"><DbBrandIcon type={x.type} size={30} /></span>
                    <span className="conn-card-label">{x.label}</span>
                  </button>
                ))}
              </div>
            </div>
          </div>
          <div className="modal-foot">
            <span className="conn-picked">
              <DbBrandIcon type={cfg.type} size={15} />
              {t('已选：{name}', { name: t(dbLabel[cfg.type] || cfg.type) })}
            </span>
            <span className="spacer" />
            <button className="btn" onClick={onClose}>{t('取消')}</button>
            <button className="btn primary" onClick={() => setStep('form')}>{t('下一步')} <Icon name="chevron" size={13} /></button>
          </div>
        </> : <>
          <div className="modal-body">
            <div className="conn-type-row">
              <DbBrandIcon type={cfg.type} size={16} />
              <span className="ctr-name">{dbLabel[cfg.type] || cfg.type}</span>
              {!edit && <button className="btn ghost" onClick={() => setStep('select')}>{t('更改类型')}</button>}
            </div>

            <div className="tabs-mini">
              <button className={tab === 'general' ? 'active' : ''} onClick={() => setTab('general')}>{t('常规')}</button>
              <button className={tab === 'ssh' ? 'active' : ''} onClick={() => setTab('ssh')}>{t('SSH 隧道')}</button>
              <button className={tab === 'ssl' ? 'active' : ''} onClick={() => setTab('ssl')}>SSL/TLS</button>
              <button className={tab === 'http' ? 'active' : ''} onClick={() => setTab('http')}>{t('HTTP 隧道')}</button>
            </div>

            {tab === 'general' && <>
              <div className="row">
                <div className="field"><label>{t('连接名称 *')}</label><input className="input" value={cfg.name} placeholder={t('例如：开发环境-MySQL')} onChange={e => patch({ name: e.target.value })} /></div>
                <div className="field"><label>{t('分组')}</label><input className="input" value={cfg.group} placeholder={t('例如：生产环境')} onChange={e => patch({ group: e.target.value })} /></div>
              </div>

              {isSqlite ? <>
                <div className="field"><label>{t('SQLite 数据库文件 *')}</label>
                  <div style={{ display: 'flex', gap: 8 }}>
                    <input className="input" style={{ flex: 1 }} value={cfg.database} placeholder={t('例如：D:\\data\\demo.db（不存在会自动创建）')} onChange={e => patch({ database: e.target.value })} />
                    <button className="btn" onClick={async () => {
                      const p = await window.api.file.savePath('demo.db', [{ name: 'SQLite', extensions: ['db', 'sqlite', 'sqlite3'] }])
                      if (p) patch({ database: p })
                    }}>{t('新建…')}</button>
                    <button className="btn" onClick={async () => {
                      const p = await window.api.file.openPath([{ name: 'SQLite', extensions: ['db', 'sqlite', 'sqlite3'] }])
                      if (p) patch({ database: p })
                    }}>{t('打开…')}</button>
                  </div>
                  <span className="hint">{t('SQLite 为单文件数据库，无需主机与端口；文件不存在时自动新建。')}</span>
                </div>
              </> : <>
                <div className="row">
                  <div className="field" style={{ flex: 2 }}><label>{t('主机 / 地址')}</label><input className="input" value={cfg.host} placeholder={isMongo ? t('支持 mongodb:// 连接串') : '127.0.0.1'} onChange={e => patch({ host: e.target.value })} /></div>
                  <div className="field" style={{ flex: .6 }}><label>{t('端口')}</label><input className="input" type="number" value={cfg.port} onChange={e => patch({ port: Number(e.target.value) })} /></div>
                </div>
                <div className="row">
                  <div className="field"><label>{isMongo || isRedis ? t('用户名（可选）') : t('用户名')}</label><input className="input" value={cfg.user} onChange={e => patch({ user: e.target.value })} /></div>
                  <div className="field"><label>{t('密码')}</label><input className="input" type="password" value={cfg.password} onChange={e => { patch({ password: e.target.value }); setSecretLost(false) }} />
                    {secretLost && <span className="hint" style={{ color: 'var(--danger)' }}>{t('已保存的密码无法解密（本机凭据密钥已更换或丢失），请重新输入密码后保存。')}</span>}
                  </div>
                </div>
                <div className="field">
                  <label>{isMongo ? t('认证数据库（authSource）') : isRedis ? t('数据库编号') : cfg.type === 'mssql' ? t('初始数据库') : t('数据库（可留空）')}</label>
                  {isRedis
                    ? <input className="input" type="number" min={0} value={cfg.database} placeholder="0" onChange={e => patch({ database: e.target.value })} />
                    : <input className="input" value={cfg.database} placeholder={isMongo ? 'admin' : cfg.type === 'mssql' ? 'master' : t('留空则显示所有数据库')} onChange={e => patch({ database: e.target.value })} />}
                  {isMongo && <span className="hint">{t('兼容 MongoDB 3.6+（含 4.0）；单主机默认直连。副本集请填 mongodb:// 连接串并带 replicaSet 参数。')}</span>}
                  {isRedis && <span className="hint">{t('Redis 的「数据库」是编号（默认 0-15），留空为 0。')}</span>}
                  {isRedis && <span className="hint">{t('Redis 键请在查询窗口用命令读写，例如 GET foo、HGETALL sess:1、SCAN 0 MATCH a* COUNT 100。')}</span>}
                </div>
              </>}

              <div className="field">
                <label>{t('连接颜色')}</label>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  {COLORS.map(c => <div key={c} onClick={() => patch({ color: c })} style={{ width: 24, height: 24, borderRadius: '50%', background: c, cursor: 'pointer', border: cfg.color === c ? '3px solid var(--fg)' : '2px solid transparent' }} />)}
                </div>
              </div>
            </>}

            {tab === 'ssh' && <>
              <label className="checkbox" style={{ marginBottom: 14 }}><input type="checkbox" checked={!!cfg.ssh?.enabled} onChange={e => patch({ ssh: { ...(cfg.ssh || { host: '', port: 22, user: '', password: '' }), enabled: e.target.checked } })} /> {t('通过 SSH 隧道连接')}</label>
              <div className="row">
                <div className="field" style={{ flex: 2 }}><label>{t('SSH 主机')}</label><input className="input" disabled={!cfg.ssh?.enabled} value={cfg.ssh?.host || ''} onChange={e => patch({ ssh: { ...cfg.ssh!, host: e.target.value } })} /></div>
                <div className="field" style={{ flex: .6 }}><label>{t('端口')}</label><input className="input" type="number" disabled={!cfg.ssh?.enabled} value={cfg.ssh?.port || 22} onChange={e => patch({ ssh: { ...cfg.ssh!, port: Number(e.target.value) } })} /></div>
              </div>
              <div className="row">
                <div className="field"><label>{t('SSH 用户')}</label><input className="input" disabled={!cfg.ssh?.enabled} value={cfg.ssh?.user || ''} onChange={e => patch({ ssh: { ...cfg.ssh!, user: e.target.value } })} /></div>
                <div className="field"><label>{t('密码')}</label><input className="input" type="password" disabled={!cfg.ssh?.enabled} value={cfg.ssh?.password || ''} onChange={e => patch({ ssh: { ...cfg.ssh!, password: e.target.value } })} /></div>
              </div>
              <div className="msg warn">{t('启用后连接将经 SSH 主机转发到数据库（本机随机端口本地转发）；与 HTTP 隧道同时开启时优先走 SSH。')}</div>
            </>}

            {tab === 'ssl' && <>
              <label className="checkbox" style={{ marginBottom: 12 }}><input type="checkbox" checked={!!cfg.ssl?.enabled} onChange={e => patch({ ssl: { ...(cfg.ssl || { rejectUnauthorized: true }), enabled: e.target.checked } })} /> {t('启用 SSL/TLS 加密连接')}</label>
              {(['caPath', 'certPath', 'keyPath'] as const).map(key => (
                <div className="field" key={key}>
                  <label>{key === 'caPath' ? t('CA 证书（ca.pem）') : key === 'certPath' ? t('客户端证书（client-cert.pem）') : t('客户端私钥（client-key.pem）')}</label>
                  <div style={{ display: 'flex', gap: 8 }}>
                    <input className="input" style={{ flex: 1 }} disabled={!cfg.ssl?.enabled} value={(cfg.ssl as any)?.[key] || ''}
                      placeholder={t('留空表示不使用')} onChange={e => patch({ ssl: { ...cfg.ssl!, [key]: e.target.value } as any })} />
                    <button className="btn" disabled={!cfg.ssl?.enabled} onClick={async () => {
                      const p = await window.api.file.openPath([{ name: t('证书文件'), extensions: ['pem', 'crt', 'cer', 'key', 'p12', 'pfx'] }])
                      if (p) patch({ ssl: { ...cfg.ssl!, [key]: p } as any })
                    }}>{t('选择…')}</button>
                  </div>
                </div>
              ))}
              <label className="checkbox" style={{ marginBottom: 12 }}><input type="checkbox" checked={!!cfg.ssl?.rejectUnauthorized} onChange={e => patch({ ssl: { ...cfg.ssl!, rejectUnauthorized: e.target.checked } })} /> {t('验证服务器证书（取消则允许无效主机名/自签名）')}</label>
              <div className="msg warn">{isMongo ? t('MongoDB 走 tls=true，CA 通过 tlsCAFile 下发；自签名证书请关闭校验。') : isRedis ? t('Redis 走 TLS 端口（通常 6380）；自签名证书请关闭校验。') : t('证书文件为可选项；连接自签名服务器时请关闭「验证服务器证书」。')}</div>
            </>}

            {tab === 'http' && <>
              <label className="checkbox" style={{ marginBottom: 14 }}><input type="checkbox" checked={!!cfg.http?.enabled} onChange={e => patch({ http: { ...(cfg.http || { url: '' }), enabled: e.target.checked } })} /> {t('通过 HTTP 隧道连接（代理只放行 80/443 时使用）')}</label>
              <div className="field"><label>{t('代理地址 *')}</label>
                <input className="input" disabled={!cfg.http?.enabled} value={cfg.http?.url || ''} placeholder="http://proxy.company.com:8080" onChange={e => patch({ http: { ...cfg.http!, url: e.target.value } })} />
                <span className="hint">{t('支持 http:// 与 https:// 代理；连接时对本机开随机端口，经代理 CONNECT 到数据库。')}</span>
              </div>
              <div className="row">
                <div className="field"><label>{t('代理用户名')}</label><input className="input" disabled={!cfg.http?.enabled} value={cfg.http?.user || ''} onChange={e => patch({ http: { ...cfg.http!, user: e.target.value } })} /></div>
                <div className="field"><label>{t('代理密码')}</label><input className="input" type="password" disabled={!cfg.http?.enabled} value={cfg.http?.password || ''} onChange={e => patch({ http: { ...cfg.http!, password: e.target.value } })} /></div>
              </div>
              <div className="msg warn">{t('HTTP 隧道与 SSH 隧道互斥设置：同时开启时优先走 SSH。')}</div>
            </>}

            {testMsg && <div className={`msg ${testMsg.ok ? 'ok' : 'err'}`}>{testMsg.ok ? '✓ ' : '✗ '}{testMsg.text}</div>}
          </div>
          <div className="modal-foot">
            <span className="spacer" />
            <button className="btn" onClick={doTest} disabled={testing}>{testing ? <><span className="spinner" /> {t('测试中')}</> : <><Icon name="check" /> {t('测试连接')}</>}</button>
            <button className="btn" onClick={onClose}>{t('取消')}</button>
            <button className="btn primary" onClick={doSave} disabled={saving}><Icon name="save" /> {t('保存')}</button>
          </div>
        </>}
      </div>
    </div>
  )
}
