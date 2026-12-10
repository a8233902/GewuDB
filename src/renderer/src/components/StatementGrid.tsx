import { useEffect, useMemo, useRef, useState } from 'react'
import { useI18n } from '../i18n'
import { useStore } from '../store/useStore'
import type { QueryResult } from '@shared/types'
import { copyToClipboard } from '../utils/clipboard'

type Batch = NonNullable<QueryResult['batches']>[number]

/**
 * DML 才报「Affected rows: N」，DDL 报 OK —— 与 Navicat 的信息列一致
 * （Navicat 即使在中文界面里「信息」列也用英文 Affected rows，这里照搬）
 */
const DML_RE = /^(insert|update|delete|replace|merge|upsert|truncate)\b/i

/**
 * 剥掉语句开头的注释再判断类型。
 * 否则 `-- 更新一行\nUPDATE …` 会被当成 DDL，信息列错报 `OK` 而不是 `Affected rows: N`。
 */
function stripLeadingComments(sql: string): string {
  let s = sql.trim()
  for (;;) {
    if (s.startsWith('--') || s.startsWith('#')) {
      const nl = s.search(/[\r\n]/)
      s = nl < 0 ? '' : s.slice(nl + 1).trim()
      continue
    }
    if (s.startsWith('/*')) {
      const end = s.indexOf('*/')
      s = end < 0 ? '' : s.slice(end + 2).trim()
      continue
    }
    return s
  }
}

/**
 * 查询时间：Navicat 对很快的语句给三位小数（0.004s），慢的给两位（1.23s）。
 */
function fmtTime(ms: number): string {
  if (!ms) return '0s'
  return ms < 10 ? `${(ms / 1000).toFixed(3)}s` : `${(ms / 1000).toFixed(2)}s`
}

/**
 * 多语句执行结果网格：照抄 Navicat 的「查询 / 信息 / 查询时间」三列。
 *
 * 每条语句单独一行，展示影响行数、耗时与状态（Navicat 式）。
 *
 * 每行的状态由 batch.status 决定：
 *   ok        成功（DML 报受影响行数，DDL 报 OK）
 *   error     失败（红字，带驱动原始报错）
 *   cancelled 被「停止」打断，这一条只跑了一半
 *   skipped   停止后没再执行
 */
