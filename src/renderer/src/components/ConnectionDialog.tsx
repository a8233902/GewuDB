import { useState } from 'react'
import { Icon, dbLabel, DbBrandIcon } from './Icon'
import type { ConnectionConfig, DbType } from '@shared/types'
import { useStore } from '../store/useStore'
import { useI18n } from '../i18n'
import { useEscClose } from '../utils/useEscClose'
import { AsyncButton } from './AsyncButton'
import { TEST_CONNECTION_TIMEOUT_MS } from '@shared/friendlyError'
import { validateConnection, connFieldTab, type ConnField } from '@shared/uxLayout'
import { defaultSslForNewConnection } from '@shared/security'

const defaultPort: Record<DbType, number> = { mysql: 3306, mariadb: 3306, mssql: 1433, mongodb: 27017, postgres: 5432, sqlite: 0, redis: 6379 }
const defaultUser: Partial<Record<DbType, string>> = { mysql: 'root', mariadb: 'root', mssql: 'sa', postgres: 'postgres', redis: '' }
const defaultDb: Partial<Record<DbType, string>> = { mongodb: 'admin', redis: '0' }

const empty = (type: DbType = 'mysql'): ConnectionConfig => ({
  id: '', name: '', type, host: '127.0.0.1', port: defaultPort[type] || 3306, user: defaultUser[type] ?? 'root', password: '',
  database: defaultDb[type] ?? '', color: '#1f82c5', group: '', ssh: { enabled: false, host: '', port: 22, user: '', password: '', privateKeyPath: '' },
  ssl: defaultSslForNewConnection(type), createdAt: Date.now()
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
    host: c.host === 'local' ? '127.0.0.1' : c.host,
    // H7：新建 MSSQL 默认加密+验证书；存量连接编辑不走选类型，不会被改写
    ssl: defaultSslForNewConnection(type)
  }
}

