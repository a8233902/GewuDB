import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Icon } from './Icon'
import { useI18n } from '../i18n'
import { copyToClipboard } from '../utils/clipboard'
import { highlightDdl, markMatches } from '../tableHover'
import type { TableProperties } from '@shared/types'
import { EmptyState } from './EmptyState'
import { useStore } from '../store/useStore'

/**
 * 表属性右侧面板（参考 DBX 的表信息面板组织方式，用 GewuDB 风格重写）：
 * 标题=表名，右上「编辑表结构 / 关闭」；页签 表信息 / DDL / 字段 / 索引 / 外键 / 触发器；
 * 搜索框过滤当前页签，刷新重新加载。数据一次取回（meta.tableProperties），
 * 不支持的页签显示「暂不支持」，拿不到的信息行不显示。
 */

type Tab = 'info' | 'ddl' | 'columns' | 'indexes' | 'fks' | 'triggers'

function fmtBytes(n?: number): string | undefined {
  if (n === undefined || n === null || !Number.isFinite(n)) return undefined
  if (n < 1024) return `${n} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let v = n / 1024
  let i = 0
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++ }
  return `${v >= 100 ? Math.round(v) : v.toFixed(1).replace(/\.0$/, '')} ${units[i]}`
}

/** DDL/触发器定义：复用表名悬停浮层的着色（关键字红、标识符/字符串蓝），
 *  长行横向滚动不硬折行，搜索命中黄底高亮 */
function DdlView({ text, kw, className }: { text: string; kw: string; className: string }) {
  const ref = useRef<HTMLPreElement>(null)
  useEffect(() => {
    const pre = ref.current
    if (!pre) return
    pre.innerHTML = highlightDdl(text)
    if (kw) markMatches(pre, kw)
  }, [text, kw])
  return <pre ref={ref} className={className} />
}

export function TablePropertiesPanel({ connId, database, table, onClose, closing }: {
  connId: string
  database: string
  table: string
  onClose: () => void
  /** 关闭动画中：宽度收拢到 0（父级延迟卸载） */
  closing?: boolean
}) {
  /** 面板宽度：左边缘拖拽调整（无最大宽度限制），记住上次宽度 */
  const [width, setWidth] = useState(() => {
    try { const w = Number(localStorage.getItem('gewudb:tablePropsWidth')); return w >= 300 ? w : 440 } catch { return 440 }
  })
  /** 入场动画播完后永久关掉 animation：否则拖拽时 .dragging 的 animation:none 一移除，
   *  tprops-in 会从 width:0 重新播放，松手瞬间面板跳动一下 */
  const [entered, setEntered] = useState(false)
  const asideRef = useRef<HTMLElement>(null)
  const innerRef = useRef<HTMLDivElement>(null)
  /**
   * U-02：记住的宽度（如 1076）打开时不得把左侧网格挤成窄条、更不得让
   * 内层比 aside 的 max-width 还宽而把「触发器」页签裁到右边缘外。
   * 打开时按容器比例 clamp 初始显示（面板至多半个容器、网格至少留 420，
   * 容器太窄时面板保底 300）；clamp 只改本次显示、不写回记忆宽度，
   * 窗口变宽后重开仍能恢复大宽度。拖拽仍无人为最大宽度（见 startResize，
   * 仅给网格留 200 兜底），爸爸可主动拉得比初始 clamp 更宽。
   */
  useLayoutEffect(() => {
    const parent = asideRef.current?.parentElement
    if (!parent) return
    const clampInitial = (containerW: number) => {
      if (!containerW) return
      const limit = Math.max(300, Math.min(Math.floor(containerW * 0.5), containerW - 420))
      setWidth(w => (w > limit ? limit : w))
    }
    clampInitial(parent.clientWidth)
    // 打开后窗口/侧栏变窄：面板不得宽于容器-200，否则内层固定宽度会把
    // 右侧页签推出 aside 的 overflow 隐藏区（点不到）。只收不放、不落盘。
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(entries => {
      const containerW = entries[0]?.contentRect.width || parent.clientWidth
      if (!containerW) return
      const limit = Math.max(300, containerW - 200)
      setWidth(w => (w > limit ? limit : w))
    })
    ro.observe(parent)
    return () => ro.disconnect()
    // 只在挂载时做初始 clamp；后续宽度归拖拽/键盘与上面的变窄兜底
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  const startResize = (e: React.PointerEvent) => {
    e.preventDefault()
    const aside = asideRef.current
    const inner = innerRef.current
    if (!aside || !inner) return
    setEntered(true)
    const startX = e.clientX
    const startW = aside.getBoundingClientRect().width
    // 不设人为最大宽度；仅以容器兜底，给左侧网格至少留 200px，避免布局被挤崩
    const containerW = aside.parentElement?.clientWidth ?? window.innerWidth
    const maxW = Math.max(300, containerW - 200)
    let curW = startW
    let raf = 0
    // 拖拽期间禁用开合过渡、直接改 DOM 宽度（不走 setState，避免整面板/网格逐帧重渲染），松手才落盘
    aside.classList.add('dragging')
    document.body.classList.add('col-resizing')
    const apply = () => {
      raf = 0
      aside.style.width = `${curW}px`
      inner.style.width = `${curW}px`
    }
    const move = (ev: PointerEvent) => {
      curW = Math.round(Math.min(maxW, Math.max(300, startW + (startX - ev.clientX))))
      if (!raf) raf = requestAnimationFrame(apply)
    }
    const up = () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      window.removeEventListener('pointercancel', up)
      if (raf) cancelAnimationFrame(raf)
      // 松手零跳动：先同步把最终宽度写进 DOM（最后一帧 rAF 可能还没跑，取消后若直接
      // setWidth，React 写入的宽度与 DOM 现值差一截、且过渡已恢复，就会动画追赶跳一下），
      // 再以同一整数值提交状态；dragging 类等 React 提交完两帧后才摘，过渡恢复时宽度已一致
      curW = Math.round(curW)
      apply()
      document.body.classList.remove('col-resizing')
      setWidth(curW)
      try { localStorage.setItem('gewudb:tablePropsWidth', String(curW)) } catch { /* ignore */ }
      requestAnimationFrame(() => requestAnimationFrame(() => aside.classList.remove('dragging')))
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
    window.addEventListener('pointercancel', up)
  }
  const { t, m } = useI18n()
  const [tab, setTab] = useState<Tab>('info')
  const [q, setQ] = useState('')
  const [data, setData] = useState<TableProperties | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  // 拉取序号：结构变更后重取与手动刷新并发时，只认最后一趟，
  // 旧趟（改结构前发起）后到不许把新 DDL 覆盖回旧结构（U-12）。
  const loadSeqRef = useRef(0)
  const dataRef = useRef<TableProperties | null>(null)
  dataRef.current = data
  const dataKeyRef = useRef('')
  const load = useCallback(async () => {
    const seq = ++loadSeqRef.current
    // 切换表时先清旧表数据，避免新表加载失败还挂着旧表 DDL
    const key = `${connId}::${database}::${table}`
    if (dataKeyRef.current !== key) { dataKeyRef.current = key; dataRef.current = null; setData(null) }
    setLoading(true)
    setError('')
    try {
      const next = await window.api.meta.tableProperties(connId, database, table)
      if (loadSeqRef.current === seq) setData(next)
    } catch (e: any) {
      // 已有数据时后台重取失败保留旧面板，不整页换成错误；无数据才报
      if (loadSeqRef.current === seq && !dataRef.current) setError(m(e?.message || String(e)))
    } finally {
      if (loadSeqRef.current === seq) setLoading(false)
    }
    // m 随语言变化，不作为依赖避免切语言重复请求
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connId, database, table])

  useEffect(() => { void load() }, [load])
  // U-12：设计器加列保存等结构变更经 DDL 广播 bump treeRefreshToken，
  // 面板开着时跟着失效重取，DDL/字段/索引不再停在旧结构。
  const treeRefreshToken = useStore(s => s.treeRefreshToken)
  const firstTokenRef = useRef(treeRefreshToken)
  useEffect(() => {
    if (treeRefreshToken === firstTokenRef.current) return
    void load()
  }, [treeRefreshToken, load])

  const kw = q.trim().toLowerCase()
  const hit = (s: string) => !kw || s.toLowerCase().includes(kw)

  const infoRows = useMemo(() => {
    if (!data) return []
    const rows: Array<[string, string | undefined]> = [
      [t('表'), data.name],
      [t('数据库'), data.database],
      [t('注释'), data.comment],
      [t('估算行数'), data.rowCount !== undefined ? data.rowCount.toLocaleString() : undefined],
      [t('总大小'), fmtBytes(data.totalSize)],
      [t('数据长度'), fmtBytes(data.dataSize)],
      [t('引擎'), data.engine],
      [t('创建日期'), data.createdAt],
      [t('修改日期'), data.updatedAt],
      [t('字符集'), data.charset],
      [t('排序规则'), data.collation],
      [t('行格式'), data.rowFormat],
      [t('平均长度'), data.avgRowLength !== undefined ? fmtBytes(data.avgRowLength) : undefined],
      [t('最大数据长度'), fmtBytes(data.maxDataLength)],
      [t('索引长度'), fmtBytes(data.indexSize)],
      [t('自动递增'), data.autoIncrement !== undefined ? data.autoIncrement.toLocaleString() : undefined],
      [t('数据可用空间'), fmtBytes(data.dataFree)]
    ]
    return rows.filter((r): r is [string, string] => !!r[1] && hit(`${r[0]} ${r[1]}`))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, kw, t])

  const tabs: Array<{ id: Tab; label: string; icon: string }> = [
    { id: 'info', label: t('表信息'), icon: 'info' },
    { id: 'ddl', label: 'DDL', icon: 'code' },
    { id: 'columns', label: t('字段'), icon: 'columns' },
    { id: 'indexes', label: t('索引'), icon: 'index' },
    { id: 'fks', label: t('外键'), icon: 'key' },
    { id: 'triggers', label: t('触发器'), icon: 'trigger' }
  ]

  const unsupported = (label: string) => (
    <EmptyState compact icon="info" title={t('暂无{对象}', { 对象: label })}
      hint={t('暂不支持')} />
  )
  // UX-21：「无」改「暂无{对象}」+ 原因/下一步（搜索无匹配时可清除搜索）
  const emptyOf = (label: string) => (
    <EmptyState compact icon="info" title={t('暂无{对象}', { 对象: label })}
      hint={kw ? t('没有匹配「{kw}」的内容', { kw }) : t('该表还没有{对象}', { 对象: label })}
      actionLabel={kw ? t('清除筛选') : t('刷新')}
      onAction={kw ? () => setQ('') : () => void load()} />
  )
  const empty = emptyOf(t('表信息'))

  const renderBody = () => {
    if (loading && !data) return <div className="tprops-empty"><span className="spinner" /> {t('读取中…')}</div>
    if (error) return <div className="msg err" style={{ margin: 10 }}>{error}</div>
    if (!data) return empty
    if (tab === 'info') {
      return infoRows.length
        ? <div className="tprops-kv">{infoRows.map(([k, v]) => (
            <div className="tprops-row" key={k}><span className="tprops-k">{k}</span><span className="tprops-v" title={v}>{v}</span></div>
          ))}</div>
        : empty
    }
    if (tab === 'ddl') {
      if (!data.supported.ddl || !data.ddl) return unsupported('DDL')
      if (!hit(data.ddl)) return emptyOf('DDL')
      return <div className="tprops-ddl-wrap">
        <div className="tprops-ddl-bar">
          <span className="tprops-ddl-hint">{t('{n} 行', { n: data.ddl.split('\n').length })}</span>
          <button className="btn ghost tprops-ddl-copy" onClick={() => void copyToClipboard(data.ddl!, t('已复制到剪贴板'))}>
            <Icon name="copy" size={12} /> {t('复制')}
          </button>
        </div>
        <DdlView text={data.ddl} kw={kw} className="tprops-ddl" />
      </div>
    }
    if (tab === 'columns') {
      const list = data.columns.filter(c => hit(`${c.name} ${c.type} ${c.comment || ''}`))
      if (!list.length) return emptyOf(t('字段'))
      return <div className="tprops-list">{list.map(c => (
        <div className="tprops-item" key={c.name}>
          <div className="tprops-item-head">
            {c.primaryKey && <Icon name="key" size={11} color="var(--amber)" />}
            <span className="tprops-item-name" title={c.name}>{c.name}</span>
            <span className="tprops-item-type">{c.type}</span>
          </div>
          <div className="tprops-item-sub">
            {[c.comment, !c.nullable ? t('非空') : '', c.autoIncrement ? t('自动递增') : '',
              c.defaultValue !== null && c.defaultValue !== undefined && c.defaultValue !== '' ? `= ${c.defaultValue}` : '']
              .filter(Boolean).join(' · ')}
          </div>
        </div>
      ))}</div>
    }
    if (tab === 'indexes') {
      if (!data.supported.indexes) return unsupported(t('索引'))
      const list = data.indexes.filter(i => hit(`${i.name} ${i.columns.join(' ')}`))
      if (!list.length) return emptyOf(t('索引'))
      return <div className="tprops-list">{list.map(i => (
        <div className="tprops-item" key={i.name}>
          <div className="tprops-item-head">
            <span className="tprops-item-name" title={i.name}>{i.name}</span>
            {i.primary && <span className="tprops-badge">{t('主键')}</span>}
            {i.unique && !i.primary && <span className="tprops-badge">{t('唯一')}</span>}
          </div>
          <div className="tprops-item-sub">{i.columns.join(', ')}</div>
        </div>
      ))}</div>
    }
    if (tab === 'fks') {
      if (!data.supported.foreignKeys) return unsupported(t('外键'))
      const list = data.foreignKeys.filter(f => hit(`${f.name} ${f.columns.join(' ')} ${f.refTable}`))
      if (!list.length) return emptyOf(t('外键'))
      return <div className="tprops-list">{list.map(f => (
        <div className="tprops-item" key={f.name}>
          <div className="tprops-item-head"><span className="tprops-item-name" title={f.name}>{f.name}</span></div>
          <div className="tprops-item-sub">
            {f.columns.join(', ')} → {f.refTable}({f.refColumns.join(', ')})
            {(f.onDelete || f.onUpdate) && <><br />ON DELETE {f.onDelete || '-'} · ON UPDATE {f.onUpdate || '-'}</>}
          </div>
        </div>
      ))}</div>
    }
    // triggers
    if (!data.supported.triggers) return unsupported(t('触发器'))
    const list = data.triggers.filter(tr => hit(`${tr.name} ${tr.timing || ''} ${tr.event || ''}`))
    if (!list.length) return emptyOf(t('触发器'))
    return <div className="tprops-list">{list.map(tr => (
      <div className="tprops-item" key={tr.name}>
        <div className="tprops-item-head">
          <span className="tprops-item-name" title={tr.name}>{tr.name}</span>
          {(tr.timing || tr.event) && <span className="tprops-badge">{[tr.timing, tr.event].filter(Boolean).join(' ')}</span>}
        </div>
        {tr.statement && <DdlView text={tr.statement} kw={kw} className="tprops-stmt" />}
      </div>
    ))}</div>
  }

  return (
    <aside ref={asideRef} className={`tprops ${closing ? 'closing' : ''} ${entered ? 'entered' : ''}`}
      style={{ width: closing ? 0 : width }}
      onAnimationEnd={e => { if (e.animationName === 'tprops-in') setEntered(true) }}>
     <div ref={innerRef} className="tprops-inner" style={{ width }}>
      <div className="tprops-resize" onPointerDown={startResize} title={t('拖拽调整表属性面板宽度（方向键调整）')}
        role="separator" aria-orientation="vertical" aria-label={t('调整表属性面板宽度')}
        aria-valuemin={300} aria-valuemax={Math.max(300, window.innerWidth - 200)} aria-valuenow={Math.round(width)} tabIndex={0}
        onKeyDown={e => {
          const step = e.shiftKey ? 32 : 8
          const maxW = Math.max(300, (asideRef.current?.parentElement?.clientWidth ?? window.innerWidth) - 200)
          let w: number | null = null
          // 面板在右侧：左键加宽、右键收窄，与拖拽方向一致
          if (e.key === 'ArrowLeft') w = width + step
          else if (e.key === 'ArrowRight') w = width - step
          else if (e.key === 'Home') w = 300
          else if (e.key === 'End') w = maxW
          if (w === null) return
          e.preventDefault()
          w = Math.round(Math.max(300, Math.min(maxW, w)))
          setEntered(true); setWidth(w)
          try { localStorage.setItem('gewudb:tablePropsWidth', String(w)) } catch { /* ignore */ }
        }} />
      <div className="tprops-head">
        <Icon name="table" size={14} />
        <span className="tprops-title" title={`${database} · ${table}`}>{table}</span>
        <div style={{ flex: 1 }} />
        {data?.kind !== 'collection' && data?.kind !== 'key' && (
          <button className="tprops-head-btn" title={t('编辑表结构')}
            onClick={() => window.dispatchEvent(new CustomEvent('gewudb:open-designer', { detail: { connId, db: database, table } }))}>
            <Icon name="edit" size={12} /> {t('编辑表结构')}
          </button>
        )}
        <button className="btn ghost icon" title={t('关闭')} onClick={onClose}><Icon name="close" size={13} /></button>
      </div>
      <div className="tprops-tabs" role="tablist">
        {tabs.map(x => (
          <button key={x.id} role="tab" aria-selected={tab === x.id}
            className={`tprops-tab ${tab === x.id ? 'on' : ''}`}
            onClick={e => { setTab(x.id); e.currentTarget.scrollIntoView({ block: 'nearest', inline: 'nearest' }) }}>
            <Icon name={x.icon} size={12} /> {x.label}
          </button>
        ))}
      </div>
      <div className="tprops-search">
        <Icon name="search" size={13} />
        <input value={q} onChange={e => setQ(e.target.value)} placeholder={`${t('搜索')}…`}
          autoComplete="off" spellCheck={false} />
        {loading && <span className="spinner" />}
        <button className="btn ghost icon" title={t('刷新')} onClick={() => void load()}><Icon name="refresh" size={13} /></button>
      </div>
      <div className="tprops-body">{renderBody()}</div>
     </div>
    </aside>
  )
}
