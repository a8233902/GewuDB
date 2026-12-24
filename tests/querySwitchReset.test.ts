import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const read = (p: string) => readFileSync(join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')

test('切换连接 / 数据库：清空语句清单（信息模块）与执行态，结果区整体收起', () => {
  const src = read('src/renderer/src/components/QueryEditor.tsx')
  const connStart = src.indexOf('const switchConn = async')
  const dbStart = src.indexOf('const switchDb = (db: string)')
  assert.ok(connStart > 0 && dbStart > connStart)
  const connBody = src.slice(connStart, dbStart)
  const dbBody = src.slice(dbStart, src.indexOf('// 格式命令', dbStart))
  for (const [name, body] of [['switchConn', connBody], ['switchDb', dbBody]] as const) {
    assert.ok(body.includes('setBatches([])'), `${name} 未清空 batches（信息表数据源）`)
    assert.ok(body.includes('setLiveBatches([])'), `${name} 未清空实时清单`)
    assert.ok(body.includes('setLiveStmt(null)'), `${name} 未清空实时执行行`)
    assert.ok(body.includes('setLastMs(null)'), `${name} 未清空耗时`)
    assert.ok(body.includes('setFailedSql(\'\')'), `${name} 未清空出错语句`)
    assert.ok(body.includes('activeRsRef.current = 0'), `${name} 未复位 activeRsRef`)
    assert.ok(!body.includes('setActiveRs(-1)'), `${name} 不应切到信息页签`)
  }
})
