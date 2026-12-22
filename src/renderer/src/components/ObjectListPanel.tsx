import { useEffect, useMemo, useRef, useState } from 'react'
import { Icon } from './Icon'
import { useI18n, pluralize } from '../i18n'
import { useStore } from '../store/useStore'
import { useShallow } from 'zustand/react/shallow'
import type { DbObject, MaintainOp } from '@shared/types'
import { confirmOk } from './ConfirmDialog'
import { ContextMenu, type ContextMenuItem } from './ContextMenu'
import { InputDialog } from './InputDialog'
import { TextViewDialog } from './TextViewDialog'
import { copyToClipboard } from '../utils/clipboard'
import { EmptyState } from './EmptyState'
import { AsyncButton } from './AsyncButton'
import { treeShownCount, TREE_CAT_STEP, TREE_SEARCH_DEBOUNCE_MS } from '@shared/perf'
import { treeFetchSeq } from '../refreshConsistency'

/**
 * 对象」窗格：在树里点「表 / 视图 / 函数 / …」分类后，
 * 主区域显示该分类的对象列表。
 *
 * 列：关系型为名 / 表大小 / 注释 / 修改日期（大小与修改日期来自 listObjects 的元数据，取不到时显示 —）；
 * Redis 键为名 / 类型 / TTL、Mongo 集合为名 / 类型（U-16：按类型显示已有数据，
 * 无数据列隐藏，不再用表大小/注释/修改日期占位 —）
 * 动作：打开 / 设计 / 新建 / 删除 / 刷新，双击行 = 打开
 */

const CAT_META: Record<string, { label: string; icon: string; color: string; noun: string }> = {
  table: { label: '表', icon: 'table', color: 'var(--cyan)', noun: '表' },
  view: { label: '视图', icon: 'view', color: 'var(--accent-ink)', noun: '视图' },
  collection: { label: '集合', icon: 'collection', color: 'var(--green)', noun: '集合' },
  key: { label: '键', icon: 'key', color: 'var(--fg-2)', noun: '键' },
  function: { label: '函数', icon: 'function', color: 'var(--red)', noun: '函数' },
  procedure: { label: '存储过程', icon: 'function', color: 'var(--amber)', noun: '存储过程' },
  trigger: { label: '触发器', icon: 'trigger', color: 'var(--amber)', noun: '触发器' },
  event: { label: '事件', icon: 'clock', color: 'var(--green)', noun: '事件' }
}

