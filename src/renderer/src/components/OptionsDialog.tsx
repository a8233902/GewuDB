import React, { useEffect, useState } from 'react'
import { Icon } from './Icon'
import { useStore } from '../store/useStore'
import { useShallow } from 'zustand/react/shallow'
import { useI18n } from '../i18n'
import { useEscClose } from '../utils/useEscClose'
import { applyAppearance, NAVICAT_EDITOR_COLORS, NAVICAT_EDITOR_FONT, NAVICAT_EDITOR_FONT_SIZE } from '../appearance'
import { SHORTCUT_DEFS, SHORTCUT_GROUPS, DEFAULT_SHORTCUTS, resolveShortcuts, comboFromEvent, comboLabel, findConflicts } from '../shortcuts'
import { confirmAction } from './ConfirmDialog'
import { isDirty } from '../utils/dirty'
import { normalizeUiScale } from '@shared/uxLayout'
import type { AppSettings, StorageInfo, StorageKind } from '@shared/types'
import { AboutPanel } from './AboutPanel'

type Section = 'general' | 'editor' | 'data' | 'storage' | 'shortcuts' | 'about'

/** 配色主题：与 styles.css 的 data-palette 一一对应
 *  desc 说明「主色 + 底色倾向」，不点开也能知道这套配色是什么 */
const PALETTES: Array<{ id: NonNullable<AppSettings['palette']>; label: string; preview: string; desc: string }> = [
  { id: 'pearl', label: '珍珠', preview: '#7ea6d8', desc: '冷调淡蓝底' },
  { id: 'mist', label: '雾蓝', preview: '#5b9bd5', desc: '蓝灰底' },
  { id: 'graphite', label: '石墨', preview: '#aeb5c0', desc: '中性灰底' },
  { id: 'cobalt', label: '钴蓝', preview: '#89addf', desc: '深蓝灰底' },
  { id: 'sage', label: '鼠尾草', preview: '#8ab8a9', desc: '绿灰底' },
  { id: 'amber', label: '琥珀', preview: '#d5a94b', desc: '暖褐底' },
  { id: 'blush', label: '玫粉', preview: '#e2a0b8', desc: '粉灰底' },
  { id: 'vscode', label: 'VS Code', preview: '#007acc', desc: 'VS Code 同款' },
  { id: 'idea', label: 'IntelliJ IDEA', preview: '#6a87c5', desc: 'IDEA 冷灰底' },
  { id: 'xcode', label: 'Xcode', preview: '#0a84ff', desc: '素白/浅灰底' },
  { id: 'jetbrains', label: 'JetBrains', preview: '#7b61ff', desc: '深蓝紫底' },
  { id: 'cursor', label: 'Cursor', preview: '#6ba4ff', desc: '蓝黑底' },
  { id: 'claude', label: 'Claude', preview: '#d28a5f', desc: '暖米色底' }
]

/** 强调色：与 styles.css 的 data-accent 一一对应（只影响按钮/选中/链接，不动背景） */
const ACCENTS: Array<{ id: NonNullable<AppSettings['accent']>; label: string; color: string }> = [
  { id: 'blue', label: '蓝色', color: '#4a90e2' },
  { id: 'violet', label: '紫色', color: '#8b5cf6' },
  { id: 'teal', label: '青色', color: '#14b8a6' },
  { id: 'green', label: '绿色', color: '#34d399' },
  { id: 'amber', label: '琥珀', color: '#eab308' },
  { id: 'rose', label: '玫红', color: '#f43f5e' }
]

