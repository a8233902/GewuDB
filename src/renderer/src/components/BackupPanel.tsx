import React, { useEffect, useMemo, useRef, useState } from 'react'
import { Icon } from './Icon'
import { useI18n } from '../i18n'
import { useStore } from '../store/useStore'
import { useShallow } from 'zustand/react/shallow'
import { ContextMenu, type ContextMenuItem } from './ContextMenu'
import type { BackupFile } from '@shared/types'
import { confirmOk } from './ConfirmDialog'
import { getBackupClipboard, setBackupClipboard, onBackupClipboardChange } from '../backupClipboard'
import { TextViewDialog } from './TextViewDialog'
import { EmptyState } from './EmptyState'
import { AsyncButton } from './AsyncButton'

/**
 * 备份工作区：点击左侧树「备份」分类或双击备份条目打开。
 * 工具栏：还原备份 / 新建备份 / 删除备份 / 提取 SQL，右侧放大镜筛选。
 * 列表：名 / 修改日期 两列；右键菜单。
 */
export function BackupPanel({ connId, db, refreshToken = 0, initialFile, fileToken, onNewBackup, onRestore, onRestoreDialog }: {
  connId: string; db: string; refreshToken?: number
  /** 从左侧树点具体备份进来时预选的文件（可带或不带扩展名） */
  initialFile?: string
  /** 预选令牌：同一个文件再次点击也能重新选中 */
  fileToken?: number
  onNewBackup: () => void
  onRestore: (filePath: string) => void
  /** 「从文件还原备份…」：不预选文件，直接开还原向导 */
  onRestoreDialog?: () => void
}) {
  const { t } = useI18n()
  const { toast, connections } = useStore(useShallow(s => ({ toast: s.toast, connections: s.connections })))
  const conn = connections.find(c => c.id === connId)
  const [items, setItems] = useState<BackupFile[]>([])
  const [selected, setSelected] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [filterOpen, setFilterOpen] = useState(false)
  const [filter, setFilter] = useState('')
  const [renaming, setRenaming] = useState<{ name: string; value: string } | null>(null)
  const [ctx, setCtx] = useState<{ x: number; y: number; target: 'row' | 'blank' } | null>(null)
  const [textDlg, setTextDlg] = useState<{ title: string; text: string } | null>(null)
  /** 备份剪贴板内容（跨库复制的来源），与左侧对象树共享同一份 */
  const [clip, setClip] = useState(getBackupClipboard())
  const panelRef = useRef<HTMLDivElement>(null)
  useEffect(() => onBackupClipboardChange(setClip), [])

  const load = async (selectName?: string) => {
    try {
      const list = await window.api.backup.list(connId, db)
      setItems(list)
      setSelected(prev => {
        const want = selectName || prev
        return (want && list.some(x => x.name === want)) ? want : (list[0]?.name ?? null)
      })
    } catch (e: any) { toast(t('加载备份失败：{msg}', { msg: String(e?.message || e) }), 'err') }
  }
  useEffect(() => { void load() }, [connId, db, refreshToken])

  // 左侧树里对备份做了操作（重命名 / 复制 / 删除 / 刷新）后同步这个窗格
  useEffect(() => {
    const h = (ev: Event) => {
      const d = (ev as CustomEvent).detail || {}
      if (d.connId && d.connId !== connId) return
      if (d.db && d.db !== db) return
      void load(d.select)
    }
    window.addEventListener('gewudb:backup-changed', h)
    return () => window.removeEventListener('gewudb:backup-changed', h)
  }, [connId, db])

  // 放大镜筛选：对文件名字符串做包含匹配（多个空格分隔关键词需全部命中）
  const shown = useMemo(() => {
    const terms = filter.trim().toLowerCase().split(/\s+/).filter(Boolean)
    if (!terms.length) return items
    return items.filter(f => {
      const v = f.name.toLowerCase()
      return terms.every(x => v.includes(x))
    })
  }, [items, filter])

  const sel = items.find(x => x.name === selected)
  const baseName = (n: string) => n.replace(/\.(nb3|sql|json)$/i, '')

  // 从左侧树点「具体某个备份」进来：列表加载完后选中它（不带扩展名也认）
  useEffect(() => {
    if (!initialFile) return
    const f = items.find(x => x.name === initialFile || x.name.replace(/\.(nb3|sql|json)$/i, '') === initialFile)
    if (f) setSelected(f.name)
  }, [initialFile, fileToken, items])
  const fmtSize = (n: number) => n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(2)} MB`
  const fmtDate = (ms: number) => {
    const d = new Date(ms)
    const p = (x: number) => String(x).padStart(2, '0')
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
  }

  const doDelete = async () => {
    if (!sel) return
    if (!(await confirmOk({ tone: 'warning', message: (t('确定删除备份「{name}」吗？此操作不可撤销。', { name: sel.name })) }))) return
    try {
      await window.api.backup.delete(connId, db, sel.name)
      toast(t('已删除备份'), 'ok', { important: true })
    } catch (e: any) { toast(t('删除失败：{msg}', { msg: String(e?.message || e) }), 'err') }
    await load()
  }

  const doExtract = async () => {
    if (!sel) return
    setBusy(true)
    try {
      const r = await window.api.backup.saveExtracted(connId, db, sel.name)
      if (r.ok) toast(t('已提取 SQL'), 'ok')
    } catch (e: any) { toast(t('提取失败：{msg}', { msg: String(e?.message || e) }), 'err') }
    finally { setBusy(false) }
  }

  const doExtractAny = async () => {
    try {
      const r = await window.api.backup.extractAny()
      if (r.ok) toast(t('已提取 SQL'), 'ok')
    } catch (e: any) { toast(t('提取失败：{msg}', { msg: String(e?.message || e) }), 'err') }
  }

  /**
   * 复制备份到剪贴板 —— 备份窗口的「复制」。
   * 只记录来源，真正落文件在「粘贴」时完成，因此可以把同一份备份
   * 贴到同库、其他库，甚至另一台连接下的库。
   */
  const doCopy = () => {
    if (!sel) return
    setBackupClipboard({ connId, db, name: sel.name, connName: conn?.name })
    toast(t('已复制备份，可到其他数据库的备份窗口粘贴'), 'ok')
  }

  /** 粘贴备份到当前库：备份文件复制进本库目录，列表随即多出一项 */
  const doPaste = async () => {
    const c = getBackupClipboard()
    if (!c) return
    setBusy(true)
    try {
      const name = await window.api.backup.paste(c.connId, c.db, c.name, connId, db)
      await load()
      setSelected(name)
      toast(t('已粘贴备份'), 'ok')
    } catch (e: any) {
      toast(t('粘贴失败：{msg}', { msg: String(e?.message || e) }), 'err')
    } finally { setBusy(false) }
  }

  // 备份窗口的 Ctrl+C / Ctrl+V：只在当前活动标签、且焦点不在输入框时生效
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return
      const panel = panelRef.current
      if (!panel || !panel.closest('.tab-pane.active')) return
      const ae = document.activeElement as HTMLElement | null
      if (ae && (/^(INPUT|TEXTAREA|SELECT)$/.test(ae.tagName) || ae.isContentEditable)) return
      const k = e.key.toLowerCase()
      if (k === 'c' && sel) { e.preventDefault(); doCopy() }
      else if (k === 'v' && getBackupClipboard()) { e.preventDefault(); void doPaste() }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [sel, connId, db, clip])

  const commitRename = async () => {
    const r = renaming
    setRenaming(null)
    if (!r || !sel || r.value.trim() === baseName(sel.name)) return
    try {
      const name = await window.api.backup.rename(connId, db, sel.name, r.value.trim())
      toast(t('已重命名'), 'ok')
      await load()
      setSelected(name)
    } catch (e: any) { toast(t('重命名失败：{msg}', { msg: String(e?.message || e) }), 'err') }
  }

  /** 同库创建副本（backup.duplicate），新文件自动选中并通知侧栏树同步 */
  const doDuplicate = async () => {
    if (!sel) return
    setBusy(true)
    try {
      const name = await window.api.backup.duplicate(connId, db, sel.name)
      await load(name)
      window.dispatchEvent(new CustomEvent('gewudb:backup-changed', { detail: { connId, db, select: name } }))
      toast(t('已创建副本'), 'ok')
    } catch (e: any) { toast(String(e?.message || e), 'err') } finally { setBusy(false) }
  }

  /** 查看备份正文（backup.read，nb3 解包后的 SQL），大文件只显示前 512 KB */
  const doView = async () => {
    if (!sel) return
    setBusy(true)
    try {
      const text = await window.api.backup.read(connId, db, sel.name)
      const LIMIT = 512 * 1024
      setTextDlg({ title: baseName(sel.name), text: text.length > LIMIT ? text.slice(0, LIMIT) + '\n\n' + t('（内容过大，仅显示前 512 KB；完整内容请用「提取 SQL」导出）') : text })
    } catch (e: any) { toast(String(e?.message || e), 'err') } finally { setBusy(false) }
  }

  const doRestore = () => { if (sel) onRestore(sel.path) }
  const reveal = () => void window.api.backup.reveal(connId, db, sel?.name)

  // ——— 右键菜单 ———
  const rowMenu = (): ContextMenuItem[] => [
    { id: 'restore', label: t('还原备份'), icon: 'history', onClick: doRestore },
    { id: 'new', label: t('新建备份…'), hint: t('生成可还原的备份文件'), icon: 'backup', onClick: onNewBackup },
    { id: 'del', label: t('删除备份'), icon: 'trash', onClick: () => void doDelete() },
    { kind: 'sep' },
    { id: 'extract', label: t('提取 SQL'), icon: 'code', onClick: () => void doExtract() },
    { id: 'view', label: t('查看备份内容'), icon: 'book', onClick: () => void doView() },
    { id: 'duplicate', label: t('创建副本'), icon: 'copy', onClick: () => void doDuplicate() },
    { kind: 'sep' },
    {
      id: 'group', label: t('管理组'), icon: 'folder', children: [
        { id: 'g.new', label: t('新建组'), onClick: () => toast(t('已新建对象组（仅当前会话）'), 'ok') },
        { id: 'g.move', label: t('移动到'), disabled: true, onClick: () => {} },
        { id: 'g.exclude', label: t('从组中排除'), disabled: true, onClick: () => {} }
      ]
    },
    { id: 'copy', label: t('复制'), icon: 'copy', onClick: doCopy },
    { id: 'rename', label: t('重命名'), icon: 'edit', onClick: () => { if (sel) setRenaming({ name: sel.name, value: baseName(sel.name) }) } },
    { kind: 'sep' },
    { id: 'folder', label: t('打开所在的文件夹…'), icon: 'folder', onClick: reveal },
    { kind: 'sep' },
    { id: 'refresh', label: t('刷新'), icon: 'refresh', onClick: () => void load() }
  ]

  const blankMenu = (): ContextMenuItem[] => [
    { id: 'new', label: t('新建备份…'), hint: t('生成可还原的备份文件'), icon: 'backup', onClick: onNewBackup },
    { kind: 'sep' },
    { id: 'restoreFrom', label: t('从文件还原备份…'), hint: t('从备份文件还原到数据库'), icon: 'history', onClick: () => onRestoreDialog?.() },
    { id: 'extractFrom', label: t('从备份文件提取 SQL…'), hint: t('生成 SQL 脚本'), icon: 'code', onClick: () => void doExtractAny() },
    { kind: 'sep' },
    { id: 'group', label: t('新建组'), icon: 'folder', onClick: () => toast(t('已新建对象组（仅当前会话）'), 'ok') },
    { id: 'paste', label: t('粘贴'), icon: 'copy', disabled: !clip, onClick: () => void doPaste() },
    { kind: 'sep' },
    { id: 'folder', label: t('打开所在的文件夹…'), icon: 'folder', onClick: reveal },
    { kind: 'sep' },
    { id: 'refresh', label: t('刷新'), icon: 'refresh', onClick: () => void load() }
  ]

  return <div className="backup-panel" ref={panelRef}>
    {/* 扁平 icon+文字，无边框；右侧只有一个放大镜 */}
    <div className="backup-toolbar bk-nav">
      <button className="bk-tool" onClick={doRestore} disabled={!sel} title={t('还原备份')}>
        <Icon name="history" size={15} color={sel ? 'var(--accent-ink)' : 'currentColor'} /> {t('还原备份')}
      </button>
      <button className="bk-tool" onClick={onNewBackup} title={t('新建备份')}>
        <Icon name="plusCircle" size={15} color="var(--green)" /> {t('新建备份')}
      </button>
      <AsyncButton className="bk-tool" icon="minusCircle" iconSize={15} iconColor={sel ? 'var(--red)' : undefined} disabled={!sel} busyLabel={t('删除中…')} onClick={() => doDelete()} title={t('删除备份')}>{t('删除备份')}</AsyncButton>
      <AsyncButton className="bk-tool" icon="extract" iconSize={15} iconColor={sel ? 'var(--accent-ink)' : undefined} disabled={!sel} busy={busy} busyLabel={t('提取中…')} onClick={() => doExtract()} title={t('把备份里的 SQL 导成 .sql 文件')}>{t('提取 SQL')}</AsyncButton>
      <div style={{ flex: 1 }} />
      <button className={`bk-tool icon ${filterOpen ? 'on' : ''}`} onClick={() => setFilterOpen(v => !v)} title={t('筛选备份')}>
        <Icon name="search" size={15} />
      </button>
    </div>

    {filterOpen && <div className="bk-filter">
      <Icon name="search" size={13} color="var(--fg-3)" />
      <input className="bk-filter-input" autoFocus value={filter} placeholder={t('筛选备份…')}
        onChange={e => setFilter(e.target.value)}
        onKeyDown={e => { if (e.key === 'Escape') { setFilter(''); setFilterOpen(false) } }} />
      {filter && <button className="bk-filter-clear" onClick={() => setFilter('')} title={t('清空')}><Icon name="close" size={12} /></button>}
    </div>}

    <div className="backup-split">
      <div className="backup-main">
        <div className="backup-table">
          <div className="backup-table-head bk4">
            <span>{t('名')}</span>
            <span>{t('修改日期')}</span>
            <span style={{ textAlign: 'right' }}>{t('文件大小')}</span>
            <span>{t('注释')}</span>
          </div>
          <div className="backup-table-body"
            onContextMenu={e => { if ((e.target as HTMLElement).closest('.backup-row')) return; e.preventDefault(); setCtx({ x: e.clientX, y: e.clientY, target: 'blank' }) }}>
            {items.length === 0 && (
              <EmptyState icon="backup" title={t('暂无备份')}
                hint={t('该数据库还没有备份，可新建一个备份以便还原')}
                actionLabel={t('新建备份')} onAction={onNewBackup} />
            )}
            {items.length > 0 && shown.length === 0 && (
              <EmptyState compact icon="search" title={t('没有匹配的备份')}
                hint={t('换个关键词，或清除筛选查看全部备份')}
                actionLabel={t('清除筛选')} onAction={() => { setFilter(''); setFilterOpen(false) }} />
            )}
            {shown.map(f => <div key={f.name} className={`backup-row bk4 ${selected === f.name ? 'selected' : ''}`}
              onClick={() => setSelected(f.name)}
              onDoubleClick={doRestore}
              onContextMenu={e => { e.preventDefault(); e.stopPropagation(); setSelected(f.name); setCtx({ x: e.clientX, y: e.clientY, target: 'row' }) }}
              title={f.path}>
              <span className="backup-name" title={f.path}>
                <Icon name="backup" size={14} color={f.ext === 'nb3' ? 'var(--accent-ink)' : 'var(--fg-3)'} />
                {renaming?.name === f.name
                  ? <input className="bk-rename" autoFocus value={renaming.value}
                    onChange={e => setRenaming({ name: f.name, value: e.target.value })}
                    onClick={e => e.stopPropagation()}
                    onBlur={() => void commitRename()}
                    onKeyDown={e => {
                      if (e.key === 'Enter') { e.preventDefault(); void commitRename() }
                      if (e.key === 'Escape') { e.preventDefault(); setRenaming(null) }
                    }} />
                  : baseName(f.name)}
              </span>
              <span className="bk-date">{fmtDate(f.mtime)}</span>
              <span className="bk-size">{fmtSize(f.size)}</span>
              <span className="bk-comment" title={f.comment || ''}>{f.comment || '—'}</span>
            </div>)}
          </div>
        </div>
      </div>

      <div className="backup-info">
        {sel ? <>
          <div className="bk-info-head">
            <Icon name="backup" size={26} color="var(--accent-ink)" />
            <div className="bk-info-title">
              <div className="bk-info-name">{baseName(sel.name)}</div>
              <div className="bk-info-kind">{t('备份')}</div>
            </div>
          </div>
          <div className="bk-info-sub">
            <div><Icon name="database" size={12} color="var(--fg-3)" /> {conn?.name || connId}</div>
            <div><Icon name="table" size={12} color="var(--fg-3)" /> {db}</div>
          </div>
          <div className="bk-info-kv"><span className="k">{t('文件')}</span><span className="v mono" title={sel.path}>{sel.path}</span></div>
          <div className="bk-info-kv"><span className="k">{t('文件大小')}</span><span className="v">{fmtSize(sel.size)} ({sel.size.toLocaleString()})</span></div>
          <div className="bk-info-kv"><span className="k">{t('创建日期')}</span><span className="v">{fmtDate(sel.mtime)}</span></div>
          <div className="bk-info-kv"><span className="k">{t('修改日期')}</span><span className="v">{fmtDate(sel.mtime)}</span></div>
          <div className="bk-info-kv"><span className="k">{t('对象')}</span><span className="v">{sel.objectCount != null ? sel.objectCount : '—'}</span></div>
          <div className="bk-info-kv"><span className="k">{t('已处理记录')}</span><span className="v">{(sel.rows || 0).toLocaleString()}</span></div>
          <div className="bk-info-kv"><span className="k">{t('注释')}</span><span className="v">{sel.comment || '--'}</span></div>
        </> : <EmptyState compact icon="backup" title={t('未选择备份')}
            hint={t('在左侧选择一个备份，这里会显示文件与对象信息')} />}
      </div>
    </div>

    <div className="backup-foot">
      <span>{sel ? sel.path : ''}</span>
      <div style={{ flex: 1 }} />
      <span>{sel ? t('双击备份可还原 · 右键查看全部操作') : ''}</span>
    </div>

    {ctx && <ContextMenu x={ctx.x} y={ctx.y} items={ctx.target === 'row' ? rowMenu() : blankMenu()} onClose={() => setCtx(null)} />}
    {textDlg && <TextViewDialog title={textDlg.title} text={textDlg.text} onClose={() => setTextDlg(null)} />}
  </div>
}
