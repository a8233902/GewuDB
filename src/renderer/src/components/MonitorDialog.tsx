import React, { useEffect, useState } from 'react'
import { Icon, dbGlyph } from './Icon'
import { useStore } from '../store/useStore'
import { useShallow } from 'zustand/react/shallow'
import { useI18n } from '../i18n'
import { useEscClose } from '../utils/useEscClose'
import type { DbUser, ServerStatusItem } from '@shared/types'
import { copyToClipboard } from '../utils/clipboard'
import { EmptyState } from './EmptyState'
import { AsyncButton } from './AsyncButton'

/** 服务器监控 + 用户与角色（只读视图，含权限脚本预览） */
export function MonitorDialog({ initialConn, initialTab, onClose }: {
  initialConn?: string
  initialTab?: 'status' | 'users'
  onClose: () => void
}) {
  const { connections, toast } = useStore(useShallow(s => ({ connections: s.connections, toast: s.toast })))
  const { t, m } = useI18n()
  const [tab, setTab] = useState<'status' | 'users'>(initialTab || 'status')
  const [connId, setConnId] = useState(initialConn || connections[0]?.id || '')
  const [status, setStatus] = useState<ServerStatusItem[]>([])
  const [users, setUsers] = useState<DbUser[]>([])
  const [loading, setLoading] = useState(false)
  const [filter, setFilter] = useState('')
  const [grantPreview, setGrantPreview] = useState<{ user: DbUser; sql: string } | null>(null)
  useEscClose(onClose)
  useEscClose(() => setGrantPreview(null), !!grantPreview)

  const conn = connections.find(c => c.id === connId)

  const load = async () => {
    if (!connId) return
    setLoading(true)
    try {
      if (tab === 'status') setStatus(await window.api.server.status(connId))
      else setUsers(await window.api.server.users(connId))
    } catch (e: any) {
      toast(t('读取失败：{msg}', { msg: m(e?.message) }), 'err')
      if (tab === 'status') setStatus([]); else setUsers([])
    } finally { setLoading(false) }
  }
  useEffect(() => { void load() }, [connId, tab])

  const groups = new Map<string, ServerStatusItem[]>()
  for (const it of status) {
    const g = it.group || 'Other'
    if (!groups.has(g)) groups.set(g, [])
    groups.get(g)!.push(it)
  }

  /** 生成该用户的权限查询 / 授权脚本预览（只读，不执行） */
  const previewGrant = async (u: DbUser) => {
    if (!conn) return
    let sql = ''
    if (conn.type === 'mysql' || conn.type === 'mariadb') {
      sql = `-- 查看权限\nSHOW GRANTS FOR '${u.name}'@'${u.host || '%'}';\n\n-- 常用授权模板（请按需修改后执行）\nGRANT SELECT, INSERT, UPDATE, DELETE ON \`your_db\`.* TO '${u.name}'@'${u.host || '%'}';\nFLUSH PRIVILEGES;`
    } else if (conn.type === 'mssql') {
      sql = `-- 查看权限\nSELECT pr.name AS principal, pe.permission_name, pe.state_desc, pe.class_desc\nFROM sys.server_principals pr\nLEFT JOIN sys.server_permissions pe ON pe.grantee_principal_id = pr.principal_id\nWHERE pr.name = '${u.name}';\n\n-- 常用授权模板\nUSE [your_db];\nCREATE USER [${u.name}] FOR LOGIN [${u.name}];\nALTER ROLE [db_datareader] ADD MEMBER [${u.name}];\nALTER ROLE [db_datawriter] ADD MEMBER [${u.name}];`
    } else if (conn.type === 'postgres') {
      sql = `-- 查看属性与成员关系\nSELECT rolname, rolsuper, rolcreatedb, rolcanlogin FROM pg_roles WHERE rolname = '${u.name}';\nSELECT r.rolname FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.roleid WHERE m.member = (SELECT oid FROM pg_roles WHERE rolname = '${u.name}');\n\n-- 常用授权模板\nGRANT CONNECT ON DATABASE your_db TO ${u.name};\nGRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${u.name};`
    } else if (conn.type === 'mongodb') {
      sql = `// 查看权限\ndb.getUser("${u.name}", { showPrivileges: true })\n\n// 常用授权模板\ndb.grantRolesToUser("${u.name}", [ { role: "readWrite", db: "your_db" } ])`
    } else {
      sql = t('-- SQLite 无用户与权限体系')
    }
    setGrantPreview({ user: u, sql })
  }

  const filteredUsers = users.filter(u => !filter || u.name.toLowerCase().includes(filter.toLowerCase()))

  return (
    <div className="overlay" onMouseDown={e => { if (e.target === e.currentTarget) onClose() }}>
      <div className="modal wide">
        <div className="modal-head">
          <Icon name="server" size={17} color="var(--accent-ink)" />
          {tab === 'status' ? t('服务器监控') : t('用户与角色')}
          <div className="spacer" />
          <button className="btn ghost" onClick={() => void load()} disabled={loading}>{loading ? <span className="spinner" /> : <Icon name="refresh" size={13} />} {t('刷新')}</button>
          <button className="btn ghost icon" onClick={onClose} title={t('关闭')} aria-label={t('关闭')}><Icon name="close" /></button>
        </div>
        <div className="modal-body">
          <div className="row" style={{ alignItems: 'flex-end' }}>
            <div className="field" style={{ flex: 1 }}>
              <label>{t('连接')}</label>
              <select className="select" style={{ width: '100%' }} value={connId} onChange={e => setConnId(e.target.value)}>
                {connections.map(c => <option key={c.id} value={c.id}>{dbGlyph[c.type]} {c.name}</option>)}
              </select>
            </div>
            <div className="field">
              <div className="tabs-mini">
                <button className={tab === 'status' ? 'active' : ''} onClick={() => setTab('status')}>{t('运行状态')}</button>
                <button className={tab === 'users' ? 'active' : ''} onClick={() => setTab('users')}>{t('用户与角色')}</button>
              </div>
            </div>
          </div>

          {tab === 'status' && <>
            {status.length === 0 && !loading && <div className="msg warn">{t('未获取到监控数据（可能权限不足）')}</div>}
            {[...groups.entries()].map(([g, items]) => <div key={g}>
              <div className="form-section-title">{g}</div>
              <div className="monitor-grid">
                {items.map((it, i) => <div className="monitor-cell" key={i} title={`${it.key} = ${it.value}`}>
                  <span className="k">{it.key}</span>
                  <span className="v">{it.value}</span>
                </div>)}
              </div>
            </div>)}
          </>}

          {tab === 'users' && <>
            <div className="row" style={{ alignItems: 'flex-end' }}>
              <div className="field" style={{ flex: 1 }}>
                <input className="input" placeholder={t('搜索用户 / 角色')} value={filter} onChange={e => setFilter(e.target.value)} />
              </div>
            </div>
            <div className="sync-list" style={{ maxHeight: '46vh' }}>
              {filteredUsers.length === 0 && !loading && (
                <EmptyState compact icon="usergroup" title={t('暂无用户数据')}
                  hint={filter ? t('没有匹配的用户，换个关键词或清除搜索') : t('可能权限不足，当前账号看不到用户列表')}
                  actionLabel={filter ? t('清除筛选') : t('刷新')}
                  onAction={filter ? () => setFilter('') : () => void load()} />
              )}
              {filteredUsers.map((u, i) => <div className="sync-row-head" key={`${u.name}-${i}`}>
                <Icon name={u.isRole ? 'shield' : 'server'} size={13} color={u.superuser ? 'var(--amber)' : 'var(--fg-3)'} />
                <span className="name">{u.name}{u.host ? `@${u.host}` : ''}</span>
                {u.superuser && <span className="sync-pill extra">{t('超级用户')}</span>}
                {u.isRole && <span className="sync-pill">{t('角色')}</span>}
                {u.canLogin === false && <span className="sync-pill">{t('禁止登录')}</span>}
                <span className="meta">{u.note || ''}</span>
                <button className="btn ghost" style={{ fontSize: 11, padding: '2px 8px' }} onClick={() => void previewGrant(u)}><Icon name="code" size={12} /> {t('权限脚本')}</button>
              </div>)}
            </div>
            <div className="hint-line">{t('权限管理以脚本形式提供：可预览查看权限与常用授权模板，复制到 SQL 编辑器执行。')}</div>
          </>}
        </div>
        <div className="modal-foot">
          <span className="spacer" />
          <button className="btn primary" onClick={onClose}>{t('关闭')}</button>
        </div>
      </div>

      {grantPreview && <div className="overlay" onMouseDown={e => { if (e.target === e.currentTarget) setGrantPreview(null) }}>
        <div className="modal">
          <div className="modal-head"><Icon name="shield" size={16} color="var(--accent-ink)" /> {t('权限：{name}', { name: grantPreview.user.name })}<div className="spacer" /><button className="btn ghost icon" onClick={() => setGrantPreview(null)}><Icon name="close" /></button></div>
          <div className="modal-body">
            <pre className="code-preview" style={{ maxHeight: '46vh' }}>{grantPreview.sql}</pre>
            <div className="hint-line">{t('以上脚本不会自动执行，请确认后手动执行。')}</div>
          </div>
          <div className="modal-foot">
            <button className="btn" onClick={() => void copyToClipboard(grantPreview.sql, t('已复制'))}><Icon name="copy" size={13} /> {t('复制')}</button>
            <button className="btn primary" onClick={() => setGrantPreview(null)}>{t('关闭')}</button>
          </div>
        </div>
      </div>}
    </div>
  )
}
