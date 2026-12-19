import React, { useRef, useState } from 'react'
import { ContextMenu, type ContextMenuItem } from './ContextMenu'
import { Icon } from './Icon'
import { useStore } from '../store/useStore'
import { useI18n } from '../i18n'
import type { AppSettings } from '@shared/types'

/** 导出格式（与导出向导一致；记住上次选择存 settings.exportFormat） */
export type AnyExportFormat = NonNullable<AppSettings['exportFormat']>

export const EXPORT_FORMAT_LABELS: Record<AnyExportFormat, string> = {
  xlsx: 'Excel 工作簿 (.xlsx)',
  csv: 'CSV (.csv)',
  json: 'JSON (.json)',
  xml: 'XML (.xml)',
  tsv: 'TSV (.tsv)',
  sql: 'SQL 插入语句 (.sql)',
  markdown: 'Markdown (.md)'
}

export const exportExt = (fmt: AnyExportFormat): string => (fmt === 'markdown' ? 'md' : fmt)

/** 上次选择的导出格式（不在可选范围内时回落第一个） */
export function lastExportFormat(formats: AnyExportFormat[]): AnyExportFormat {
  const saved = useStore.getState().settings.exportFormat
  return saved && formats.includes(saved) ? saved : formats[0]
}

/** 记住本次选择，下次导出按钮/向导默认选中它 */
export function rememberExportFormat(fmt: AnyExportFormat): void {
  const s = { ...useStore.getState().settings, exportFormat: fmt }
  useStore.getState().setSettings(s)
  void window.api.app.saveSettings(s)
}

/**
 * 带格式选择下拉的导出按钮：点开先选格式（勾选上次选择），再进保存框。
 * 旧按钮直达保存框默认 xlsx，格式意图不明确时易误存。
 */
export function ExportFormatButton({ className, disabled, busy, title, formats, onPick }: {
  className?: string
  disabled?: boolean
  /** 导出进行中：spinner + 导出中…，防重复点击（UX-20） */
  busy?: boolean
  title?: string
  formats: AnyExportFormat[]
  onPick: (fmt: AnyExportFormat) => void
}) {
  const { t } = useI18n()
  const btnRef = useRef<HTMLButtonElement>(null)
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null)
  const last = lastExportFormat(formats)
  const items: ContextMenuItem[] = formats.map(fmt => ({
    id: `export.${fmt}`,
    label: t(EXPORT_FORMAT_LABELS[fmt]),
    checked: fmt === last,
    onClick: () => { rememberExportFormat(fmt); onPick(fmt) }
  }))
  return <>
    <button ref={btnRef} className={`${className || ''}${menu ? ' open' : ''}`} disabled={disabled || busy}
      aria-busy={busy || undefined}
      title={busy ? t('导出中…') : title || t('导出（先选择格式）')} aria-haspopup="menu" aria-expanded={!!menu}
      onClick={() => {
        if (menu) { setMenu(null); return }
        const r = btnRef.current?.getBoundingClientRect()
        if (r) setMenu({ x: r.left, y: r.bottom + 4 })
      }}>
      {busy
        ? <><span className="spinner" aria-hidden /> {t('导出中…')}</>
        : <><Icon name="download" size={13} /> {t('导出')}
          <span className="tb-dd"><Icon name="chevronDown" size={14} strokeWidth={2.4} /></span></>}
    </button>
    {menu && <ContextMenu x={menu.x} y={menu.y} items={items} anchorRef={btnRef} onClose={() => setMenu(null)} />}
  </>
}