/** 界面字体：值直接写进 CSS 的 --sans（空串 = 系统默认栈） */
const FONTS: Array<{ id: string; label: string }> = [
  { id: '', label: '系统默认' },
  { id: '"Microsoft YaHei"', label: '微软雅黑' },
  { id: '"PingFang SC"', label: '苹方 PingFang SC' },
  { id: '"Source Han Sans SC"', label: '思源黑体' },
  { id: '"HarmonyOS Sans SC"', label: 'HarmonyOS Sans' },
  { id: '"Noto Sans SC"', label: 'Noto Sans SC' },
  { id: '"DengXian"', label: '等线 DengXian' },
  { id: '"SimHei"', label: '黑体 SimHei' },
  { id: '"SimSun"', label: '宋体 SimSun' },
  { id: '"KaiTi"', label: '楷体 KaiTi' },
  { id: '"FangSong"', label: '仿宋 FangSong' },
  { id: '"Inter"', label: 'Inter' },
  { id: '"Segoe UI"', label: 'Segoe UI' },
  { id: '"Arial"', label: 'Arial' },
  { id: '"JetBrains Mono"', label: 'JetBrains Mono' },
  { id: '"Cascadia Code"', label: 'Cascadia Code' },
  { id: '"Consolas"', label: 'Consolas' }
]
/** 字体显示名：自定义 CSS 栈去掉引号 */
const fontName = (id: string) => (id ? id.replace(/["']/g, '') : '系统默认')

/** 「编辑器字体」下拉候选 */
const EDITOR_FONTS = [
  '"Consolas"', '"Courier New"', '"JetBrains Mono"', '"Cascadia Code"',
  '"Fira Code"', '"Source Code Pro"', '"SFMono-Regular"', 'monospace'
]
const EDITOR_SIZES = [10, 11, 12, 12.5, 13, 13.5, 14, 16, 18, 20, 24]

/** 快捷键设置：可按名称/组合键搜索，点组合键进入录入态，Esc 取消，Delete 取消绑定 */
function ShortcutSettings({ value, onChange }: { value?: Record<string, string>; onChange: (v: Record<string, string>) => void }) {
  const { t } = useI18n()
  const map = resolveShortcuts(value)
  const conflicts = findConflicts(map)
  const [recording, setRecording] = useState<string | null>(null)
  const [q, setQ] = useState('')

  const commit = (id: string, combo: string) => {
    const next = { ...(value || {}) }
    if (combo === (DEFAULT_SHORTCUTS[id] || '')) delete next[id]
    else next[id] = combo
    onChange(next)
  }

  useEffect(() => {
    if (!recording) return
    const onKey = (e: KeyboardEvent) => {
      // 录入态吞掉按键，避免触发真正的命令（菜单/编辑器/Esc 关闭面板）
      e.preventDefault()
      e.stopImmediatePropagation()
      if (e.key === 'Escape') { setRecording(null); return }
      if (e.key === 'Backspace' || e.key === 'Delete') { commit(recording, ''); setRecording(null); return }
      const combo = comboFromEvent(e)
      if (!combo) return
      commit(recording, combo)
      setRecording(null)
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [recording, value])

  const kw = q.trim().toLowerCase()
  const list = SHORTCUT_DEFS.filter(d => !kw
    || t(d.label).toLowerCase().includes(kw)
    || comboLabel(map[d.id] || '').toLowerCase().includes(kw))

  return <div className="sc-panel">
    <div className="sc-bar">
      <div className="sc-search">
        <Icon name="search" size={12} color="var(--fg-3)" />
        <input value={q} onChange={e => setQ(e.target.value)} placeholder={t('搜索命令或快捷键…')} />
      </div>
      <div style={{ flex: 1 }} />
      <button className="btn" onClick={() => { onChange({}); setRecording(null) }}>{t('全部恢复默认')}</button>
    </div>
    <div className="hint-line" style={{ margin: '0 0 8px' }}>
      {t('点击右侧组合键后按下新的按键即可改绑；Esc 取消，Delete 取消绑定。')}
    </div>

    {SHORTCUT_GROUPS.map(g => {
      const rows = list.filter(d => d.group === g.id)
      if (!rows.length) return null
      return <div className="sc-group" key={g.id}>
        <div className="sc-group-title">{t(g.label)}<span className="sc-count">{rows.length}</span></div>
        {rows.map(d => {
          const combo = map[d.id] || ''
          const modified = (value || {})[d.id] !== undefined
          const conflict = !!conflicts[d.id]
          return <div className="sc-row" key={d.id}>
            <span className="sc-label">{t(d.label)}</span>
            {conflict && <span className="sc-warn" title={t('与其它命令的快捷键冲突')}><Icon name="warning" size={11} /> {t('冲突')}</span>}
            <button type="button" className={`sc-chip ${recording === d.id ? 'rec' : ''} ${conflict ? 'conflict' : ''}`}
              onClick={() => setRecording(recording === d.id ? null : d.id)}>
              {recording === d.id ? t('请按下新的组合键…') : (combo ? comboLabel(combo) : t('未绑定'))}
            </button>
            <button type="button" className="sc-reset" title={t('恢复默认')} disabled={!modified}
              onClick={() => commit(d.id, DEFAULT_SHORTCUTS[d.id] || '')}><Icon name="refresh" size={12} /></button>
          </div>
        })}
      </div>
    })}
    {!list.length && <div className="sc-empty">{t('没有匹配的快捷键')}</div>}
  </div>
}

/** 工具 → 选项：语言、主题及全部偏好设置 */
export function OptionsDialog({ onClose }: { onClose: () => void }) {
  const { settings, setSettings, toast } = useStore(useShallow(s => ({ settings: s.settings, setSettings: s.setSettings, toast: s.toast })))
  const { t } = useI18n()
  const [section, setSection] = useState<Section>('general')
  // 菜单「关于 GewuDB」把设置面板切到关于页（避免与旧独立弹窗两套并存）
  useEffect(() => {
    const go = () => setSection('about')
    window.addEventListener('gewudb:open-about', go)
    return () => window.removeEventListener('gewudb:open-about', go)
  }, [])

  /* —— 存储位置：日志 / 备份 / 导出 SQL / 配置统一一个可指定的根目录 —— */
  const [storage, setStorage] = useState<StorageInfo | null>(null)
  const [pickedRoot, setPickedRoot] = useState<string | null>(null)
  const [copyOld, setCopyOld] = useState(true)
  const [applying, setApplying] = useState(false)
  const [needRestart, setNeedRestart] = useState(false)

  const refreshStore = React.useCallback(() => {
    void window.api.app.storage().then(setStorage).catch(() => setStorage(null))
  }, [])
  useEffect(() => { if (section === 'storage') refreshStore() }, [section, refreshStore])

  const fmtSize = (n: number) => {
    if (!n) return '0 B'
    const u = ['B', 'KB', 'MB', 'GB', 'TB']
    let i = 0, v = n
    while (v >= 1024 && i < u.length - 1) { v /= 1024; i++ }
    return `${v.toFixed(v >= 100 || i === 0 ? 0 : 1)} ${u[i]}`
  }
  const pickRoot = async () => {
    const dir = await window.api.app.chooseDataRoot()
    if (dir) setPickedRoot(dir)
  }
  /** 「恢复默认位置」写的是空指针，会让数据目录回退默认位置，且当前目录里的
   *  连接/备份/日志不会自动搬回去，所以动手前先确认。 */
  const resetRoot = async () => {
    const ans = await confirmAction({
      title: t('恢复默认位置'),
      message: t('数据目录将改回默认位置，应用会立即重启。'),
      detail: t('默认位置里的数据不会被删除；但当前目录里的连接、备份、日志不会自动搬回去，需要手动复制。'),
      tone: 'warning',
      buttons: [
        { id: 'cancel', label: t('取消') },
        { id: 'ok', label: t('恢复并重启'), variant: 'primary' }
      ],
      cancelId: 'cancel'
    })
    if (ans !== 'ok') return
    await applyRoot(null, true)
  }
  /** 保存数据根目录。
   *  @param restart 保存后是否立刻重启进程。数据目录的变更在主进程里只改了指针文件，
   *  已经打开的适配器/日志句柄仍指向旧目录，**不重启就是假的生效**——所以「应用并重启」
   *  必须真的重启。 */
  const applyRoot = async (dir: string | null, restart = false) => {
    setApplying(true)
    try {
      const r = await window.api.app.applyDataRoot(dir, !!dir && copyOld)
      if (!r.ok) { toast(r.message || t('设置失败'), 'err'); return }
      const extra = dir && copyOld ? t('，已复制 {n} 项', { n: r.copied }) : ''

      if (restart) {
        // 重启走 app.exit()，不经过 before-quit 的未保存询问，这里必须先替用户把住关
        const promptNew = useStore.getState().settings.promptSaveNewQuery === true
        const dirty = useStore.getState().tabs.filter(t => isDirty(t, promptNew))
        if (dirty.length) {
          const ans = await confirmAction({
            title: t('确认'),
            message: t('有 {n} 个查询还没保存，重启应用会丢掉这些内容。', { n: dirty.length }),
            detail: t('建议点「取消」，先保存这些查询，再回来点「应用并重启」。'),
            tone: 'warning',
            buttons: [
              { id: 'cancel', label: t('取消') },
              { id: 'ok', label: t('继续重启'), variant: 'primary', enter: true }
            ],
            cancelId: 'cancel'
          })
          if (ans !== 'ok') {
            // 目录已经保存了，只是暂不重启：转成「需要重启」提示，别让用户以为没生效
            setPickedRoot(null)
            setNeedRestart(true)
            toast(`${t('已保存')}${extra}${t('，重启后生效')}`, 'ok', { important: true })
            refreshStore()
            return
          }
        }
        setPickedRoot(null)
        setNeedRestart(false)
        toast(`${t('已保存')}${extra}${t('，正在重启…')}`, 'ok', { important: true })
        // 留一拍让提示先渲染出来，再退出进程（重启后目录才会真正切换）
        setTimeout(() => {
          void window.api.app.relaunch().then(r => {
            if (r && r.ok === false) toast(t('重启失败，请手动关闭应用再打开'), 'err')
          })
        }, 400)
      } else {
        setPickedRoot(null)
        setNeedRestart(true)
        toast(`${t('已保存')}${extra}${t('，重启后生效')}`, 'ok', { important: true })
        refreshStore()
      }
    } finally { setApplying(false) }
  }

  // 关闭键走统一 hook（快捷键表 closeDialog，默认 Esc；录入态自动让行）
  useEscClose(onClose)

  const update = (patch: Partial<AppSettings>) => {
    // 取 store 里的最新值：连续快速点击时不会用旧闭包互相覆盖
    const s = { ...useStore.getState().settings, ...patch }
    setSettings(s)
    void window.api.app.saveSettings(s)
    // 外观类字段立即落到 <html> 上，无需重启
    applyAppearance(s)
  }

  /** 外观恢复默认（只重置外观相关字段，不动语言/数据/备份等偏好） */
  const resetAppearance = () => {
    update({
      theme: 'dark', palette: 'pearl', accent: 'auto', uiFont: '', radius: 'default', density: 'default',
      uiScale: 1, fontSmoothing: true, selectStyle: 'soft', colorTabs: false, motion: true
    })
    toast(t('已恢复默认外观'), 'ok')
  }

  /** 编辑器设置恢复默认值 */
  const resetEditor = () => {
    update({
      editorLineNumbers: true, editorBracketMatch: true,
      editorSyntaxHighlight: true, editorSyntaxMaxMB: 10, editorWordWrap: true, editorTabSize: 2,
      editorFontFamily: NAVICAT_EDITOR_FONT, editorFontSize: NAVICAT_EDITOR_FONT_SIZE,
      editorColors: { ...NAVICAT_EDITOR_COLORS }
    })
    toast(t('已恢复编辑器默认设置'), 'ok')
  }

  const sections: Array<{ id: Section; label: string; icon: string }> = [
    { id: 'general', label: t('常规'), icon: 'settings' },
    { id: 'editor', label: t('编辑器'), icon: 'edit' },
    { id: 'data', label: t('数据'), icon: 'database' },
    { id: 'storage', label: t('存储'), icon: 'folder' },
    { id: 'shortcuts', label: t('快捷键'), icon: 'keyboard' },
    { id: 'about', label: t('关于我们'), icon: 'info' }
  ]

  /** 开关：风格胶囊 switch */
  const Switch = ({ on, onChange }: { on: boolean; onChange: (v: boolean) => void }) => (
    <button type="button" className={`switch ${on ? 'on' : ''}`} role="switch" aria-checked={on}
      onClick={() => onChange(!on)}><span className="knob" /></button>
  )

  /** 配色主题下拉（色点预览 + 名称 + 选中勾；每项补一行「主色 + 底色倾向」） */
  const PaletteSelect = ({ value, onChange }: { value: string; onChange: (v: string) => void }) => {
    const [open, setOpen] = useState(false)
    const cur = PALETTES.find(p => p.id === value) || PALETTES[0]
    return <div className="pal-wrap">
      <button type="button" className="pal-select" onClick={() => setOpen(v => !v)} title={`${cur.label} · ${cur.desc} · ${cur.preview}`}>
        <i className="pal-dot" style={{ backgroundColor: cur.preview }} />
        <span className="pal-name" title={t(cur.label)}>{t(cur.label)}</span>
        <span className="pal-desc">{t(cur.desc)}</span>
        <Icon name="chevron" size={12} color="var(--fg-3)" style={{ transform: 'rotate(90deg)' }} />
      </button>
      {open && <>
        <div className="pal-backdrop" onClick={() => setOpen(false)} />
        <div className="pal-menu">
          {PALETTES.map(p => <div key={p.id} className={`pal-item ${p.id === cur.id ? 'active' : ''}`}
            onClick={() => { onChange(p.id); setOpen(false) }}>
            <i className="pal-dot" style={{ backgroundColor: p.preview }} />
            <span className="pal-text">
              <span className="pal-name" title={t(p.label)}>{t(p.label)}</span>
              <span className="pal-desc">{p.preview} · {t(p.desc)}</span>
            </span>
            {p.id === cur.id && <Icon name="check" size={12} color="var(--accent-ink)" />}
          </div>)}
        </div>
      </>}
    </div>
  }

  /** 界面字体选择器（可搜索、每项用自己的字体渲染、悬停即预览整个界面） */
  const FontPicker = ({ value, onChange }: { value: string; onChange: (v: string) => void }) => {
    const [open, setOpen] = useState(false)
    const [q, setQ] = useState('')
    const kw = q.trim().toLowerCase()
    const list = FONTS.filter(f => !kw || f.label.toLowerCase().includes(kw) || fontName(f.id).toLowerCase().includes(kw))
    /** 悬停预览：把字体临时写到 <html> 上；关闭时按已保存的设置还原 */
    const preview = (id: string) => applyAppearance({ ...useStore.getState().settings, uiFont: id })
    const close = (keep = false) => {
      setOpen(false)
      setQ('')
      if (!keep) applyAppearance(useStore.getState().settings)
    }
    return <div className="font-wrap">
      <button type="button" className="font-trigger" onClick={() => setOpen(v => !v)}>
        <span className="ft-label" title={t(fontName(value))} style={{ fontFamily: value || undefined }}>{t(fontName(value))}</span>
        <Icon name="chevron" size={12} color="var(--fg-3)" style={{ transform: 'rotate(90deg)' }} />
      </button>
      {open && <>
        <div className="pal-backdrop" onClick={() => close()} />
        <div className="font-menu">
          <div className="font-search">
            <Icon name="search" size={12} color="var(--fg-3)" />
            <input autoFocus value={q} onChange={e => setQ(e.target.value)} placeholder={t('搜索字体…')} />
          </div>
          <div className="font-list">
            {list.map(f => <div key={f.id || 'sys'} className={`font-item ${f.id === value ? 'active' : ''}`}
              style={{ fontFamily: f.id || undefined }}
              onMouseEnter={() => preview(f.id)}
              onClick={() => { onChange(f.id); close(true) }}>
              <span className="fi-name" title={t(f.label)}>{t(f.label)}</span>
              <span className="fi-sample">Aa 数据库</span>
              {f.id === value && <Icon name="check" size={12} color="var(--accent-ink)" />}
            </div>)}
            {!list.length && <div className="font-empty">{t('没有匹配的字体')}</div>}
          </div>
        </div>
      </>}
    </div>
  }

  // 点弹窗外部不关闭：设置面板只认自己的关闭入口（× / 完成 / Esc），避免误触丢设置
  return <div className="overlay">
    <div className="modal options-modal">
      <div className="modal-head"><Icon name="settings" size={17} color="var(--accent-ink)" /> {t('选项')}<div className="spacer" /><button type="button" className="btn ghost icon" title={t('关闭')} aria-label={t('关闭')} onClick={onClose}><Icon name="close" size={16} /></button></div>
      <div className="options-layout">
        <nav className="opt-nav">
          {sections.map(s => <button key={s.id} className={`opt-nav-item ${section === s.id ? 'active' : ''}`} onClick={() => setSection(s.id)}>
            <Icon name={s.icon as any} size={14} /> {s.label}
          </button>)}
        </nav>
        <div className="opt-body">
          {section === 'general' && <>
            {/* —— 外观（原「外观」页并入常规页） —— */}
            {/* 布局对齐 「外观」页：行1 语言/配色主题/缩放；行2 平滑/界面字体/动效；行3 主题/圆角 */}
            <div className="opt-grid three">
              <div className="opt-cell">
                <label className="opt-label">{t('界面语言')}</label>
                <select className="select" value={settings.language} onChange={e => update({ language: e.target.value as 'zh' | 'en' })}>
                  <option value="zh">简体中文</option>
                  <option value="en">English</option>
                </select>
              </div>
              <div className="opt-cell">
                <label className="opt-label">{t('配色主题')}</label>
                {/* 切配色时清掉自定义 SQL 六色，否则内联的旧颜色会盖住新配色，
                    出现「界面是亮色、编辑器还是黑底」的割裂感 */}
                <PaletteSelect value={settings.palette || 'pearl'} onChange={v => update({ palette: v as AppSettings['palette'], editorColors: {} })} />
                <div className="opt-cell-hint">{t('深浅两版底色随「主题」切换')}</div>
              </div>
              <div className="opt-cell">
                <label className="opt-label">{t('界面缩放')}</label>
                {/* UX-38：缩放只给 100/125/150，旧 90/110 就近归档显示 */}
                <select className="select" value={String(normalizeUiScale(settings.uiScale))} onChange={e => update({ uiScale: Number(e.target.value) })}>
                  <option value="1">100%</option>
                  <option value="1.25">125%</option>
                  <option value="1.5">150%</option>
                </select>
              </div>
            </div>

            <div className="opt-grid three" style={{ marginTop: 12 }}>
              <div className="opt-cell">
                <label className="opt-label">{t('字体平滑')}</label>
                <div className="opt-inline">
                  <Switch on={settings.fontSmoothing !== false} onChange={v => update({ fontSmoothing: v })} />
                  <span className="opt-inline-text">{settings.fontSmoothing !== false ? t('已开启') : t('已关闭')}</span>
                </div>
              </div>
              <div className="opt-cell">
                <label className="opt-label">{t('界面字体')}</label>
                <FontPicker value={settings.uiFont || ''} onChange={v => update({ uiFont: v })} />
              </div>
              <div className="opt-cell">
                <label className="opt-label">{t('界面动效')}</label>
                <div className="opt-inline">
                  <Switch on={settings.motion !== false} onChange={v => update({ motion: v })} />
                  <span className="opt-inline-text">{settings.motion !== false ? t('已开启') : t('已关闭')}</span>
                </div>
              </div>
            </div>
            {/* 字体样例：悬停字体列表时整段文字会实时跟着变（即时预览） */}
            <div className="font-preview">{t('字体预览：数据库 表 视图 函数 索引 · 0123456789 · AaBbCc')}</div>

            <div className="opt-grid two" style={{ marginTop: 12 }}>
              <div className="opt-cell">
                <label className="opt-label">{t('主题')}</label>
                {/* 同款三段式：亮色 / 暗色 / 跟随系统（带图标） */}
                <div className="opt-seg fill">
                  {([
                    ['light', t('亮色'), 'sun'], ['dark', t('暗色'), 'moon'], ['system', t('跟随系统'), 'monitor']
                  ] as Array<[AppSettings['theme'], string, string]>).map(([id, label, icon]) => (
                    <button key={id} className={`seg-btn ${(settings.theme || 'dark') === id ? 'active' : ''}`}
                      onClick={() => update({ theme: id })}><Icon name={icon} size={13} /> {label}</button>
                  ))}
                </div>
              </div>
              <div className="opt-cell">
                <label className="opt-label">{t('圆角样式')}</label>
                <div className="opt-seg fill">
                  {([
                    ['compact', t('无圆角')], ['default', t('小圆角')], ['large', t('大圆角')]
                  ] as Array<[AppSettings['radius'], string]>).map(([id, label]) => (
                    <button key={id} className={`seg-btn ${(settings.radius || 'default') === id ? 'active' : ''}`}
                      onClick={() => update({ radius: id })}>{label}</button>
                  ))}
                </div>
              </div>
            </div>

            <div className="opt-cell" style={{ marginTop: 12 }}>
              <label className="opt-label">{t('强调色')}</label>
              {/*强调色只影响按钮/选中/链接这一层，不动背景；「跟随配色」= 用配色自带主色 */}
              <div className="accent-row">
                <button className={`accent-dot auto ${(settings.accent || 'auto') === 'auto' ? 'on' : ''}`}
                  title={t('跟随配色')} onClick={() => update({ accent: 'auto' })}>
                  <Icon name="palette" size={12} />
                </button>
                {ACCENTS.map(a => (
                  <button key={a.id} className={`accent-dot ${(settings.accent || 'auto') === a.id ? 'on' : ''}`}
                    style={{ background: a.color }} title={t(a.label)} onClick={() => update({ accent: a.id })} />
                ))}
                <span className="opt-inline-text" style={{ marginLeft: 6 }}>
                  {(settings.accent || 'auto') === 'auto'
                    ? t('跟随配色')
                    : t(ACCENTS.find(a => a.id === (settings.accent || 'auto'))?.label || '蓝色')}
                </span>
              </div>
            </div>

            <div className="opt-sec-title">{t('界面密度')}</div>
            <div className="choice-grid three">
              {([
                ['compact', t('紧凑'), t('行高 23px，一屏显示更多内容')],
                ['default', t('标准'), t('行高 27px，日常使用的默认值')],
                ['comfortable', t('舒适'), t('行高 32px，点击更宽松')]
              ] as Array<[AppSettings['density'], string, string]>).map(([id, label, desc]) => (
                <button key={id} className={`choice-card ${(settings.density || 'default') === id ? 'active' : ''}`} onClick={() => update({ density: id })}>
                  <div className="choice-title">{label}</div>
                  <div className="choice-desc">{desc}</div>
                </button>
              ))}
            </div>

            <div className="opt-sec-title">{t('列表选中样式')}</div>
            <div className="choice-grid two">
              <button className={`choice-card ${(settings.selectStyle || 'soft') === 'soft' ? 'active' : ''}`} onClick={() => update({ selectStyle: 'soft' })}>
                <div className="choice-title">{t('柔和填充')}</div>
                <div className="choice-desc">{t('半透明强调底 + 左侧色条，层次更轻')}</div>
              </button>
              <button className={`choice-card ${settings.selectStyle === 'solid' ? 'active' : ''}`} onClick={() => update({ selectStyle: 'solid' })}>
                <div className="choice-title">{t('实心高对比')}</div>
                <div className="choice-desc">{t('强调色实底 + 白字，焦点最醒目')}</div>
              </button>
            </div>

            <div className="opt-switch-row">
              <div className="opt-row-text">
                <div className="opt-row-title">{t('按连接颜色着色标签页')}</div>
                <div className="opt-row-desc">{t('在标签页左侧显示所在连接的配色，多库并行时更好区分。')}</div>
              </div>
              <Switch on={!!settings.colorTabs} onChange={v => update({ colorTabs: v })} />
            </div>

            <div className="opt-sec-title">{t('界面元素')}</div>
            <div className="opt-check-row">
              <label className="checkbox"><input type="checkbox" checked={useStore.getState().statusBarOpen}
                onChange={e => { useStore.getState().setStatusBar(e.target.checked) }} /> {t('显示状态栏')}</label>
              <label className="checkbox"><input type="checkbox" checked={useStore.getState().sidebarOpen}
                onChange={e => { useStore.getState().setSidebar(e.target.checked) }} /> {t('显示侧边栏')}</label>
            </div>

            <div className="opt-reset-row">
              <button className="btn" onClick={resetAppearance}>{t('恢复默认外观')}</button>
              <span className="hint-line" style={{ margin: 0 }}>{t('外观设置立即生效，并保存在本机。')}</span>
            </div>

            {/* —— 启动与关闭 —— */}
            <div className="opt-sec-title">{t('启动与关闭')}</div>
            <div className="opt-check-row col">
              <label className="checkbox"><input type="checkbox" checked={settings.minimizeToTray} onChange={e => update({ minimizeToTray: e.target.checked })} /> {t('关闭窗口时最小化到系统托盘')}</label>
              <label className="checkbox"><input type="checkbox" checked={settings.notifyOnFailure} onChange={e => update({ notifyOnFailure: e.target.checked })} /> {t('作业失败时弹出系统通知')}</label>
              {/* 「选项 → 常规」同名选项：默认不勾选，临时查询关闭时不打扰 */}
              <label className="checkbox"><input type="checkbox" checked={settings.promptSaveNewQuery === true} onChange={e => update({ promptSaveNewQuery: e.target.checked })} /> {t('关闭前提示保存新建的查询')}</label>
            </div>
          </>}

          {section === 'editor' && <>
            {/* 「工具 → 选项 → 编辑器」逐项对齐 */}
            <div className="form-section-title">{t('常规')}</div>
            <div className="opt-check-row col">
              <label className="checkbox"><input type="checkbox" checked={settings.editorLineNumbers !== false} onChange={e => update({ editorLineNumbers: e.target.checked })} /> {t('显示编辑器行号')}</label>
              <label className="checkbox"><input type="checkbox" checked={settings.editorBracketMatch !== false} onChange={e => update({ editorBracketMatch: e.target.checked })} /> {t('使用括号高亮显示')}</label>
              <label className="checkbox"><input type="checkbox" checked={settings.editorSyntaxHighlight !== false} onChange={e => update({ editorSyntaxHighlight: e.target.checked })} /> {t('使用语法高亮显示')}</label>
              <label className="checkbox" style={{ marginLeft: 22 }}>{t('如果文件大小大于此就禁用 (MB)')}<input type="number" min={1} max={999} className="opt-num" value={settings.editorSyntaxMaxMB ?? 10}
                onChange={e => update({ editorSyntaxMaxMB: Math.max(1, Number(e.target.value) || 1) })} /></label>
              <label className="checkbox"><input type="checkbox" checked={settings.editorWordWrap !== false} onChange={e => update({ editorWordWrap: e.target.checked })} /> {t('使用自动换行')}</label>
              <label className="checkbox">{t('制表符宽度')}<input type="number" min={1} max={16} className="opt-num" value={settings.editorTabSize ?? 2}
                onChange={e => update({ editorTabSize: Math.max(1, Math.min(16, Number(e.target.value) || 1)) })} /></label>
              <label className="checkbox"><input type="checkbox" checked={settings.autoComplete !== false} onChange={e => update({ autoComplete: e.target.checked })} /> {t('启用 SQL 代码补全')}</label>
            </div>

            <div className="form-section-title">{t('字体和颜色')}</div>
            <div className="opt-grid two">
              <div className="field"><label>{t('编辑器字体')}</label>
                <select className="select" value={settings.editorFontFamily || NAVICAT_EDITOR_FONT} onChange={e => update({ editorFontFamily: e.target.value })}>
                  {EDITOR_FONTS.map(f => <option key={f} value={f} style={{ fontFamily: f }}>{fontName(f)}</option>)}
                </select>
              </div>
              <div className="field"><label>{t('字号')}</label>
                <select className="select" value={String(settings.editorFontSize ?? NAVICAT_EDITOR_FONT_SIZE)} onChange={e => update({ editorFontSize: Number(e.target.value) })}>
                  {EDITOR_SIZES.map(n => <option key={n} value={n}>{n}</option>)}
                </select>
              </div>
            </div>
            <div className="navicat-colors">
              {([
                ['normal', '常规文本'], ['keyword', '关键字颜色'], ['string', '字符串颜色'],
                ['number', '数字颜色'], ['comment', '注释颜色'], ['background', '背景颜色']
              ] as Array<[keyof NonNullable<AppSettings['editorColors']>, string]>).map(([key, label]) => (
                <label className="nc-row" key={key}>
                  <span>{t(label)}</span>
                  <input type="color" value={(settings.editorColors || {})[key] || (NAVICAT_EDITOR_COLORS as any)[key]}
                    onChange={e => update({ editorColors: { ...(settings.editorColors || {}), [key]: e.target.value } })} />
                </label>
              ))}
            </div>
            <div className="opt-reset-row">
              <button className="btn" onClick={resetEditor}>{t('默认')}</button>
              <span className="hint-line" style={{ margin: 0 }}>{t('以上设置立即生效，并保存在本机。')}</span>
            </div>
            <div className="hint-line" style={{ marginTop: 14 }}>{t('快捷键：Ctrl+Enter / Ctrl+R 执行（选中文本则只执行选区，未选中则执行全部 SQL）')}</div>
            {/* 出问题时能自己拿日志 */}
            <div className="opt-reset-row" style={{ marginTop: 8 }}>
              <button className="btn ghost" onClick={() => void window.api.app.openLogDir()}>{t('打开日志目录')}</button>
              <span className="hint-line" style={{ margin: 0 }}>{t('运行日志写在数据目录的 logs/app.log，反馈问题时请一并附上。')}</span>
            </div>
          </>}

          {section === 'data' && <>
            <div className="form-section-title">{t('查询结果')}</div>
            <div className="field"><label>{t('查询结果总上限')}</label>
              <select className="select" value={settings.maxRows} onChange={e => update({ maxRows: Number(e.target.value), maxRowsRev: 2 })}>
                <option value={1000}>{t('{n} 行', { n: '1,000' })}</option><option value={5000}>{t('{n} 行', { n: '5,000' })}</option>
                <option value={20000}>{t('{n} 行', { n: '20,000' })}</option><option value={100000}>{t('{n} 行', { n: '100,000' })}</option>
                <option value={500000}>{t('{n} 行', { n: '500,000' })}</option><option value={0}>{t('不限制（谨慎）')}</option>
              </select><span className="hint">{t('每页行数见下方「每页行数」；可分页查询翻页不受此上限限制，此上限只约束不可分页语句的单次取回')}</span>
            </div>
            <div className="field"><label>{t('导出向导默认格式')}</label>
              <select className="select" value={settings.exportFormat || 'xlsx'} onChange={e => update({ exportFormat: e.target.value as any })}>
                <option value="xlsx">Excel (.xlsx)</option><option value="csv">CSV (.csv)</option>
                <option value="json">JSON (.json)</option><option value="xml">XML (.xml)</option>
                <option value="tsv">TSV (.tsv)</option><option value="sql">{t('SQL 插入语句')}</option>
                <option value="markdown">Markdown (.md)</option>
              </select>
            </div>
            <div className="field"><label>{t('每页行数')}</label>
              <select className="select" value={settings.pageSize} onChange={e => update({ pageSize: Number(e.target.value) })}>
                <option value={50}>{t('{n} 行/页', { n: 50 })}</option><option value={100}>{t('{n} 行/页', { n: 100 })}</option>
                <option value={200}>{t('{n} 行/页', { n: 200 })}</option><option value={500}>{t('{n} 行/页', { n: 500 })}</option>
                <option value={1000}>{t('{n} 行/页', { n: '1,000' })}</option><option value={5000}>{t('{n} 行/页', { n: '5,000' })}</option>
              </select><span className="hint">{t('新查询窗口的默认每页行数；已打开窗口可在底部单独调整，不影响此选项')}</span>
            </div>
            <div className="field"><label>{t('查询超时')}</label>
              <select className="select" value={settings.queryTimeoutSec || 0} onChange={e => update({ queryTimeoutSec: Number(e.target.value) })}>
                <option value={0}>{t('不限制')}</option><option value={30}>30 {t('秒')}</option>
                <option value={60}>60 {t('秒')}</option><option value={120}>120 {t('秒')}</option>
                <option value={300}>300 {t('秒')}</option><option value={600}>600 {t('秒')}</option>
                <option value={1800}>1800 {t('秒')}</option>
              </select>
            </div>
            <div className="form-section-title">{t('网格显示')}</div>
            <div className="opt-switch-row" style={{ padding: '2px 0 8px' }}>
              <div className="opt-row-text">
                <div className="opt-row-title">{t('斑马纹行背景')}</div>
                <div className="opt-row-desc">{t('隔行浅色底纹，宽表逐行读数更清楚。')}</div>
              </div>
              <Switch on={settings.gridZebra !== false} onChange={v => update({ gridZebra: v })} />
            </div>
            <div className="opt-switch-row" style={{ padding: '2px 0 8px' }}>
              <div className="opt-row-text">
                <div className="opt-row-title">{t('显示行号列')}</div>
                <div className="opt-row-desc">{t('在数据网格最左侧显示记录序号。')}</div>
              </div>
              <Switch on={settings.showRowNumbers !== false} onChange={v => update({ showRowNumbers: v })} />
            </div>
          </>}

          {section === 'storage' && <>
            <div className="form-section-title">{t('数据根目录')}</div>
            <div className="field" style={{ alignItems: 'flex-start' }}>
              <label>{t('当前位置')}</label>
              <div style={{ flex: 1 }}>
                <div className="store-path" title={storage?.root || ''}>
                  <Icon name="folder" size={13} color="var(--fg-3)" />
                  <code>{storage?.root || '…'}</code>
                  {storage?.source === 'custom' && <span className="store-badge">{t('自定义')}</span>}
                  {storage?.source === 'fallback' && <span className="store-badge warn">{t('指定目录不可用，已退回默认')}</span>}
                </div>
                <div className="hint" style={{ marginTop: 6 }}>
                  {t('日志、备份、导出 SQL、连接与设置都存放在这个目录下；换机器时整个目录拷走即可。')}
                </div>
              </div>
            </div>
            <div className="opt-reset-row" style={{ marginTop: 6 }}>
              <button className="btn" onClick={() => void pickRoot()}>{t('更改目录…')}</button>
              <button className="btn ghost" onClick={() => void window.api.app.openStorageDir('root')}>{t('打开目录')}</button>
              {storage?.source === 'custom' && (
                <>
                  <span className="store-sep" />
                  <button className="btn ghost danger" disabled={applying} onClick={() => void resetRoot()}>{t('恢复默认位置')}</button>
                </>
              )}
            </div>

            {pickedRoot && <div className="store-pick">
              <div className="store-pick-row">
                <span>{t('将改用')}</span>
                <code title={pickedRoot}>{pickedRoot}</code>
              </div>
              <label className="checkbox">
                <input type="checkbox" checked={copyOld} onChange={e => setCopyOld(e.target.checked)} />
                {t('把现有的连接、备份、日志、导出文件复制到新目录（目标已有同名文件则保留目标）')}
              </label>
              <div className="opt-reset-row" style={{ margin: '8px 0 0' }}>
                <button className="btn primary" disabled={applying} onClick={() => void applyRoot(pickedRoot, true)}>{applying ? t('正在复制…') : t('应用并重启')}</button>
                <button className="btn ghost" onClick={() => setPickedRoot(null)}>{t('取消')}</button>
              </div>
            </div>}

            {needRestart && <div className="store-pick">
              <div className="store-pick-row"><span>{t('数据目录已保存，需要重启应用才生效。')}</span></div>
              <div className="opt-reset-row" style={{ margin: '8px 0 0' }}>
                <button className="btn primary" onClick={() => void window.api.app.relaunch()}>{t('立即重启')}</button>
                <button className="btn ghost" onClick={() => setNeedRestart(false)}>{t('稍后')}</button>
              </div>
            </div>}

            <div className="form-section-title">{t('各目录用途')}</div>
            <div className="store-dirs">
              {(storage ? ([
                ['config', storage.config, storage.sizes.config, '连接、设置、偏好、密钥'],
                ['queries', storage.queries, storage.sizes.queries, '已保存的查询，每条一个 .sql 文件，按 连接/数据库/组 分子目录'],
                ['logs', storage.logs, storage.sizes.logs, '运行日志 app.log（超过 2MB 滚动为 app.log.1）'],
                ['backups', storage.backups, storage.sizes.backups, '备份文件，按 连接/数据库 分子目录'],
                ['sql', storage.sql, storage.sizes.sql, '导出/转储 SQL 的默认位置'],
                ['temp', storage.temp, storage.sizes.temp, '导入向导、还原等中间文件']
              ] as Array<[StorageKind, string, number, string]>) : []).map(([kind, dir, size, desc]) => (
                <div className="store-dir" key={kind}>
                  <div className="store-dir-head">
                    <code>{kind}/</code>
                    <span className="store-dir-size">{fmtSize(size)}</span>
                    <button className="btn ghost icon" title={t('打开')} onClick={() => void window.api.app.openStorageDir(kind)}><Icon name="folder" size={12} /></button>
                  </div>
                  <div className="store-dir-path" title={dir}>{dir}</div>
                  <div className="store-dir-desc">{t(desc)}</div>
                </div>
              ))}
            </div>
            <div className="hint-line" style={{ marginTop: 12 }}>
              {t('提示：数据目录里的 config 含加密后的连接密码，离开电脑前建议整体备份或加密存放。')}
            </div>
          </>}

          {section === 'shortcuts' && <ShortcutSettings value={settings.shortcuts} onChange={v => update({ shortcuts: v })} />}
          {section === 'about' && <AboutPanel />}
        </div>
      </div>
      <div className="modal-foot">
        <button className="btn primary" onClick={onClose}>{t('完成')}</button>
      </div>
    </div>
  </div>
}
