import { useCallback, useEffect, useMemo, useState } from 'react'
import { Icon } from './Icon'
import { useStore } from '../store/useStore'
import { useI18n } from '../i18n'
import { useEscClose } from '../utils/useEscClose'
import type { HistoryEntry } from '@shared/types'
import { historyStatusOf } from '@shared/historyStatus'
import { confirmOk } from './ConfirmDialog'
import { copyToClipboard } from '../utils/clipboard'
import { sqlErrorCode } from '../sqlHelp'
import { EmptyState } from './EmptyState'

/**
 * 历史日志：
 * 头部「历史 + 条数」+ 清空/刷新/关闭 ┃ 筛选 chips（全部/查询/数据变更/结构变更/失败）
 * ┃ 搜索框 ┃ 卡片列表（标签 + 操作 + 时间 / SQL 单行 / 连接·库 + 耗时）┃ 点卡片开详情弹窗。
 */

type Cat = 'query' | 'dml' | 'ddl'
type Filter = 'all' | Cat | 'fail'

/** 数据变更类语句（INSERT / UPDATE / DELETE …） */
const DML_OPS = new Set(['INSERT', 'UPDATE', 'DELETE', 'REPLACE', 'MERGE', 'UPSERT'])
/** 结构变更类语句（CREATE / ALTER / DROP …） */
const DDL_OPS = new Set(['CREATE', 'ALTER', 'DROP', 'RENAME', 'TRUNCATE', 'COMMENT'])