export function ConnectionDialog({ edit, onClose, onSaved }: { edit?: ConnectionConfig; onClose: () => void; /** UX-34：回传已保存连接与是否新建，侧栏据此自动连接并定位 */ onSaved: (saved: ConnectionConfig, isNew: boolean) => void }) {
  const [cfg, setCfg] = useState<ConnectionConfig>(edit ? { ...edit, ssh: edit.ssh ? { ...edit.ssh } : undefined, ssl: edit.ssl ? { ...edit.ssl } : undefined } : empty())
  // 先选类型（左侧分类 + 右侧卡片），再填参数；编辑已有连接直接进入参数页
  const [step, setStep] = useState<'select' | 'form'>(edit ? 'form' : 'select')
  const [cat, setCat] = useState<'sql' | 'document'>(
    edit ? (TYPES.find(x => x.type === edit.type)?.category || 'sql') : 'sql'
  )
  const [tab, setTab] = useState<'general' | 'ssh' | 'ssl' | 'http'>('general')
  const [testing, setTesting] = useState(false)
  const [testMsg, setTestMsg] = useState<{ ok: boolean; text: string; detail?: string } | null>(null)
  const [testId, setTestId] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  // 已存密码解不开时（凭据密钥更换/丢失）提示重新输入，用户改动密码后提示消失
  const [secretLost, setSecretLost] = useState(!!edit?.credentialLost)
  const toast = useStore(s => s.toast)
  const { t, m, friendly } = useI18n()
  useEscClose(onClose)

  // UX-35：字段级校验错误（标红 + 定位聚焦），改动对应字段即清除
  const [errors, setErrors] = useState<Partial<Record<ConnField, string>>>({})
  const patch = (p: Partial<ConnectionConfig>) => {
    setCfg(c => ({ ...c, ...p }))
    setErrors(prev => {
      if (!Object.keys(prev).length) return prev
      const next = { ...prev }
      for (const k of Object.keys(p)) {
        if (k === 'ssh') { delete next.sshHost; delete next.sshUser }
        else if (k === 'http') delete next.httpUrl
        else delete next[k as ConnField]
      }
      return next
    })
  }
  const fieldCls = (f: ConnField) => `input${errors[f] ? ' invalid' : ''}`
  const fieldErr = (f: ConnField) => errors[f] ? <span className="field-err" role="alert">{t(errors[f]!)}</span> : null
  /** 校验并定位到第一个出错字段（切页签 + 聚焦 + 标红）；测试连接不要求先填名称 */
  const validateAndLocate = (forTest = false): boolean => {
    const errs = validateConnection(cfg)
    if (forTest) delete errs.name
    setErrors(errs)
    const first = (Object.keys(errs) as ConnField[])[0]
    if (!first) return true
    setTab(connFieldTab(first))
    toast(t(errs[first]!), 'err')
    window.setTimeout(() => {
      const el = document.querySelector<HTMLInputElement>(`[data-conn-field="${first}"]`)
      el?.focus(); el?.select?.()
    }, 0)
    return false
  }
  const isMongo = cfg.type === 'mongodb'
  const isRedis = cfg.type === 'redis'
  const isSqlite = cfg.type === 'sqlite'

  const doTest = async () => {
    if (testing) return
    if (!validateAndLocate(true)) return
    const id = `test-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
    setTestId(id); setTesting(true); setTestMsg(null)
    // UX-37：主进程 10 秒超时 + 可取消；渲染层只做同期限兜底防转圈，
    // 失败一句结论区分超时/拒绝/认证，驱动原文放 detail 小字保留。
    const guard = new Promise<{ ok: boolean; message: string; version?: string; detail?: string }>(resolve => {
      setTimeout(() => resolve({ ok: false, message: t('连接超时（10 秒）：服务器无响应，请检查地址/端口、防火墙与白名单') }), TEST_CONNECTION_TIMEOUT_MS + 500)
    })
    try {
      const r = await Promise.race([window.api.connections.test(cfg, id), guard])
      setTestMsg({ ok: r.ok, text: m(r.message) + (r.version ? ` (${r.version})` : ''), detail: r.detail && r.detail !== m(r.message) ? r.detail : undefined })
    } catch (e: any) {
      const f = friendly(e?.message || String(e))
      setTestMsg({ ok: false, text: f.summary, detail: f.known ? f.detail : undefined })
    } finally { setTesting(false); setTestId(null) }
  }

  const cancelTest = async () => {
    if (!testId) return
    await window.api.connections.testCancel(testId).catch(() => false)
  }

  const doSave = async () => {
    if (!validateAndLocate()) return
    setSaving(true)
    try {
      const isNew = !cfg.id
      const saved = { ...cfg, id: cfg.id || `conn-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, createdAt: cfg.createdAt || Date.now() }
      await window.api.connections.save(saved)
      onSaved(saved, isNew); onClose()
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
            : <Icon name="database" size={17} color="var(--accent-ink)" />}
          {edit ? t('编辑连接') : step === 'select' ? t('新建连接') : `${t('新建连接')} · ${dbLabel[cfg.type] || cfg.type}`}
          <div className="spacer" />
          <button className="btn ghost icon" onClick={onClose} title={t('关闭')} aria-label={t('关闭')}><Icon name="close" /></button>
        </div>

        {step === 'select' ? <>
          <div className="modal-body conn-picker">
            <div className="conn-picker-sub">{t('选择数据库类型')} <span style={{ color: 'var(--fg-3)', fontWeight: 400 }}>{t('（单击卡片直接进入下一步表单）')}</span></div>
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
                    onClick={() => { setCfg(c => ({ ...c, ...pickType(c, x.type) })); setStep('form') }}>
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
                <div className="field"><label>{t('连接名称 *')}</label><input className={fieldCls('name')} data-conn-field="name" aria-invalid={!!errors.name} value={cfg.name} placeholder={t('例如：开发环境-MySQL')} onChange={e => patch({ name: e.target.value })} />{fieldErr('name')}</div>
                <div className="field"><label>{t('分组')}</label><input className="input" value={cfg.group} placeholder={t('例如：生产环境')} onChange={e => patch({ group: e.target.value })} /></div>
              </div>

              {isSqlite ? <>
                <div className="field"><label>{t('SQLite 数据库文件 *')}</label>
                  <div style={{ display: 'flex', gap: 8 }}>
                    <input className={fieldCls('database')} data-conn-field="database" aria-invalid={!!errors.database} style={{ flex: 1 }} value={cfg.database} placeholder={t('例如：D:\\data\\demo.db（不存在会自动创建）')} onChange={e => patch({ database: e.target.value })} />
                    <button className="btn" onClick={async () => {
                      const p = await window.api.file.savePath('demo.db', [{ name: 'SQLite', extensions: ['db', 'sqlite', 'sqlite3'] }])
                      if (p) patch({ database: p })
                    }}>{t('新建…')}</button>
                    <button className="btn" onClick={async () => {
                      const p = await window.api.file.openPath([{ name: 'SQLite', extensions: ['db', 'sqlite', 'sqlite3'] }])
                      if (p) patch({ database: p })
                    }}>{t('打开…')}</button>
                  </div>
                  {fieldErr('database')}
                  <span className="hint">{t('SQLite 为单文件数据库，无需主机与端口；文件不存在时自动新建。')}</span>
                </div>
              </> : <>
                <div className="row">
                  <div className="field" style={{ flex: 2 }}><label>{t('主机 / 地址 *')}</label><input className={fieldCls('host')} data-conn-field="host" aria-invalid={!!errors.host} value={cfg.host} placeholder={isMongo ? t('支持 mongodb:// 连接串') : '127.0.0.1'} onChange={e => patch({ host: e.target.value })} />{fieldErr('host')}</div>
                  <div className="field" style={{ flex: .6 }}><label>{t('端口 *')}</label><input className={fieldCls('port')} data-conn-field="port" aria-invalid={!!errors.port} type="number" value={cfg.port} onChange={e => patch({ port: Number(e.target.value) })} />{fieldErr('port')}</div>
                </div>
                <div className="row">
                  <div className="field"><label>{isMongo || isRedis ? t('用户名（可选）') : t('用户名 *')}</label><input className={fieldCls('user')} data-conn-field="user" aria-invalid={!!errors.user} value={cfg.user} onChange={e => patch({ user: e.target.value })} />{fieldErr('user')}</div>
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
                <div className="field" style={{ flex: 2 }}><label>{cfg.ssh?.enabled ? t('SSH 主机 *') : t('SSH 主机')}</label><input className={fieldCls('sshHost')} data-conn-field="sshHost" aria-invalid={!!errors.sshHost} disabled={!cfg.ssh?.enabled} value={cfg.ssh?.host || ''} onChange={e => patch({ ssh: { ...cfg.ssh!, host: e.target.value } })} />{fieldErr('sshHost')}</div>
                <div className="field" style={{ flex: .6 }}><label>{t('端口')}</label><input className="input" type="number" disabled={!cfg.ssh?.enabled} value={cfg.ssh?.port || 22} onChange={e => patch({ ssh: { ...cfg.ssh!, port: Number(e.target.value) } })} /></div>
              </div>
              <div className="row">
                <div className="field"><label>{cfg.ssh?.enabled ? t('SSH 用户 *') : t('SSH 用户')}</label><input className={fieldCls('sshUser')} data-conn-field="sshUser" aria-invalid={!!errors.sshUser} disabled={!cfg.ssh?.enabled} value={cfg.ssh?.user || ''} onChange={e => patch({ ssh: { ...cfg.ssh!, user: e.target.value } })} />{fieldErr('sshUser')}</div>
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
                <input className={fieldCls('httpUrl')} data-conn-field="httpUrl" aria-invalid={!!errors.httpUrl} disabled={!cfg.http?.enabled} value={cfg.http?.url || ''} placeholder="http://proxy.company.com:8080" onChange={e => patch({ http: { ...cfg.http!, url: e.target.value } })} />{fieldErr('httpUrl')}
                <span className="hint">{t('支持 http:// 与 https:// 代理；连接时对本机开随机端口，经代理 CONNECT 到数据库。')}</span>
              </div>
              <div className="row">
                <div className="field"><label>{t('代理用户名')}</label><input className="input" disabled={!cfg.http?.enabled} value={cfg.http?.user || ''} onChange={e => patch({ http: { ...cfg.http!, user: e.target.value } })} /></div>
                <div className="field"><label>{t('代理密码')}</label><input className="input" type="password" disabled={!cfg.http?.enabled} value={cfg.http?.password || ''} onChange={e => patch({ http: { ...cfg.http!, password: e.target.value } })} /></div>
              </div>
              <div className="msg warn">{t('HTTP 隧道与 SSH 隧道互斥设置：同时开启时优先走 SSH。')}</div>
            </>}

            {testMsg && <div className={`msg ${testMsg.ok ? 'ok' : 'err'}`}>{testMsg.ok ? '✓ ' : '✗ '}{testMsg.text}
              {testMsg.detail && <div className="msg-detail" title={testMsg.detail}>{testMsg.detail}</div>}
            </div>}
          </div>
          <div className="modal-foot">
            <span className="spacer" />
            {testing
              ? <button className="btn" onClick={() => void cancelTest()} title={t('取消测试连接')}><span className="spinner" /> {t('测试中')} · {t('取消')}</button>
              : <AsyncButton icon="check" onClick={doTest} busyLabel={t('测试中')}>{t('测试连接')}</AsyncButton>}
            <button className="btn" onClick={onClose}>{t('取消')}</button>
            <AsyncButton className="btn primary" icon="save" busy={saving} busyLabel={t('保存中…')} onClick={doSave}>{t('保存')}</AsyncButton>
          </div>
        </>}
      </div>
    </div>
  )
}