export function StatementGrid({ batches, live, onLocate }: {
  batches: Batch[]
  /** 正在执行的那一条（主进程逐条推送过程中的「当前语句」），没有则不显示 */
  live?: { index: number; total: number; sql: string } | null
  /** 双击某行时执行：在编辑器里选中对应的那条语句（Navicat 同款） */
  onLocate?: (index: number) => void
}) {
  const { t } = useI18n()
  const [sel, setSel] = useState(0)
  /** 点行时把焦点交给容器，否则 Ctrl+C 落到别处，复制不了这三列 */
  const boxRef = useRef<HTMLDivElement>(null)

  /**
   * 跟着最后一行走：脚本几十条时，用户要的是「现在跑到哪了」，
   * 停在上一条不动等于没有执行过程信息（Navicat 的「信息」页也是自动追到底）。
   * 用 rAF 推到下一帧再滚：刚加进来的那一行这时才算进 scrollHeight，
   * 直接设 scrollTop 会差一行，最后一条永远露不出来。
   */
  useEffect(() => {
    const el = boxRef.current
    if (!el) return
    const id = requestAnimationFrame(() => { el.scrollTop = el.scrollHeight })
    return () => cancelAnimationFrame(id)
  }, [batches.length, live?.index])

  const rows = useMemo(() => batches.map(b => {
    // Navicat 的「查询」列不带结尾分号、多余空白压成一个空格
    const sql = b.sql.replace(/\s+/g, ' ').replace(/;\s*$/, '').trim()
    const status = b.status || (b.ok ? 'ok' : 'error')
    let info: string
    if (status === 'cancelled') info = t('已取消（被停止）')
    else if (status === 'skipped') info = t('未执行')
    // 判断类型要用原文：行注释压缩空白后会和新行粘在一起，找不到换行就剥不掉了
    else if (status === 'ok') info = DML_RE.test(stripLeadingComments(b.sql)) ? `Affected rows: ${b.affectedRows ?? b.rowCount}` : 'OK'
    else info = `Error: ${b.error || ''}`
    return {
      sql, info, status,
      time: status === 'skipped' ? '—' : fmtTime(b.durationMs),
      copy: [sql, info, status === 'skipped' ? '' : fmtTime(b.durationMs)].join('\t')
    }
  }), [batches, t])

  /**
   * 脚本总条数：执行中由主进程告知（还没跑到的语句没有 batch，不能拿行数当总数），
   * 跑完之后总条数就等于行数。
   */
  const totalCount = live?.total || rows.length
  /** 已执行条数（不含「未执行」）、累计受影响行数、脚本总耗时 —— 汇总行用 */
  const done = useMemo(() => batches.filter(b => (b.status || (b.ok ? 'ok' : 'error')) !== 'skipped').length, [batches])
  const affect = useMemo(() => batches.reduce((a, b) => a + (b.affectedRows || 0), 0), [batches])
  const totalMs = useMemo(() => batches.reduce((a, b) => a + (b.durationMs || 0), 0), [batches])

  /** 复制当前选中行（三列 Tab 分隔，直接能贴进 Excel） */
  const copySelected = () => {
    const r = rows[sel]
    if (!r) return
    void copyToClipboard(r.copy, t('已复制到剪贴板'))
  }

  return (
    <div className="stmt-wrap">
      <div className="stmt-scroll" tabIndex={0} ref={boxRef}
        onKeyDown={e => {
          // 必须 stopPropagation：全局的「复制」快捷键挂在 window 上，
          // 它会在我们写完之后再写一次剪贴板，把这三列覆盖掉
          if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'c') { e.preventDefault(); e.stopPropagation(); copySelected() }
          else if (e.key === 'ArrowDown') { e.preventDefault(); setSel(s => Math.min(rows.length - 1, s + 1)) }
          else if (e.key === 'ArrowUp') { e.preventDefault(); setSel(s => Math.max(0, s - 1)) }
        }}>
        <table className="dtable zebra stmt-grid">
          <colgroup>
            <col style={{ width: 'var(--grid-rownum-w)' }} />
            <col />
            <col style={{ width: 320 }} />
            <col style={{ width: 96 }} />
          </colgroup>
          <thead>
            <tr>
              <th className="rownum" />
              <th>{t('查询')}</th>
              <th>{t('信息')}</th>
              <th className="stmt-time-h">{t('查询时间')}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => (
              <tr key={i}
                className={`${i === sel ? 'selected' : ''} ${r.status === 'error' ? 'stmt-fail' : ''} ${r.status === 'cancelled' || r.status === 'skipped' ? 'stmt-muted' : ''}`}
                onClick={() => { setSel(i); boxRef.current?.focus() }}
                onDoubleClick={() => onLocate?.(i)}>
                <td className="rownum">{i + 1}</td>
                <td className="stmt-sql" title={`${r.sql}${r.status === 'error' ? '' : ''}`}>{r.sql}</td>
                <td className={`stmt-info${r.status === 'error' ? ' stmt-err' : ''}`} title={r.info}>{r.info}</td>
                <td className="stmt-time">{r.time}</td>
              </tr>
            ))}
            {/* 正在执行的那一条：占一行，跑到下一条时自动被结果行顶上来 */}
            {live && <tr className="stmt-running">
              <td className="rownum">{live.index + 1}</td>
              <td className="stmt-sql" title={live.sql}>{live.sql.replace(/\s+/g, ' ').trim()}</td>
              <td className="stmt-info"><span className="stmt-live"><span className="spinner stmt-spin" />{t('执行中…')}</span></td>
              <td className="stmt-time">—</td>
            </tr>}
          </tbody>
        </table>
      </div>
      {/* 汇总行：脚本被中途失败/停止时，光看行数不知道一共几条、后面还有几条没跑；
          单条语句（Navicat 同样）不显示这一行，只有「查询 / 信息 / 查询时间」三列。
          必须是滚动容器之外的独立一行，避免覆盖数据行 */}
      {(rows.length > 1 || !!live) && <div className="stmt-foot">
        <span>{done < totalCount
          ? t('共 {n} 条语句，已执行 {m} 条', { n: totalCount, m: done })
          : t('共 {n} 条语句', { n: totalCount })}</span>
        <div style={{ flex: 1 }} />
        {affect > 0 && <span>{t('累计影响 {n} 行', { n: affect.toLocaleString() })}</span>}
        <span>{t('总耗时 {t}', { t: fmtTime(totalMs) })}</span>
      </div>}
    </div>
  )
}