/** 去掉行注释 / 块注释后取第一条语句的首关键字 */
function firstKeyword(sql: string): string {
  const cleaned = sql.replace(/--[^\n]*\n/g, '\n').replace(/\/\*[\s\S]*?\*\//g, ' ')
  const m = /[A-Za-z]+/.exec(cleaned)
  return (m?.[0] || '').toUpperCase()
}

function catOf(h: HistoryEntry): Cat {
  const op = firstKeyword(h.sql)
  if (DML_OPS.has(op)) return 'dml'
  if (DDL_OPS.has(op)) return 'ddl'
  return 'query'
}

/** 详情里的「对象」：从 SQL 里的 FROM / INTO / UPDATE / TABLE 后面取表名 */
function tableOf(sql: string): string {
  const id = '(?:`[^`]*`|"[^"]*"|\\[[^\\]]+\\]|[\\w$-]+)'
  const m = new RegExp(`\\b(?:from|into|update|table)\\s+(${id}(?:\\s*\\.\\s*${id})?)`, 'i').exec(sql)
  if (!m) return '-'
  return m[1].replace(/[`"\[\]]/g, '').replace(/\s*\.\s*/g, '.')
}

const two = (n: number) => String(n).padStart(2, '0')
/** 卡片右上角：11-25 15:58 */
function shortTime(at: number): string {
  const d = new Date(at)
  return `${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`
}
/** 详情里的「时间」：2026/11/25 15:05:39 */
function fullTime(at: number): string {
  const d = new Date(at)
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`
}
/** 耗时着色：慢查询更醒目（>=1s 红、>=300ms 黄、其余绿） */
const durClass = (ms: number) => (ms >= 1000 ? 'slow' : ms >= 300 ? 'mid' : 'fast')

export function HistoryPanel({ active, onClose, onRestore }: {
  active: boolean
  onClose: () => void
  onRestore: (h: HistoryEntry) => void
}) {
  const { t } = useI18n()
  const settings = useStore(s => s.settings)
  const setSettings = useStore(s => s.setSettings)
  const toast = useStore(s => s.toast)
  const [rows, setRows] = useState<HistoryEntry[] | null>(null)
  const [filter, setFilter] = useState<Filter>('all')
  const [q, setQ] = useState('')
  const [detail, setDetail] = useState<HistoryEntry | null>(null)
  useEscClose(() => setDetail(null), !!detail)
  const saveOn = settings.historyEnabled !== false

  const load = useCallback(() => {
    void window.api.query.history(300)
      .then(list => setRows(Array.isArray(list) ? list : []))
      .catch(() => setRows([]))
  }, [])

  // 每次切到历史标签都重新拉一次（标签常驻挂载，不重新 mount）
  useEffect(() => { if (active) load() }, [active, load])

  const list = useMemo(() => {
    const kw = q.trim().toLowerCase()
    return (rows || []).filter(h => {
      if (filter === 'fail') { if (h.success) return false }
      else if (filter !== 'all') { if (catOf(h) !== filter) return false }
      if (!kw) return true
      return `${h.sql} ${h.connName} ${h.database || ''}`.toLowerCase().includes(kw)
    })
  }, [rows, filter, q])

  const catLabel = (c: Cat) => (c === 'dml' ? t('数据变更') : c === 'ddl' ? t('结构变更') : t('查询'))

  const clear = async () => {
    if (!rows?.length) return
    if (!(await confirmOk({ tone: 'warning', message: (t('确定清空全部历史日志吗？此操作不可撤销。')) }))) return
    await window.api.query.clearHistory()
    setRows([])
    setDetail(null)
    toast(t('历史已清空'), 'ok', { important: true })
  }

  const toggleSave = (v: boolean) => {
    const next = { ...settings, historyEnabled: v }
    setSettings(next)
    void window.api.app.saveSettings(next)
  }

  const copySql = (sql: string) => {
    void copyToClipboard(sql, t('已复制 SQL'))
  }

  const chips: Array<[Filter, string]> = [
    ['all', t('全部')], ['query', t('查询')], ['dml', t('数据变更')], ['ddl', t('结构变更')], ['fail', t('失败')]
  ]

  return <div className="hist-page">
    <div className="hist-head">
      <Icon name="history" size={15} color="var(--accent-ink)" />
      <span className="hist-title">{t('历史')}</span>
      <span className="hist-count">{rows?.length ?? 0}</span>
      <div className="spacer" />
      <button className="btn ghost icon" title={t('清空')} disabled={!rows?.length} onClick={() => void clear()}><Icon name="trash" size={14} /></button>
      <button className="btn ghost icon" title={t('刷新')} onClick={load}><Icon name="refresh" size={14} /></button>
      <button className="btn ghost icon" title={t('关闭')} onClick={onClose}><Icon name="close" size={14} /></button>
    </div>

    <div className="hist-chips">
      {chips.map(([id, label]) => (
        <button key={id} className={`hist-chip ${filter === id ? 'active' : ''}`} onClick={() => setFilter(id)}>{label}</button>
      ))}
      <div className="spacer" />
      <label className="hist-save">
        <input type="checkbox" checked={saveOn} onChange={e => toggleSave(e.target.checked)} />
        {t('保存历史')}
      </label>
    </div>

    <div className="hist-search">
      <Icon name="search" size={13} color="var(--fg-3)" />
      <input className="input" value={q} placeholder={t('搜索历史…')} onChange={e => setQ(e.target.value)} />
      {q && <button className="btn ghost icon hist-q-clear" title={t('清空')} onClick={() => setQ('')}><Icon name="close" size={12} /></button>}
    </div>

    <div className="hist-list">
      {rows === null && <div className="hist-empty">{t('加载中…')}</div>}
      {rows !== null && list.length === 0 && (
        <EmptyState icon="history"
          title={q.trim() ? t('没有匹配的历史记录') : filter !== 'all' ? t('该类型没有记录') : t('暂无历史')}
          hint={q.trim() || filter !== 'all' ? t('换个关键词，或清除筛选查看全部历史') : t('执行过的 SQL 会记录在这里，可一键重新打开')}
          actionLabel={q.trim() || filter !== 'all' ? t('清除筛选') : undefined}
          onAction={q.trim() || filter !== 'all' ? () => { setQ(''); setFilter('all') } : undefined} />
      )}
      {list.map(h => {
        const cat = catOf(h)
        const status = historyStatusOf(h)
        return <div key={h.id} className={`hist-card ${status === 'success' ? '' : 'failed'}`} onClick={() => setDetail(h)}>
          <div className="hc-top">
            <span className={`hc-tag ${status === 'success' ? cat : 'fail'}`}>{status === 'success' ? catLabel(cat) : status === 'cancelled' ? t('已取消执行') : t('失败')}</span>
            <span className="hc-op">{firstKeyword(h.sql) || '-'}</span>
            <div className="spacer" />
            <span className="hc-time">{shortTime(h.at)}</span>
          </div>
          <div className="hc-sql" title={h.sql}>{h.sql.replace(/\s+/g, ' ').trim()}</div>
          <div className="hc-foot">
            <Icon name="server" size={11} color="var(--fg-3)" />
            <span className="hc-conn">{h.connName}{h.database ? ` / ${h.database}` : ''}</span>
            <div className="spacer" />
            {status !== 'success' && <span className="hc-fail" title={h.error || ''}>{status === 'cancelled' ? t('已取消执行') : t('失败')}{status === 'failed' && sqlErrorCode(h.error) ? ` · ${sqlErrorCode(h.error)}` : ''}</span>}
            <span className={`hc-dur ${status === 'success' ? durClass(h.durationMs) : 'slow'}`}>{h.durationMs} ms</span>
          </div>
        </div>
      })}
    </div>

    {detail && <div className="overlay" onMouseDown={e => { if (e.target === e.currentTarget) setDetail(null) }}>
      <div className="modal hist-detail">
        <div className="modal-head">
          <span className="hd-title">{firstKeyword(detail.sql) || t('历史')}</span>
          <div className="spacer" />
          <button className="btn ghost icon" onClick={() => setDetail(null)}><Icon name="close" /></button>
        </div>
        <div className="modal-body">
          <div className="kv"><span className="k">{t('类型')}</span><span className="v">{catLabel(catOf(detail))}</span></div>
          <div className="kv"><span className="k">{t('操作')}</span><span className="v">{firstKeyword(detail.sql) || '-'}</span></div>
          <div className="kv"><span className="k">{t('连接')}</span><span className="v">{detail.connName || detail.connId}</span></div>
          <div className="kv"><span className="k">{t('数据库')}</span><span className="v">{detail.database || '-'}</span></div>
          <div className="kv"><span className="k">{t('对象')}</span><span className="v">{tableOf(detail.sql)}</span></div>
          <div className="kv"><span className="k">{t('时间')}</span><span className="v">{fullTime(detail.at)}</span></div>
          <div className="kv"><span className="k">{t('耗时')}</span><span className="v">{detail.durationMs} ms</span></div>
          <div className="kv"><span className="k">{t('影响行数')}</span><span className="v">{detail.affectedRows ?? 0}</span></div>
          <div className="kv"><span className="k">{t('回滚')}</span><span className="v">{t('无回滚 SQL')}</span></div>
          <div className="kv"><span className="k">{t('状态')}</span><span className="v">
            {historyStatusOf(detail) === 'success' ? t('成功')
              : historyStatusOf(detail) === 'cancelled' ? <span className="hd-fail">{t('已取消执行')}</span>
              : <span className="hd-fail">{t('失败')}{sqlErrorCode(detail.error) ? ` · ${sqlErrorCode(detail.error)}` : ''}</span>}
          </span></div>
          {(detail.statements?.length ?? 0) > 1 && detail.statements!.map((st, i) => (
            <div className="kv" key={i}>
              <span className="k">{i + 1}. {st.status === 'ok' ? t('成功') : st.status === 'cancelled' ? t('已取消（被停止）') : st.status === 'skipped' ? t('未执行') : t('失败')}</span>
              <span className="v" title={st.error || st.sql}>{st.sql.replace(/\s+/g, ' ').trim()}</span>
            </div>
          ))}

          <div className="hd-sql-head">
            <span>SQL</span>
            <div className="spacer" />
            <button className="btn ghost" onClick={() => copySql(detail.sql)}><Icon name="copy" size={12} /> {t('复制 SQL')}</button>
          </div>
          <pre className="hd-sql">{detail.sql}</pre>
          {detail.error && <div className="hd-err">{detail.error}</div>}
        </div>
        <div className="modal-foot">
          {/* 左对齐底栏：主操作在前，关闭在后 */}
          <button className="btn primary" onClick={() => { onRestore(detail); setDetail(null) }}>{t('恢复到编辑器')}</button>
          <button className="btn" onClick={() => setDetail(null)}>{t('关闭')}</button>
        </div>
      </div>
    </div>}
  </div>
}
