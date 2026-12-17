import React, { useEffect, useMemo, useState } from 'react'
import { Icon } from './Icon'
import { useI18n, pluralize } from '../i18n'
import { useStore, tableKey } from '../store/useStore'
import type { DbObject } from '@shared/types'
import { confirmOk } from './ConfirmDialog'

/**
 * 对象」窗格：在树里点「表 / 视图 / 函数 / …」分类后，
 * 主区域显示该分类的对象列表。
 *
 * 列：名 / 表大小 / 注释 / 修改日期（大小与修改日期来自 listObjects 的元数据，取不到时显示 —）
 * 动作：打开 / 设计 / 新建 / 删除 / 刷新，双击行 = 打开
 */
type Cat = 'table' | 'view' | 'collection' | 'function' | 'procedure' | 'trigger' | 'event'

const CAT_META: Record<string, { label: string; icon: string; color: string; noun: string }> = {
  table: { label: '表', icon: 'table', color: 'var(--cyan)', noun: '表' },
  view: { label: '视图', icon: 'view', color: 'var(--accent)', noun: '视图' },
  collection: { label: '集合', icon: 'mongodb', color: 'var(--green)', noun: '集合' },
  key: { label: '键', icon: 'key', color: 'var(--fg-2)', noun: '键' },
  function: { label: '函数', icon: 'function', color: '#e05252', noun: '函数' },
  procedure: { label: '存储过程', icon: 'function', color: '#c9863c', noun: '存储过程' },
  trigger: { label: '触发器', icon: 'trigger', color: '#c9863c', noun: '触发器' },
  event: { label: '事件', icon: 'clock', color: 'var(--green)', noun: '事件' }
}

