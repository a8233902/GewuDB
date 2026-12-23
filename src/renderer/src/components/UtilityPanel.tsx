import React, { useEffect, useState } from 'react'
import { Icon } from './Icon'
import { useStore } from '../store/useStore'
import { useShallow } from 'zustand/react/shallow'
import { useI18n } from '../i18n'
import { useEscClose } from '../utils/useEscClose'
import { OptionsDialog } from './OptionsDialog'
import { copyToClipboard } from '../utils/clipboard'
import { INFO_PANE_DEFAULT, INFO_PANE_MAX, INFO_PANE_MIN } from '@shared/uxLayout'

/** 历史日志已独立成标签页（HistoryPanel），这里只剩设置/帮助/关于三个浮层 */
export type PanelKind = 'settings' | 'help' | 'about' | null

export function UtilityPanel({ kind, onClose }: { kind: PanelKind; onClose: () => void }) {
  const { t } = useI18n()
  useEscClose(onClose, kind === 'help' || kind === 'about')
  const [version, setVersion] = useState('')
  const [dataDir, setDataDir] = useState('')

  useEffect(() => {
    if (kind === 'about') { void window.api.app.version().then(setVersion); void window.api.app.dataDir().then(setDataDir) }
  }, [kind])

  if (!kind) return null

  if (kind === 'settings') return <OptionsDialog onClose={onClose} />


  if (kind === 'help') return <div className="overlay" onMouseDown={e => { if (e.target === e.currentTarget) onClose() }}>
    <div className="modal wide">
      <div className="modal-head"><Icon name="info" size={17} color="var(--accent-ink)" /> {t('使用文档')}<div className="spacer" /><button className="btn ghost icon" onClick={onClose} title={t('关闭')} aria-label={t('关闭')}><Icon name="close" /></button></div>
      <div className="modal-body">
        <div className="form-section-title">{t('快速开始')}</div>
        <div className="msg ok">
          {t('① 点顶部栏「新建连接」添加数据库 · ② 在左侧单击选中、双击打开连接/库/表 · ③ 右键查看更多操作 · ④ 点顶部栏「选项」（或 Ctrl+,）切换语言、主题与外观')}
        </div>
        <div className="form-section-title">{t('键盘快捷键')}</div>
        <div className="shortcut-grid">
          {[
            ['Ctrl+N', t('新建查询')], ['Ctrl+W', t('关闭标签')], ['Ctrl+F', t('查找')],
            ['F3', t('查找下一个')], ['Ctrl+Enter', t('执行')], ['Ctrl+,', t('选项')],
            ['Alt+F / Alt+E / Alt+V / Alt+T / Alt+H', t('打开对应菜单')], ['右键标题栏', t('打开完整菜单')], ['Ctrl+B', t('显示/隐藏侧边栏')],
            ['F5', t('刷新对象')]
          ].map(([k, v]) => <div className="shortcut-row" key={k}><kbd>{k}</kbd><span>{v}</span></div>)}
        </div>
        <div className="form-section-title">{t('功能一览')}</div>
        <div className="msg">
          {t('支持 MySQL / MariaDB、SQL Server、MongoDB；提供连接管理、对象浏览、SQL 查询、数据编辑、导入导出、备份、数据传输与同步。')}
          <br />{t('连接密码采用 AES-256-GCM 加密，仅存储在本机。')}
        </div>
      </div>
      <div className="modal-foot"><button className="btn primary" onClick={onClose}>{t('关闭')}</button></div>
    </div>
  </div>

  if (kind === 'about') return <div className="overlay" onMouseDown={e => { if (e.target === e.currentTarget) onClose() }}>
    <div className="modal narrow">
      <div className="modal-head"><Icon name="info" size={17} color="var(--accent-ink)" /> {t('关于 GewuDB')}<div className="spacer" /><button className="btn ghost icon" onClick={onClose} title={t('关闭')} aria-label={t('关闭')}><Icon name="close" /></button></div>
      <div className="modal-body" style={{ textAlign: 'center' }}>
        <div style={{ width: 54, height: 54, borderRadius: 14, background: 'linear-gradient(135deg, var(--accent-fill-strong), color-mix(in srgb, var(--accent-fill-strong) 72%, #000))', display: 'grid', placeItems: 'center', margin: '8px auto 14px', color: 'white', fontSize: 22, fontWeight: 800 }}>DB</div>
        <h2 style={{ margin: '0 0 4px' }}>GewuDB</h2>
        <div style={{ color: 'var(--fg-3)' }}>{t('版本 {v} · 多数据库管理工作台', { v: version || '…' })}</div>
        <div className="msg ok" style={{ textAlign: 'left', marginTop: 18 }}>
          <b>{t('支持：')}</b>MySQL / MariaDB、SQL Server、MongoDB<br />
          <b>{t('功能：')}</b>{t('连接管理、对象浏览、SQL 查询、数据编辑、导入导出、备份还原、数据传输与同步')}<br />
          <b>{t('数据存储：')}</b>{t('连接凭证经 AES-256-GCM 加密，仅保存在本机')}
        </div>
        <div style={{ fontSize: 12, color: 'var(--fg-3)', wordBreak: 'break-all', marginTop: 12 }}>{t('数据目录：{dir}', { dir: dataDir })}</div>
      </div>
      <div className="modal-foot"><button className="btn primary" onClick={onClose}>{t('关闭')}</button></div>
    </div>
  </div>

  return null
}