export function ObjectListPanel({ connId, database, category }: {
  connId: string
  database: string
  category: string
}) {
  const { t, lang } = useI18n()
  const { toast, objectSel, setObjectSel, treeRefreshToken } = useStore(useShallow(s => ({ toast: s.toast, objectSel: s.objectSel, setObjectSel: s.setObjectSel, treeRefreshToken: s.treeRefreshToken })))
  const [objs, setObjs] = useState<DbObject[] | null>(null)
  // 搜索防抖 + 渲染上限（性能组 1，与对象树同一套）：万级对象时
  // 此前每键全量过滤+排序+渲染全部行；输入即时回显，过滤停手 150ms 后跑，
  // 行数先封顶、点「显示更多」逐段放开，选中行在上限外时窗口撑到包含它。
  const [qInput, setQInput] = useState('')
  const [q, setQ] = useState('')
  useEffect(() => {
    if (!qInput) { setQ(''); return }
    const id = window.setTimeout(() => setQ(qInput), TREE_SEARCH_DEBOUNCE_MS)
    return () => window.clearTimeout(id)
  }, [qInput])
  const [extra, setExtra] = useState(0)
  useEffect(() => { setExtra(0) }, [q, connId, database, category])
  const [busy, setBusy] = useState(false)
  const [ctx, setCtx] = useState<{ x: number; y: number; obj: DbObject } | null>(null)
  const [renameTarget, setRenameTarget] = useState<DbObject | null>(null)
  const [textDlg, setTextDlg] = useState<{ title: string; text: string } | null>(null)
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
  const isCollection = category === 'collection'
  // Mongo 视图同样没有表大小/注释/修改日期元数据，不显示占位列
  const connType = useStore(s => s.connections.find(c => c.id === connId)?.type)
  const isMongoView = category === 'view' && connType === 'mongodb'
  /** 英文名词按数量变形：1 Table / 5 Tables（词条里英文写单数） */
  const nounOf = (n: number) => pluralize(lang, n, t(meta.noun))

  const loadStateRef = useRef({ inFlight: false, rerun: false })
  const load = async () => {
    // 启动时铺的那个空「对象」标签还没有连接/库，直接留空，别去打一个空查询
    if (!connId || !database) { setObjs([]); return }
    // DDL 广播与 refreshTree 会先后触发两次刷新：合并成一次，在途时只记「再跑一遍」
    if (loadStateRef.current.inFlight) { loadStateRef.current.rerun = true; return }
    loadStateRef.current.inFlight = true
    setBusy(true)
    // 与对象树共用序号锁：本趟结果写回 tree 缓存，树与侧栏搜索随表列表一起更新，
    // 不再出现「表列表有新表、树里还是旧表」；旧趟后到不许覆盖新趟。
    const treeKey = `${connId}::${database}`
    const seq = treeFetchSeq.begin(treeKey)
    try {
      const all = await window.api.meta.objects(connId, database)
      if (treeFetchSeq.isLatest(treeKey, seq)) useStore.getState().setTree(treeKey, all)
      // 视图在部分驱动里也可能报成 table，这里按 kind 精确过滤；
      // 「函数」分类，同时列出函数与存储过程
      const kinds = category === 'function' ? ['function', 'procedure'] : [category]
      setObjs(all.filter(o => kinds.includes(o.kind)))
    } catch (e: any) {
      setObjs([])
      toast(t('加载对象失败：{msg}', { msg: String(e?.message || e) }), 'err')
    } finally {
      setBusy(false)
      loadStateRef.current.inFlight = false
      if (loadStateRef.current.rerun) { loadStateRef.current.rerun = false; void load() }
    }
  }
  useEffect(() => { setObjs(null); void load() }, [connId, database, category])
  // 新建/删除/改名等 DDL 成功后主进程广播 tree:invalidated，main 转成 treeRefreshToken；
  // 本列表有独立缓存，必须跟着重读，否则新建表要手动刷新才出现（问题 11）。
  const loadRef = useRef(load); loadRef.current = load
  const firstTokenRef = useRef(treeRefreshToken)
  useEffect(() => {
    if (treeRefreshToken === firstTokenRef.current) return
    void loadRef.current()
  }, [treeRefreshToken])
  useEffect(() => window.api.onTreeInvalidated(() => { void loadRef.current() }), [])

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
  const shownCount = treeShownCount(list.length, !!q.trim(), extra, sel ? list.findIndex(o => o.name === sel) : -1)
  const shownList = shownCount >= list.length ? list : list.slice(0, shownCount)
  /**
   * U-16 列呈现：键/集合只显示其已有元数据列，无数据列隐藏而非「—」占位。
   * 类型列：Redis 键类型（string/hash/…）恒显示；Mongo 集合类型多为
   * collection 本身、与分类重复，仅在出现 timeseries 等异类时才显示。
   * TTL 列：有键带回 ttl 才显示（旧主进程未回 ttl 时整列隐藏）。
   */
  const showType = isKey || (isCollection && (objs || []).some(o => o.meta?.type && o.meta.type !== 'collection'))
  const showTtl = isKey && (objs || []).some(o => o.meta?.ttl !== undefined && o.meta?.ttl !== null)
  const showTableCols = !isKey && !isCollection && !isMongoView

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

  /** Redis TTL（秒）：-1 = 无过期（∞），-2/缺失 = 键已不存在或未取到（留空，不占位 —） */
  const fmtTtl = (o: DbObject) => {
    const n = Number(o.meta?.ttl)
    if (o.meta?.ttl === undefined || o.meta?.ttl === null || !Number.isFinite(n) || n === -2) return ''
    if (n < 0) return '∞'
    if (n < 60) return `${n}s`
    if (n < 3600) return `${Math.floor(n / 60)}m ${n % 60}s`
    if (n < 86400) return `${Math.floor(n / 3600)}h ${Math.floor((n % 3600) / 60)}m`
    return `${Math.floor(n / 86400)}d ${Math.floor((n % 86400) / 3600)}h`
  }

  const openObject = async (o: DbObject) => {
    const id = `${connId}::${database}::${o.name}`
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
    // 表结构元数据异步补，不阻塞标签打开（理由同 Sidebar.openTable）
    if (!useStore.getState().tableMeta[id]) {
      void window.api.meta.tableMeta(connId, database, o.name)
        .then(meta => useStore.getState().setTableMeta(id, meta))
        .catch(() => { /* 视图/集合可能没有完整元数据，忽略 */ })
    }
  }

  const design = (target: DbObject | null = picked) => {
    if (!target) return
    if (isRoutine) { void openObject(target); return }
    window.dispatchEvent(new CustomEvent('gewudb:open-designer', { detail: { connId, db: database, table: target.name } }))
  }

  /** UX-29 高频动作露出：导出走向导（侧栏统一承载），属性打开右侧对象信息窗格 */
  const exportPicked = () => {
    if (!picked) return
    window.dispatchEvent(new CustomEvent('gewudb:export-table', { detail: { connId, db: database, table: picked.name } }))
  }
  const showProps = async () => {
    if (!picked) return
    const id = `${connId}::${database}::${picked.name}`
    if (!useStore.getState().tableMeta[id]) {
      try { useStore.getState().setTableMeta(id, await window.api.meta.tableMeta(connId, database, picked.name)) }
      catch (e: any) { toast(String(e?.message || e), 'err'); return }
    }
    useStore.getState().setInfo(true, { connId, database, table: picked.name })
    useStore.getState().setInfoOpen(true)
    if (window.innerWidth < 1200) toast(t('窗口较窄，对象信息已自动收起，拉宽窗口后显示'), 'info')
  }

  const drop = async (target: DbObject | null = picked) => {
    if (!target) return
    if (!(await confirmOk({ tone: 'warning', message: t('确定删除「{name}」吗？此操作不可撤销。', { name: target.name }) }))) return
    const r = await window.api.object.dropObject(connId, database, target.kind, target.name)
    if (r.ok) { toast(t('已删除'), 'ok', { important: true }); setObjectSel(null); await load() }
    else toast(r.message, 'err')
  }

  const truncate = async (target: DbObject) => {
    if (!(await confirmOk({ tone: 'warning', message: t('确定清空表「{name}」的全部记录吗？此操作不可撤销。', { name: target.name }) }))) return
    const r = await window.api.object.truncateObject(connId, database, target.kind, target.name)
    if (r.ok) { toast(t('已清空数据'), 'ok', { important: true }); await load() } else toast(r.message, 'err')
  }

  const rename = async (target: DbObject, next: string) => {
    if (!next || next === target.name) return
    const r = await window.api.object.renameObject(connId, database, target.kind, target.name, next)
    if (r.ok) {
      toast(t('已重命名'), 'ok')
      setObjectSel({ connId, db: database, category, name: next })
      await load()
    } else toast(r.message, 'err')
  }

  /** 表维护（检查/优化/分析/修复）：优化与修复会改表/锁表，先危险确认；结果逐行展示 */
  const maintain = async (target: DbObject, op: MaintainOp) => {
    const label = op === 'check' ? t('检查表') : op === 'optimize' ? t('优化表') : op === 'analyze' ? t('分析表') : t('修复表')
    if ((op === 'optimize' || op === 'repair')
      && !(await confirmOk({ tone: 'warning', message: t('确定对表「{name}」执行「{op}」吗？该操作可能锁表，请避开业务高峰。', { name: target.name, op: label }) }))) return
    setBusy(true)
    try {
      const r = await window.api.object.maintainTable(connId, database, target.name, op)
      if (!r.ok) { toast(r.message, 'err'); return }
      toast(r.message, 'ok')
      setTextDlg({ title: `${label} · ${target.name}`, text: [...(r.sql || []), '', ...(r.lines || [])].join('\n') })
      await load()
    } catch (e: any) { toast(String(e?.message || e), 'err') } finally { setBusy(false) }
  }

  const rowMenu = (o: DbObject): ContextMenuItem[] => {
    const items: ContextMenuItem[] = [
      { id: 'open', label: t('打开'), icon: 'play', onClick: () => void openObject(o) }
    ]
    if (!isKey) items.push({ id: 'design', label: isRoutine ? t('编辑') : t('设计表'), icon: 'edit', onClick: () => design(o) })
    if (o.kind === 'table') items.push({
      id: 'maintain', label: t('维护'), icon: 'settings', children: [
        { id: 'm.check', label: t('检查表'), onClick: () => void maintain(o, 'check') },
        { id: 'm.optimize', label: t('优化表'), onClick: () => void maintain(o, 'optimize') },
        { id: 'm.analyze', label: t('分析表'), onClick: () => void maintain(o, 'analyze') },
        { id: 'm.repair', label: t('修复表'), onClick: () => void maintain(o, 'repair') }
      ]
    })
    items.push({ kind: 'sep' })
    if (!isRoutine) items.push({ id: 'new', label: t('新建{name}', { name: nounOf(1) }), icon: 'plus', onClick: () => window.dispatchEvent(new CustomEvent('gewudb:open-designer', { detail: { connId, db: database, table: '', category } })) })
    items.push({ id: 'copyName', label: t('复制名称'), icon: 'copy', onClick: () => void copyToClipboard(o.name, t('已复制到剪贴板')) })
    if (!isRoutine && !isKey) items.push({ id: 'rename', label: t('重命名'), icon: 'edit', onClick: () => setRenameTarget(o) })
    items.push({ id: 'refresh', label: t('刷新'), icon: 'refresh', onClick: () => void load() })
    items.push({ kind: 'sep' })
    if (o.kind === 'table' || o.kind === 'collection') items.push({ id: 'truncate', label: t('截断表'), icon: 'warning', danger: true, onClick: () => void truncate(o) })
    items.push({ id: 'drop', label: t('删除'), icon: 'trash', danger: true, onClick: () => void drop(o) })
    return items
  }

  //启动时主区就是一个空「对象」窗格（动作按钮全灰），这里保持一致的空白态
  if (!connId || !database) {
    return <div className="objlist">
      <div className="objlist-bar">
        <button className="tb-btn" disabled title={t('先在左侧展开连接与数据库并选择分类')}><Icon name="play" size={13} /> {t('打开')}</button>
        <button className="tb-btn" disabled title={t('先在左侧展开连接与数据库并选择分类')}><Icon name="edit" size={13} /> {t('设计表')}</button>
        <button className="tb-btn" disabled title={t('先在左侧展开连接与数据库并选择分类')}><Icon name="plus" size={13} /> {t('新建表')}</button>
        <button className="tb-btn" disabled title={t('先在左侧展开连接与数据库并选择分类')}><Icon name="trash" size={13} /> {t('删除')}</button>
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
      <button className="tb-btn" disabled={!picked} title={picked ? t('打开选中对象') : t('先选中一个对象')} onClick={() => picked && void openObject(picked)}><Icon name="play" size={13} /> {t('打开')}</button>
      {!isKey && <button className="tb-btn" onClick={() => design()} disabled={!picked} title={picked ? t('打开选中对象的设计器') : t('先选中一个对象')}><Icon name="edit" size={13} /> {isRoutine ? t('编辑') : t('设计') + nounOf(1)}</button>}
      {!isRoutine && !isKey && <button className="tb-btn" onClick={exportPicked} disabled={!picked} title={picked ? t('导出选中对象') : t('先选中一个对象')}><Icon name="download" size={13} /> {t('导出')}</button>}
      {!isRoutine && <button className="tb-btn" onClick={() => void showProps()} disabled={!picked} title={picked ? t('查看选中对象的属性') : t('先选中一个对象')}><Icon name="info" size={13} /> {t('属性')}</button>}
      {!isKey && <button className="tb-btn" onClick={() => window.dispatchEvent(new CustomEvent('gewudb:open-designer', { detail: { connId, db: database, table: '', category } }))}>
        <Icon name="plus" size={13} /> {t('新建{name}', { name: nounOf(1) })}
      </button>}
      <AsyncButton className="tb-btn" icon="trash" iconSize={13} disabled={!picked} busyLabel={t('删除中…')} onClick={() => drop()}>{t('删除')}</AsyncButton>
      <div style={{ flex: 1 }} />
      {busy && <span className="spinner" />}
      <div className="objlist-search">
        <Icon name="search" size={12} color="var(--fg-3)" />
        <input value={qInput} onChange={e => setQInput(e.target.value)} placeholder={isKey ? t('搜索键') : t('搜索{name}、注释', { name: nounOf(1) })} />
      </div>
      <button className="btn ghost icon" title={t('刷新')} onClick={() => void load()}><Icon name="refresh" size={13} /></button>
    </div>

    <div className="objlist-head">
      <span className="ol-name">{t('名')}</span>
      {showTableCols && <span className="ol-size">{t('表大小')}</span>}
      {showType && <span className="ol-type">{t('类型')}</span>}
      {showTtl && <span className="ol-ttl">TTL</span>}
      {showTableCols && <span className="ol-comment">{t('注释')}</span>}
      {showTableCols && <span className="ol-mtime">{t('修改日期')}</span>}
    </div>
    <div className="objlist-body" aria-busy={busy}>
      {objs === null && (slow
        ? <div className="objlist-empty objlist-loading"><span className="spinner" /><span>{t('加载中…')}</span></div>
        : <div className="objlist-empty" />)}
      {objs !== null && list.length === 0 && (
        <EmptyState icon={meta.icon}
          title={q ? t('没有匹配的对象') : t('暂无{name}', { name: nounOf(0) })}
          hint={q ? t('换个关键词，或清除搜索查看全部{name}', { name: nounOf(0) }) : t('该数据库还没有{name}，可新建一个', { name: nounOf(1) })}
          actionLabel={q ? t('清除筛选') : (!isRoutine && !isKey ? t('新建{name}', { name: nounOf(1) }) : t('刷新'))}
          onAction={q ? () => setQInput('') : (!isRoutine && !isKey
            ? () => window.dispatchEvent(new CustomEvent('gewudb:open-designer', { detail: { connId, db: database, table: '', category } }))
            : () => void load())} />
      )}
      {shownList.map(o => <div key={`${o.kind}::${o.name}`}
        className={`objlist-row ${sel === o.name ? 'selected' : ''}`}
        onClick={() => setObjectSel({ connId, db: database, category, name: o.name })}
        onContextMenu={e => { e.preventDefault(); setObjectSel({ connId, db: database, category, name: o.name }); setCtx({ x: e.clientX, y: e.clientY, obj: o }) }}
        onDoubleClick={() => void openObject(o)}
        title={`${o.name}${o.meta?.comment ? ' · ' + o.meta.comment : ''}\n${t('单击选中 · 双击打开 · 右键更多操作')}`}>
        <span className="ol-name" title={o.name}><Icon name={meta.icon} size={13} color={meta.color} /> {o.name}</span>
        {showTableCols && <span className="ol-size">{isRoutine ? '—' : fmtSize(o)}</span>}
        {showType && <span className="ol-type" title={String(o.meta?.type || '')}>{String(o.meta?.type || '') + (o.meta?.truncated ? t('（仅显示前 {n} 个键）', { n: Number(o.meta?.scanLimit) || 500 }) : '')}</span>}
        {showTtl && <span className="ol-ttl">{fmtTtl(o)}</span>}
        {showTableCols && <span className="ol-comment" title={o.meta?.comment || ''}>{o.meta?.comment || ''}</span>}
        {showTableCols && <span className="ol-mtime">{fmtMtime(o)}</span>}
      </div>)}
      {shownCount < list.length && <div className="objlist-row" style={{ color: 'var(--accent-ink)', fontSize: 11, cursor: 'pointer' }}
        onClick={() => setExtra(v => v + TREE_CAT_STEP)}>
        {t('显示更多（还有 {n} 项）', { n: (list.length - shownCount).toLocaleString() })}
      </div>}
    </div>

    {ctx && <ContextMenu x={ctx.x} y={ctx.y} items={rowMenu(ctx.obj)} onClose={() => setCtx(null)} />}
    {renameTarget && <InputDialog title={t('重命名')} defaultValue={renameTarget.name}
      onClose={() => setRenameTarget(null)}
      onConfirm={v => { const target = renameTarget; setRenameTarget(null); void rename(target, v) }} />}
    {textDlg && <TextViewDialog title={textDlg.title} text={textDlg.text} onClose={() => setTextDlg(null)} />}
    <div className="objlist-foot">
      <span>{t('{n} 个{name}', { n: list.length, name: nounOf(list.length) })}</span>
      <div style={{ flex: 1 }} />
      <span>{connId ? `${database}` : ''}</span>
    </div>
  </div>
}
