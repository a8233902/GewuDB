import React, { useState } from 'react'
import { Icon } from './Icon'
import { useI18n } from '../i18n'
import { EmptyState } from './EmptyState'

/**
 * 文档树视图：把一行（尤其 MongoDB 嵌套文档）展开成可折叠的层级，
 * 数据查看器的「树视图」。
 */
function Node({ name, value, depth }: { name: string; value: any; depth: number }) {
  const [open, setOpen] = useState(depth < 2)
  const isObj = value && typeof value === 'object'
  const isArr = Array.isArray(value)

  if (!isObj) {
    const text = value === null || value === undefined ? 'null' : typeof value === 'string' ? `"${value}"` : String(value)
    return <div className="jt-row" style={{ paddingLeft: depth * 14 }}>
      <span className="jt-key">{name}</span>
      <span className="jt-sep">:</span>
      <span className={`jt-val ${value === null || value === undefined ? 'null' : typeof value === 'number' ? 'num' : typeof value === 'boolean' ? 'bool' : 'str'}`}>{text}</span>
    </div>
  }

  const entries = isArr ? value.map((v: any, i: number) => [String(i), v]) : Object.entries(value)
  return <div className="jt-node">
    <div className="jt-row" style={{ paddingLeft: depth * 14 }} onClick={() => setOpen(v => !v)}>
      <span className="jt-caret">{open ? '▾' : '▸'}</span>
      <span className="jt-key">{name}</span>
      <span className="jt-sep">:</span>
      <span className="jt-type">{isArr ? `[${entries.length}]` : `{${entries.length}}`}</span>
    </div>
    {open && entries.map(([k, v]: any) => <Node key={k} name={k} value={v} depth={depth + 1} />)}
  </div>
}

export function DocTreeView({ rows }: { rows: Record<string, any>[] }) {
  const { t } = useI18n()
  const [expanded, setExpanded] = useState<number[]>([0])
  if (!rows.length) return <EmptyState icon="collection" title={t('暂无数据')} hint={t('当前筛选没有返回文档，可清除筛选或换个条件重试')} />
  return <div className="doc-tree">
    {rows.map((doc, i) => {
      const isOpen = expanded.includes(i)
      const id = doc._id != null ? String(typeof doc._id === 'object' ? JSON.stringify(doc._id) : doc._id) : String(i + 1)
      return <div className="dt-doc" key={i}>
        <div className="dt-dochead" onClick={() => setExpanded(list => isOpen ? list.filter(x => x !== i) : [...list, i])}>
          <span className="jt-caret">{isOpen ? '▾' : '▸'}</span>
          <Icon name="collection" size={12} color="var(--accent-ink)" />
          <span className="dt-id">{id}</span>
          <span className="dt-keys" title={Object.keys(doc).filter(k => k !== '_id').join(', ')}>{Object.keys(doc).filter(k => k !== '_id').slice(0, 5).join(', ')}</span>
        </div>
        {isOpen && Object.entries(doc).map(([k, v]) => <Node key={k} name={k} value={v} depth={2} />)}
      </div>
    })}
  </div>
}