export function ObjectListPanel({ connId, database, category }: {
  connId: string
  database: string
  category: string
}) {
  const { t, lang } = useI18n()
  const { toast, objectSel, setObjectSel } = useStore()
  const [objs, setObjs] = useState<DbObject[] | null>(null)
  const [q, setQ] = useState('')
  const [busy, setBusy] = useState(false)
  // 加载慢才亮转圈：150ms 内返回的不闪一下（避免快速库出现「闪屏」）
  const [slow, setSlow] = useState(false)
  useEffect(() => {
    if (!busy) { setSlow(false); return }
    const id = window.setTimeout(() => setSlow(true), 150)
    return () => window.clearTimeout(id)
  }, [busy])
  const meta = CAT_META[category] || CAT_META.table
  const isRoutine = category === 'function' || category === 'procedure' || category === 'trigger' || category === 'event'
  /** Redis 的「键」没有设计器，也不支持在这里新建 */
  const isKey = category === 'key'
  /** 英文名词按数量变形：1 Table / 5 Tables（词条里英文写单数） */
  const nounOf = (n: number) => pluralize(lang, n, t(meta.noun))

  const load = async () => {
    // 启动时铺的那个空「对象」标签还没有连接/库，直接留空，别去打一个空查询
    if (!connId || !database) { setObjs([]); return }
    setBusy(true)
    try {
      const all = await window.api.meta.objects(connId, database)
      // 视图在部分驱动里也可能报成 table，这里按 kind 精确过滤；
      // 「函数」分类，同时列出函数与存储过程
      const kinds = category === 'function' ? ['function', 'procedure'] : [category]
      setObjs(all.filter(o => kinds.includes(o.kind)))
    } catch (e: any) {
      setObjs([])
      toast(t('加载对象失败：{msg}', { msg: String(e?.message || e) }), 'err')
    } finally { setBusy(false) }
  }
  useEffect(() => { setObjs(null); void load() }, [connId, database, category])

  const list = useMemo(() => {
    const kw = q.trim().toLowerCase()
    // 对象搜索同时匹配对象名和注释：只输中文注释里的词也能筛出表
    return (objs || []).filter(o => !kw
      || o.name.toLowerCase().includes(kw)
      || String(o.meta?.comment || '').toLowerCase().includes(kw))
      .sort((a, b) => a.name.localeCompare(b.name))
  }, [objs, q])

  // 选中态放在全局 store：树里单击/双击对象也会写入，切回本列表时顶部「设计」按钮仍可用
  const inScope = !!objectSel && objectSel.connId === connId && objectSel.db === database && objectSel.category === category
  const picked = inScope ? list.find(o => o.name === objectSel!.name) || null : null
  const sel = picked?.name || null

  /** 表大小：MySQL/MariaDB 由 information_schema 汇总 data_length + index_length（见 listObjects） */
  const fmtSize = (o: DbObject) => {
    const n = Number(o.meta?.bytes)
    if (!Number.isFinite(n) || n <= 0) return '—'
    const units = ['B', 'KB', 'MB', 'GB', 'TB']
    let v = n
    let i = 0
    while (v >= 1024 && i < units.length - 1) { v /= 1024; i++ }
    return `${i === 0 ? v : v.toFixed(v >= 100 ? 0 : 1)} ${units[i]}`
  }

  /** 修改日期：MySQL 取 UPDATE_TIME / LAST_ALTERED，SQL Server 取 sys.objects.modify_date；取不到显示 — */
  const fmtMtime = (o: DbObject) => {
    const raw = o.meta?.mtime
    if (!raw) return '—'
    // 驱动可能回传 Date 或 'YYYY-MM-DD HH:mm:ss' 字符串，统一成年-月-日 时:分:秒
    const d = raw instanceof Date ? raw : new Date(String(raw).replace(' ', 'T'))
    if (Number.isNaN(d.getTime())) return String(raw)
    const p = (n: number) => String(n).padStart(2, '0')
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
  }

  const openObject = async (o: DbObject) => {
    const id = `${connId}::${database}::${o.name}`
    if (!useStore.getState().tableMeta[id]) {
      try { useStore.getState().setTableMeta(id, await window.api.meta.tableMeta(connId, database, o.name)) }
      catch { /* 函数/过程没有列元数据，忽略 */ }
    }
    if (o.kind === 'function' || o.kind === 'procedure' || o.kind === 'trigger' || o.kind === 'event') {
      // 例程类对象：打开定义脚本
      try {
        const r = await window.api.object.definition(connId, database, o.kind, o.name)
        useStore.getState().addTab({
          id: `q-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
          kind: 'query', title: o.name, connId, database, sql: r?.ddl || ''
        })
      } catch (e: any) { toast(String(e?.message || e), 'err') }
      return
    }
    const title = `${o.name} @${database} (${useStore.getState().connections.find(c => c.id === connId)?.name || connId}) - ${t(o.kind === 'view' ? '视图' : o.kind === 'collection' ? '集合' : '表')}`
    if (useStore.getState().tabs.some(x => x.id === id)) useStore.getState().updateTab(id, { title })
    useStore.getState().addTab({ id, kind: 'table', title, connId, database, table: o.name })
    // 每次打开表都重置筛选状态（标签已存在时同样重置）
    window.dispatchEvent(new CustomEvent('gewudb:table-opened', {
      detail: { connId, database, table: o.name }
    }))
    useStore.getState().setInfo(true, { connId, database, table: o.name })
  }

  const design = () => {
    if (!picked) return
    const name = picked.name
    window.dispatchEvent(new CustomEvent('gewudb:open-designer', { detail: { connId, db: database, table: name } }))
  }

  const drop = async () => {
    if (!picked) return
    if (!(await confirmOk({ tone: 'warning', message: (t('确定删除 {name} 吗？此操作不可撤销。', { name: picked.name })) }))) return
    const r = await window.api.object.dropObject(connId, database, picked.kind, picked.name)
    if (r.ok) { toast(t('已删除'), 'ok'); setObjectSel(null); await load() }
    else toast(r.message, 'err')
  }

  //启动时主区就是一个空「对象」窗格（动作按钮全灰），这里保持一致的空白态
  if (!connId || !database) {
    return <div className="objlist">
      <div className="objlist-bar">
        <button className="tb-btn" disabled><Icon name="play" size={13} /> {t('打开')}</button>
        <button className="tb-btn" disabled><Icon name="edit" size={13} /> {t('设计表')}</button>
        <button className="tb-btn" disabled><Icon name="plus" size={13} /> {t('新建表')}</button>
        <button className="tb-btn" disabled><Icon name="trash" size={13} /> {t('删除')}</button>
        <div style={{ flex: 1 }} />
      </div>
      <div className="objlist-empty objlist-blank">
        <Icon name="folder" size={40} color="var(--fg-3)" />
        <div className="ob-blank-title">{t('表列表')}</div>
        <div className="ob-blank-hint">{t('在左侧展开连接与数据库，点击「表 / 视图 / 函数…」分类，对象会列在这里。')}</div>
      </div>
      <div className="objlist-foot"><span>{t('0 个对象')}</span></div>
    </div>
  }

  return <div className="objlist">
    <div className="objlist-bar">
      <button className="tb-btn" disabled={!picked} onClick={() => picked && void openObject(picked)}><Icon name="play" size={13} /> {t('打开')}</button>
      {!isKey && <button className="tb-btn" onClick={design} disabled={!picked} title={t('打开选中对象的设计器')}><Icon name="edit" size={13} /> {isRoutine ? t('编辑') : t('设计') + nounOf(1)}</button>}
      {!isKey && <button className="tb-btn" onClick={() => window.dispatchEvent(new CustomEvent('gewudb:open-designer', { detail: { connId, db: database, table: '', category } }))}>
        <Icon name="plus" size={13} /> {t('新建{name}', { name: nounOf(1) })}
      </button>}
      <button className="tb-btn" disabled={!picked} onClick={() => void drop()}><Icon name="trash" size={13} /> {t('删除')}</button>
      <div style={{ flex: 1 }} />
      {busy && <span className="spinner" />}
      <div className="objlist-search">
        <Icon name="search" size={12} color="var(--fg-3)" />
        <input value={q} onChange={e => setQ(e.target.value)} placeholder={isKey ? t('搜索键') : t('搜索{name}、注释', { name: nounOf(1) })} />
      </div>
      <button className="btn ghost icon" title={t('刷新')} onClick={() => void load()}><Icon name="refresh" size={13} /></button>
    </div>

    <div className="objlist-head">
      <span className="ol-name">{t('名')}</span>
      <span className="ol-size">{t('表大小')}</span>
      <span className="ol-comment">{t('注释')}</span>
      <span className="ol-mtime">{t('修改日期')}</span>
    </div>
    <div className="objlist-body" aria-busy={busy}>
      {objs === null && (slow
        ? <div className="objlist-empty objlist-loading"><span className="spinner" /><span>{t('加载中…')}</span></div>
        : <div className="objlist-empty" />)}
      {objs !== null && list.length === 0 && <div className="objlist-empty">{q ? t('没有匹配的对象') : t('（没有{name}）', { name: nounOf(0) })}</div>}
      {list.map(o => <div key={`${o.kind}::${o.name}`}
        className={`objlist-row ${sel === o.name ? 'selected' : ''}`}
        onClick={() => setObjectSel({ connId, db: database, category, name: o.name })}
        onDoubleClick={() => void openObject(o)}
        title={`${o.name}${o.meta?.comment ? ' · ' + o.meta.comment : ''}`}>
        <span className="ol-name"><Icon name={meta.icon} size={13} color={meta.color} /> {o.name}</span>
        <span className="ol-size">{isRoutine || isKey ? '—' : fmtSize(o)}</span>
        {/* Redis 键没有注释，类型（string/hash/…）放在注释位，避免丢信息 */}
        <span className="ol-comment">{o.kind === 'key' ? String(o.meta?.type || '') : (o.meta?.comment || '')}</span>
        <span className="ol-mtime">{fmtMtime(o)}</span>
      </div>)}
    </div>

    <div className="objlist-foot">
      <span>{t('{n} 个{name}', { n: list.length, name: nounOf(list.length) })}</span>
      <div style={{ flex: 1 }} />
      <span>{connId ? `${database}` : ''}</span>
    </div>
  </div>
}