/** 右侧信息窗格：「对象信息」——UX-31 可折叠（默认收起）、左缘拖宽并记忆，页签分区展示 */
type InfoTab = 'general' | 'columns' | 'indexes' | 'fks' | 'ddl' | 'deps'

export function InfoPane() {
  const { infoTarget, tableMeta, connections, infoWidth, setInfoWidth, setInfoOpen } = useStore(useShallow(s => ({ infoTarget: s.infoTarget, tableMeta: s.tableMeta, connections: s.connections, infoWidth: s.infoWidth, setInfoWidth: s.setInfoWidth, setInfoOpen: s.setInfoOpen })))
  const { t } = useI18n()
  const [tab, setTab] = useState<InfoTab>('general')
  const [deps, setDeps] = useState<{ referrers: any[]; references: any[] } | null>(null)
  const [loadingDeps, setLoadingDeps] = useState(false)
  const tm = infoTarget ? tableMeta[`${infoTarget.connId}::${infoTarget.database}::${infoTarget.table}`] : null

  // 换对象时回到「常规」页
  useEffect(() => { setTab('general'); setDeps(null) }, [infoTarget?.connId, infoTarget?.database, infoTarget?.table])

  useEffect(() => {
    if (tab !== 'deps' || !infoTarget) return
    setLoadingDeps(true)
    window.api.object.dependencies(infoTarget.connId, infoTarget.database, infoTarget.table)
      .then((r: any) => setDeps(r.deps || { referrers: [], references: [] }))
      .catch(() => setDeps({ referrers: [], references: [] }))
      .finally(() => setLoadingDeps(false))
  }, [tab, infoTarget?.connId, infoTarget?.database, infoTarget?.table])

  const connType = connections.find(c => c.id === infoTarget?.connId)?.type
  /** Redis 的「键」在适配器里复用 collection 形状，展示时按键处理 */
  const isKey = tm?.kind === 'key' || (connType === 'redis' && tm?.kind === 'collection')

  const kindLabel = (k: string) =>
    k === 'view' ? t('视图') : k === 'trigger' ? t('触发器') : k === 'procedure' ? t('存储过程')
      : k === 'function' ? t('函数') : k === 'key' ? t('键')
      : k === 'collection' ? (isKey ? t('键') : t('集合')) : t('表')

  const tabs: Array<[InfoTab, string, boolean]> = [
    ['general', t('常规'), true],
    ['columns', t('字段'), true],
    ['indexes', t('索引'), !isKey],
    ['fks', t('外键'), !isKey],
    ['ddl', 'DDL', !!tm?.ddl],
    ['deps', t('依赖'), !isKey]
  ]

  /** 左缘拖宽：往左拖变宽；拖动中只改 store 宽度（已 clamp+记忆），松手即落盘 */
  const startInfoResize = (e: React.MouseEvent) => {
    e.preventDefault()
    const startX = e.clientX
    const startW = infoWidth
    const move = (ev: MouseEvent) => setInfoWidth(startW + (startX - ev.clientX))
    const up = () => { window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', up) }
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', up)
  }

  return <aside className="info-pane" style={{ width: infoWidth, minWidth: infoWidth }}>
    <div className="info-resizer" title={t('拖动以调整宽度（方向键调整，双击复位）')} onMouseDown={startInfoResize}
      role="separator" aria-orientation="vertical" aria-label={t('调整对象信息宽度')}
      aria-valuemin={INFO_PANE_MIN} aria-valuemax={INFO_PANE_MAX} aria-valuenow={Math.round(infoWidth)} tabIndex={0}
      onKeyDown={e => {
        const step = e.shiftKey ? 32 : 8
        if (e.key === 'ArrowLeft') { e.preventDefault(); setInfoWidth(infoWidth + step) }
        else if (e.key === 'ArrowRight') { e.preventDefault(); setInfoWidth(infoWidth - step) }
        else if (e.key === 'Home') { e.preventDefault(); setInfoWidth(INFO_PANE_MAX) }
        else if (e.key === 'End') { e.preventDefault(); setInfoWidth(INFO_PANE_MIN) }
      }}
      onDoubleClick={() => setInfoWidth(INFO_PANE_DEFAULT)} />
    <div className="info-head">
      <Icon name="info" size={14} color="var(--accent-ink)" /> {t('对象信息')}
      <span className="spacer" />
      <button className="btn ghost icon" title={t('收起对象信息')} aria-label={t('收起对象信息')} onClick={() => setInfoOpen(false)}><Icon name="close" size={13} /></button>
    </div>

    {!tm ? <div className="info-empty">
      <Icon name="panel" size={30} color="var(--fg-3)" />
      <div>{t('在左侧选中一个对象，这里会显示它的结构、索引、DDL 与依赖关系。')}</div>
    </div> : <>
      {/* 对象抬头：图标 + 名称 + 类型 */}
      <div className="info-obj">
        <div className={`io-icon ${tm.kind}`}>
          <Icon name={isKey ? 'key' : tm.kind === 'view' ? 'view' : tm.kind === 'collection' ? 'leafLine' : 'table'} size={20} />
        </div>
        <div className="io-meta">
          <div className="io-name" title={tm.name}>{tm.name}</div>
          <div className="io-kind">{kindLabel(tm.kind)}{infoTarget?.database ? ` · ${infoTarget.database}` : ''}</div>
        </div>
      </div>

      <div className="info-tabs">
        {tabs.map(([id, label, enabled]) => (
          <button key={id} className={tab === id ? 'active' : ''} disabled={!enabled}
            onClick={() => setTab(id)}>{label}</button>
        ))}
      </div>

      <div className="info-body">
        {tab === 'general' && <>
          <div className="kv"><span className="k">{t('名称')}</span><span className="v">{tm.name}</span></div>
          <div className="kv"><span className="k">{t('类型')}</span><span className="v">{kindLabel(tm.kind)}</span></div>
          <div className="kv"><span className="k">{t('连接')}</span><span className="v">{connections.find(c => c.id === infoTarget?.connId)?.name || infoTarget?.connId}</span></div>
          <div className="kv"><span className="k">{t('数据库')}</span><span className="v">{infoTarget?.database}</span></div>
          <div className="kv"><span className="k">{t('字段')}</span><span className="v">{tm.columns.length}</span></div>
          {tm.rowCount != null && <div className="kv"><span className="k">{t('行数')}</span><span className="v">{Number(tm.rowCount).toLocaleString()}</span></div>}
          {tm.primaryKeys.length > 0 && <div className="kv"><span className="k">{t('主键')}</span><span className="v mono">{tm.primaryKeys.join(', ')}</span></div>}
          {tm.kind === 'table' && <div className="kv"><span className="k">{t('索引')}</span><span className="v">{tm.indexes?.length ?? 0}</span></div>}
          {tm.comment && <div className="kv"><span className="k">{t('注释')}</span><span className="v">{tm.comment}</span></div>}
        </>}

        {tab === 'columns' && <div className="info-table-wrap">
          <table className="info-table">
            <thead><tr>
              <th>{t('名称')}</th><th>{t('类型')}</th><th>{t('可空')}</th><th>{t('默认')}</th><th>{t('注释')}</th>
            </tr></thead>
            <tbody>
              {tm.columns.map(c => <tr key={c.name}>
                <td className="mono">
                  {c.primaryKey && <span className="pk-tag" title={t('主键')}><Icon name="key" size={9} />PK</span>}
                  {c.name}
                </td>
                <td className="mono dim">{c.type}</td>
                <td className="dim">{c.nullable ? 'YES' : 'NO'}</td>
                <td className="mono dim">{c.defaultValue ?? ''}</td>
                <td className="dim">{c.comment || ''}</td>
              </tr>)}
            </tbody>
          </table>
        </div>}

        {tab === 'indexes' && <>
          {(tm.indexes || []).length === 0
            ? <div className="info-none">{t('该对象没有索引。')}</div>
            : <div className="info-table-wrap"><table className="info-table">
              <thead><tr><th>{t('名称')}</th><th>{t('字段')}</th><th>{t('唯一')}</th></tr></thead>
              <tbody>
                {tm.indexes!.map(ix => <tr key={ix.name}>
                  <td className="mono">{ix.primary && <span className="pk-tag">{t('主键')}</span>}{ix.name}</td>
                  <td className="mono dim">{ix.columns.join(', ')}</td>
                  <td className="dim">{ix.unique || ix.primary ? t('是') : t('否')}</td>
                </tr>)}
              </tbody>
            </table></div>}
        </>}

        {tab === 'fks' && <>
          {(tm.foreignKeys || []).length === 0
            ? <div className="info-none">{t('该对象没有外键。')}</div>
            : (tm.foreignKeys || []).map(fk => <div className="fk-row" key={fk.name}>
              <div className="fk-name mono">{fk.name}</div>
              <div className="fk-line"><span className="mono">{fk.columns.join(', ')}</span>
                <Icon name="chevron" size={11} color="var(--fg-3)" />
                <span className="mono">{fk.refTable}({fk.refColumns.join(', ')})</span></div>
              {(fk.onDelete || fk.onUpdate) && <div className="fk-rule">
                {fk.onDelete ? `ON DELETE ${fk.onDelete}` : ''}{fk.onDelete && fk.onUpdate ? ' · ' : ''}{fk.onUpdate ? `ON UPDATE ${fk.onUpdate}` : ''}
              </div>}
            </div>)}
        </>}

        {tab === 'ddl' && <>
          {tm.ddl
            ? <pre className="code-preview">{tm.ddl}</pre>
            : <div className="info-none">{t('该对象没有可用的 DDL。')}</div>}
          {tm.ddl && <button className="btn" style={{ marginTop: 8, fontSize: 12 }} onClick={() => void copyToClipboard(tm.ddl!, t('已复制'))}>
            <Icon name="copy" size={12} /> {t('复制 DDL')}
          </button>}
        </>}

        {tab === 'deps' && <>
          {loadingDeps && <div className="info-none">{t('加载中…')}</div>}
          {!loadingDeps && <>
            <div className="opt-sec-title" style={{ marginTop: 0 }}>{t('被以下对象使用')}</div>
            {(deps?.referrers || []).length === 0
              ? <div className="info-none">{t('没有对象引用它')}</div>
              : deps!.referrers.map((d, i) => <div key={i} className="kv">
                <span className="k"><Icon name={d.kind === 'view' ? 'view' : d.kind === 'trigger' ? 'trigger' : 'table'} size={12} /> {d.name}</span>
                <span className="v dim">{kindLabel(d.kind)}{d.detail ? ` · ${d.detail}` : ''}</span>
              </div>)}
            <div className="opt-sec-title">{t('它使用的对象')}</div>
            {(deps?.references || []).length === 0
              ? <div className="info-none">{t('未引用其它表')}</div>
              : deps!.references.map((d, i) => <div key={i} className="kv">
                <span className="k"><Icon name="table" size={12} /> {d.name}</span>
                <span className="v dim">{kindLabel(d.kind)}{d.detail ? ` · ${d.detail}` : ''}</span>
              </div>)}
          </>}
        </>}
      </div>
    </>}
  </aside>
}
