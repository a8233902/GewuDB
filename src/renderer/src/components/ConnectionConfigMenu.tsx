import React, { useState } from 'react'
import { Icon } from './Icon'
import { useStore } from '../store/useStore'
import { useShallow } from 'zustand/react/shallow'
import { useI18n } from '../i18n'
import { useEscClose } from '../utils/useEscClose'
import { ConnectionExportDialog } from './ConnectionExportDialog'
import { parseNavicatNcx, parseGewudbExport, serializeConnections } from '../connectionTransfer'
import type { ConnectionConfig } from '@shared/types'

/**
 * 顶部栏「连接配置」下拉：新建连接合并进来，另含导入/导出连接配置。
 * 原位于侧栏第二行，现移到原「新建连接」按钮位置，侧栏不再重复入口。
 */
export function ConnectionConfigMenu({ onNewConnection }: { onNewConnection: () => void }) {
  const { toast, setConnections } = useStore(useShallow(s => ({ toast: s.toast, setConnections: s.setConnections })))
  const { t, m } = useI18n()
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null)
  useEscClose(() => setMenu(null), !!menu)
  /** 导出连接：先弹连接勾选 */
  const [exportPick, setExportPick] = useState<ConnectionConfig[] | null>(null)

  /** 导入连接 */
  const importConnections = async (source: 'navicat' | 'gewudb' = 'gewudb') => {
    setMenu(null)
    try {
      const path = await window.api.file.openPath(
        source === 'navicat'
          ? [{ name: t('Navicat 连接导出（.ncx）'), extensions: ['ncx'] }]
          : [{ name: 'GewuDB 连接（.json）', extensions: ['json'] }]
      )
      if (!path) return
      const text = await window.api.file.readText(path)
      if (!text) { toast(t('读取文件失败'), 'err'); return }
      const r = source === 'navicat' ? await parseNavicatNcx(text) : parseGewudbExport(text)
      if (!r.connections.length) { toast(t('文件里没有可导入的连接'), 'err'); return }
      const exist = await window.api.connections.list()
      const key = (c: { name: string; host: string; port: number }) => `${c.name} ${c.host} ${c.port}`
      const known = new Set(exist.map(key))
      let added = 0, dup = 0
      for (const c of r.connections) {
        if (known.has(key(c))) { dup++; continue }
        await window.api.connections.save(c)
        known.add(key(c))
        added++
      }
      setConnections(await window.api.connections.list())
      const parts = [t('已导入 {n} 个连接', { n: added })]
      if (dup) parts.push(t('跳过 {n} 个重复', { n: dup }))
      if (r.skipped) parts.push(t('跳过 {n} 个不支持的类型', { n: r.skipped }))
      toast(parts.join(t('，')), added ? 'ok' : 'info', (dup || r.skipped) ? { important: true } : undefined)
    } catch (e: any) {
      toast(m(e?.message) || t('导入失败'), 'err')
    }
  }

  /** 导出连接（第一步）：先让用户勾选要导出的连接 */
  const exportConnections = async () => {
    setMenu(null)
    try {
      const list = await window.api.connections.list()
      if (!list.length) { toast(t('还没有可导出的连接'), 'err'); return }
      setExportPick(list)
    } catch (e: any) {
      toast(m(e?.message) || t('导出失败'), 'err')
    }
  }

  /** 导出连接（第二步）：按勾选结果写文件（GewuDB 自有 JSON 格式，含密码） */
  const doExportConnections = async (ids: string[]) => {
    const all = exportPick || []
    const picked = all.filter(c => ids.includes(c.id))
    setExportPick(null)
    if (!picked.length) return
    try {
      const d = new Date()
      const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`
      const path = await window.api.file.savePath(`gewudb-connections-${stamp}.json`, [{ name: t('GewuDB 连接'), extensions: ['json'] }])
      if (!path) return
      // 列表里只有掩码，导出瞬间向主进程取真实凭证
      const full = await window.api.connections.secrets(picked.map(c => c.id))
      const r = await window.api.file.writeText(path, serializeConnections(full.length ? full : picked))
      if (!r.ok) { toast(r.message, 'err'); return }
      toast(t('已导出 {n} 个连接（含密码，请妥善保管）', { n: picked.length }), 'ok', { important: true })
    } catch (e: any) {
      toast(m(e?.message) || t('导出失败'), 'err')
    }
  }

  return <>
    <button type="button" className={`tb-btn ${menu ? 'active' : ''}`}
      title={t('连接配置')} aria-label={t('连接配置')} aria-haspopup="menu" aria-expanded={!!menu}
      onClick={e => {
        const r = (e.currentTarget as HTMLElement).getBoundingClientRect()
        setMenu(prev => prev ? null : { x: r.left, y: r.bottom + 4 })
      }}>
      <Icon name="database" size={14} /><span>{t('连接配置')}</span>
      <Icon name="chevronDown" size={13} />
    </button>
    {menu && <>
      <div className="sb-menu-backdrop" onMouseDown={() => setMenu(null)} onContextMenu={e => { e.preventDefault(); setMenu(null) }} />
      <div className="sb-menu" role="menu" style={{ left: menu.x, top: menu.y }}>
        <button role="menuitem" className="sb-menu-item" onClick={() => { setMenu(null); onNewConnection() }}>
          <Icon name="plus" size={14} /><span>{t('新建连接')}</span>
        </button>
        <div className="sb-menu-sep" />
        <button role="menuitem" className="sb-menu-item" onClick={() => void importConnections('navicat')}>
          <Icon name="download" size={14} /><span>{t('导入连接（Navicat NCX）')}</span>
        </button>
        <button role="menuitem" className="sb-menu-item" onClick={() => void importConnections('gewudb')}>
          <Icon name="download" size={14} /><span>{t('导入连接（GewuDB 配置）')}</span>
        </button>
        <div className="sb-menu-sep" />
        <button role="menuitem" className="sb-menu-item" onClick={() => void exportConnections()}>
          <Icon name="upload" size={14} /><span>{t('导出连接配置')}</span>
        </button>
      </div>
    </>}
    {exportPick && <ConnectionExportDialog connections={exportPick}
      onClose={() => setExportPick(null)}
      onConfirm={ids => void doExportConnections(ids)} />}
  </>
}
