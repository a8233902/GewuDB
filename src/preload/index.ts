import { contextBridge, ipcRenderer } from 'electron'
import type { IpcApi } from '../shared/types'

// H1 preload 收敛：只允许本文件声明过的 IPC 通道/事件，渲染层被注入也无法借道任意 channel。
const ALLOWED_CHANNELS = new Set([
  'app:applyDataRoot',
  'app:cancelQuit',
  'app:checkUpdate',
  'app:chooseDataRoot',
  'app:dataDir',
  'app:isAlwaysOnTop',
  'app:openExternal',
  'app:openLogDir',
  'app:openStorageDir',
  'app:quit',
  'app:quitNow',
  'app:relaunch',
  'app:reload',
  'app:saveSettings',
  'app:setAlwaysOnTop',
  'app:settings',
  'app:storeNotice',
  'app:storage',
  'app:systemInfo',
  'app:version',
  'backup:cancel',
  'backup:create',
  'backup:delete',
  'backup:duplicate',
  'backup:extractAny',
  'backup:list',
  'backup:paste',
  'backup:pause',
  'backup:physical',
  'backup:read',
  'backup:rename',
  'backup:resume',
  'backup:reveal',
  'backup:saveExtracted',
  'backup:start',
  'clipboard:readText',
  'clipboard:writeText',
  'backup:tools',
  'connections:connect',
  'connections:connectedIds',
  'connections:disconnect',
  'connections:list',
  'connections:remove',
  'connections:save',
  'connections:secrets',
  'connections:test',
  'connections:testCancel',
  'data:distinct',
  'data:insert',
  'data:page',
  'data:remove',
  'data:update',
  'file:openPath',
  'file:readText',
  'file:savePath',
  'file:writeData',
  'file:writeText',
  'generator:deleteProfile',
  'generator:preview',
  'generator:profiles',
  'generator:recommend',
  'generator:saveProfile',
  'job:cancel',
  'job:list',
  'job:preflight',
  'job:progress',
  'job:start',
  'job:structureResult',
  'mapping:inspect',
  'meta:databases',
  'meta:locateTable',
  'meta:objects',
  'meta:tableIndex',
  'meta:tableMeta',
  'meta:tableProperties',
  'object:addCheck',
  'object:addForeignKey',
  'object:alterDatabase',
  'object:alterTable',
  'object:charsetOptions',
  'object:checks',
  'object:copyTable',
  'object:createDatabase',
  'object:createIndex',
  'object:createObject',
  'object:createTable',
  'object:databaseInfo',
  'object:definition',
  'object:dependencies',
  'object:dropCheck',
  'object:dropDatabase',
  'object:dropForeignKey',
  'object:dropIndex',
  'object:dropObject',
  'object:maintainTable',
  'object:partitions',
  'object:renameObject',
  'object:setPartition',
  'object:truncateObject',
  'prefs:get',
  'prefs:set',
  'queries:duplicate',
  'queries:get',
  'queries:groups',
  'queries:list',
  'queries:moveToGroup',
  'queries:newGroup',
  'queries:openFolder',
  'queries:remove',
  'queries:removeGroup',
  'queries:rename',
  'queries:renameGroup',
  'queries:reveal',
  'queries:save',
  'query:cancel',
  'query:clearHistory',
  'query:closeSession',
  'query:count',
  'query:explain',
  'query:history',
  'query:page',
  'query:run',
  'query:warmSession',
  'restore:cancel',
  'restore:inspect',
  'restore:pause',
  'restore:resume',
  'restore:start',
  'server:status',
  'server:users',
  'structure:compare',
  'sync:preview',
  'transfer:deleteProfile',
  'transfer:profiles',
  'transfer:saveProfile',
  'update:cancelDownload',
  'update:download',
  'update:downloadState',
  'update:install',
  'win:close',
  'win:isMaximized',
  'win:minimize',
  'win:toggleMaximize',
])
const ALLOWED_EVENTS = new Set([
  'app:about-to-quit',
  'job:progress',
  'query:progress',
  'query:queued',
  'query:stmt',
  'tree:invalidated',
  'update:download-progress',
])
const invoke = (channel: string, ...args: unknown[]) => {
  if (!ALLOWED_CHANNELS.has(channel)) throw new Error(`IPC channel not allowed: ${channel}`)
  return ipcRenderer.invoke(channel, ...args)
}
const on = (channel: string, listener: (...args: never[]) => void) => {
  if (!ALLOWED_EVENTS.has(channel)) throw new Error(`IPC event not allowed: ${channel}`)
  ipcRenderer.on(channel, listener as Parameters<typeof ipcRenderer.on>[1])
  return () => ipcRenderer.removeListener(channel, listener as Parameters<typeof ipcRenderer.removeListener>[1])
}

const api: IpcApi = {
  connections: {
    list: () => invoke('connections:list'),
    save: cfg => invoke('connections:save', cfg),
    remove: id => invoke('connections:remove', id),
    test: (cfg, testId) => invoke('connections:test', cfg, testId),
    testCancel: testId => invoke('connections:testCancel', testId),
    connect: id => invoke('connections:connect', id),
    disconnect: id => invoke('connections:disconnect', id),
    connectedIds: () => invoke('connections:connectedIds'),
    /** 导出用：仅在用户显式导出时取回真实凭证（列表接口只给掩码） */
    secrets: ids => invoke('connections:secrets', ids)
  },
  meta: {
    databases: id => invoke('meta:databases', id),
    objects: (id, db) => invoke('meta:objects', id, db),
    tableMeta: (id, db, table) => invoke('meta:tableMeta', id, db, table),
    tableProperties: (id, db, table) => invoke('meta:tableProperties', id, db, table),
    locateTable: (id, table) => invoke('meta:locateTable', id, table),
    tableIndex: id => invoke('meta:tableIndex', id)
  },
  object: {
    createDatabase: (id, name, charset, collation) => invoke('object:createDatabase', id, name, charset, collation),
    charsetOptions: (id) => invoke('object:charsetOptions', id),
    dropDatabase: (id, name) => invoke('object:dropDatabase', id, name),
    databaseInfo: (id, db) => invoke('object:databaseInfo', id, db),
    alterDatabase: (id, db, charset, collation) => invoke('object:alterDatabase', id, db, charset, collation),
    createObject: (id, db, kind, name) => invoke('object:createObject', id, db, kind, name),
    dropObject: (id, db, kind, name) => invoke('object:dropObject', id, db, kind, name),
    renameObject: (id, db, kind, oldName, newName) => invoke('object:renameObject', id, db, kind, oldName, newName),
    truncateObject: (id, db, kind, name) => invoke('object:truncateObject', id, db, kind, name),
    createTable: (id, db, table, columns) => invoke('object:createTable', id, db, table, columns),
    alterTable: (id, db, table, plan) => invoke('object:alterTable', id, db, table, plan),
    definition: (id, db, kind, name) => invoke('object:definition', id, db, kind, name),
    createIndex: (id, db, table, index) => invoke('object:createIndex', id, db, table, index),
    dropIndex: (id, db, table, name) => invoke('object:dropIndex', id, db, table, name),
    addForeignKey: (id, db, table, fk) => invoke('object:addForeignKey', id, db, table, fk),
    dropForeignKey: (id, db, table, name) => invoke('object:dropForeignKey', id, db, table, name),
    checks: (id, db, table) => invoke('object:checks', id, db, table),
    addCheck: (id, db, table, name, expr) => invoke('object:addCheck', id, db, table, name, expr),
    dropCheck: (id, db, table, name) => invoke('object:dropCheck', id, db, table, name),
    partitions: (id, db, table) => invoke('object:partitions', id, db, table),
    setPartition: (id, db, table, sql) => invoke('object:setPartition', id, db, table, sql),
    dependencies: (id, db, table) => invoke('object:dependencies', id, db, table),
    copyTable: (id, db, table, newName, withData, targetDb) => invoke('object:copyTable', id, db, table, newName, withData, targetDb),
    maintainTable: (id, db, table, op) => invoke('object:maintainTable', id, db, table, op),
  },
  query: {
    run: (id, sql, db, runId, tabId, continueOnError, pageSize) => invoke('query:run', id, sql, db, runId, tabId, continueOnError, pageSize),
    page: (id, sql, db, offset, tabId, limit) => invoke('query:page', id, sql, db, offset, tabId, limit),
    count: (id, sql, db, tabId) => invoke('query:count', id, sql, db, tabId),
    cancel: (id, runId, tabId) => invoke('query:cancel', id, runId, tabId),
    closeSession: (id, tabId) => invoke('query:closeSession', id, tabId),
    warmSession: (id, tabId) => invoke('query:warmSession', id, tabId),
    explain: (id, sql, db, tabId) => invoke('query:explain', id, sql, db, tabId),
    history: limit => invoke('query:history', limit),
    clearHistory: () => invoke('query:clearHistory'),
    onProgress(cb) {
      const listener = (_e: unknown, p: unknown) => cb(p as Parameters<typeof cb>[0])
      return on('query:progress', listener)
    },
    onQueued(cb) {
      const listener = (_e: unknown, p: unknown) => cb(p as Parameters<typeof cb>[0])
      return on('query:queued', listener)
    },
    /** 逐条语句的执行过程：{ begin, index, total, sql } 或 { index, total, batch } */
    onStmt(cb) {
      const listener = (_e: unknown, p: unknown) => cb(p as Parameters<typeof cb>[0])
      return on('query:stmt', listener)
    }
  },
  queries: {
    list: (id, database) => invoke('queries:list', id, database),
    get: id => invoke('queries:get', id),
    save: input => invoke('queries:save', input),
    rename: (id, name) => invoke('queries:rename', id, name),
    duplicate: id => invoke('queries:duplicate', id),
    remove: id => invoke('queries:remove', id),
    groups: (id, database) => invoke('queries:groups', id, database),
    newGroup: (id, database, name) => invoke('queries:newGroup', id, database, name),
    renameGroup: (id, database, from, name) => invoke('queries:renameGroup', id, database, from, name),
    removeGroup: (id, database, name, withQueries) => invoke('queries:removeGroup', id, database, name, withQueries),
    moveToGroup: (id, group) => invoke('queries:moveToGroup', id, group),
    reveal: id => invoke('queries:reveal', id),
    openFolder: (id, database) => invoke('queries:openFolder', id, database)
  },
  data: {
    page: (id, opts) => invoke('data:page', id, opts),
    insert: (id, db, table, row) => invoke('data:insert', id, db, table, row),
    update: (id, db, table, key, row) => invoke('data:update', id, db, table, key, row),
    remove: (id, db, table, key) => invoke('data:remove', id, db, table, key),
    distinct: (id, db, table, column) => invoke('data:distinct', id, db, table, column)
  },
  job: {
    runPreflight: cfg => invoke('job:preflight', cfg),
    start: cfg => invoke('job:start', cfg),
    progress: id => invoke('job:progress', id),
    cancel: id => invoke('job:cancel', id),
    list: () => invoke('job:list'),
    structureResult: () => invoke('job:structureResult')
  },
  structure: {
    compare: payload => invoke('structure:compare', payload)
  },
  generator: {
    recommend: (id, db, table) => invoke('generator:recommend', id, db, table),
    preview: (id, db, table, configs, rows, truncate) => invoke('generator:preview', id, db, table, configs, rows, truncate),
    profiles: () => invoke('generator:profiles'),
    saveProfile: p => invoke('generator:saveProfile', p),
    deleteProfile: id => invoke('generator:deleteProfile', id)
  },
  server: {
    users: id => invoke('server:users', id),
    status: id => invoke('server:status', id)
  },
  sync: {
    preview: payload => invoke('sync:preview', payload)
  },
  restore: {
    inspect: filePath => invoke('restore:inspect', filePath),
    /** 启动还原作业（向导：立刻返回 jobId，进度走 onJobProgress） */
    start: opts => invoke('restore:start', opts),
    pause: jobId => invoke('restore:pause', jobId),
    resume: jobId => invoke('restore:resume', jobId),
    cancel: jobId => invoke('restore:cancel', jobId)
  },
  backup: {
    list: (connId, db) => invoke('backup:list', connId, db),
    create: opts => invoke('backup:create', opts),
    start: opts => invoke('backup:start', opts),
    pause: jobId => invoke('backup:pause', jobId),
    resume: jobId => invoke('backup:resume', jobId),
    cancel: jobId => invoke('backup:cancel', jobId),
    read: (connId, db, name) => invoke('backup:read', connId, db, name),
    delete: (connId, db, name) => invoke('backup:delete', connId, db, name),
    rename: (connId, db, name, newName) => invoke('backup:rename', connId, db, name, newName),
    duplicate: (connId, db, name) => invoke('backup:duplicate', connId, db, name),
    /** 跨库/跨连接粘贴备份：把源库备份复制到目标库，返回目标文件名 */
    paste: (srcConnId, srcDb, name, dstConnId, dstDb) => invoke('backup:paste', srcConnId, srcDb, name, dstConnId, dstDb),
    extractAny: () => invoke('backup:extractAny'),
    reveal: (connId, db, name) => invoke('backup:reveal', connId, db, name),
    saveExtracted: (connId, db, name, format) => invoke('backup:saveExtracted', connId, db, name, format),
    tools: () => invoke('backup:tools'),
    physical: opts => invoke('backup:physical', opts)
  },
  transfer: {
    profiles: () => invoke('transfer:profiles'),
    saveProfile: p => invoke('transfer:saveProfile', p),
    deleteProfile: id => invoke('transfer:deleteProfile', id)
  },
  prefs: {
    get: key => invoke('prefs:get', key),
    set: (key, p) => invoke('prefs:set', key, p)
  },
  mapping: {
    inspect: filePath => invoke('mapping:inspect', filePath)
  },
  file: {
    savePath: (name, filters) => invoke('file:savePath', name, filters),
    openPath: filters => invoke('file:openPath', filters),
    writeData: (path, rows, format, tableName, dialect, columnTypes) => invoke('file:writeData', path, rows, format, tableName, dialect, columnTypes),
    writeText: (path, content) => invoke('file:writeText', path, content),
    readText: (path: string) => invoke('file:readText', path)
  },
  clipboard: {
    readText: () => invoke('clipboard:readText'),
    writeText: (text: string) => invoke('clipboard:writeText', text)
  },
  app: {
    settings: () => invoke('app:settings'),
    storeNotice: () => invoke('app:storeNotice'),
    saveSettings: s => invoke('app:saveSettings', s),
    version: () => invoke('app:version'),
    checkUpdate: () => invoke('app:checkUpdate'),
    downloadUpdate: (url, version, fileName, altUrl) => invoke('update:download', url, version, fileName, altUrl),
    cancelUpdateDownload: () => invoke('update:cancelDownload'),
    updateDownloadState: () => invoke('update:downloadState'),
    installUpdate: (path, version) => invoke('update:install', path, version),
    systemInfo: () => invoke('app:systemInfo'),
    openExternal: url => invoke('app:openExternal', url),
    dataDir: () => invoke('app:dataDir'),
    openLogDir: () => invoke('app:openLogDir'),
    storage: () => invoke('app:storage'),
    chooseDataRoot: () => invoke('app:chooseDataRoot'),
    applyDataRoot: (dir, copy) => invoke('app:applyDataRoot', dir, copy),
    openStorageDir: kind => invoke('app:openStorageDir', kind),
    relaunch: () => invoke('app:relaunch'),
    quit: () => invoke('app:quit'),
    quitNow: () => invoke('app:quitNow'),
    cancelQuit: () => invoke('app:cancelQuit'),
    /** 主进程拦下退出后广播：渲染层在这里问「保存 / 不保存 / 取消」，再回调 quitNow / cancelQuit */
    onAboutToQuit: (cb: () => void) => {
      const listener = () => cb()
      return on('app:about-to-quit', listener)
    },
    reload: () => invoke('app:reload'),
    isAlwaysOnTop: () => invoke('app:isAlwaysOnTop'),
    setAlwaysOnTop: flag => invoke('app:setAlwaysOnTop', flag)
  },
  win: {
    minimize: () => invoke('win:minimize'),
    toggleMaximize: () => invoke('win:toggleMaximize'),
    isMaximized: () => invoke('win:isMaximized'),
    close: () => invoke('win:close')
  },
  onJobProgress(cb) {
    const listener = (_e: unknown, p: unknown) => cb(p as Parameters<typeof cb>[0])
    return on('job:progress', listener)
  },
  onUpdateDownloadProgress(cb) {
    const listener = (_e: unknown, s: unknown) => cb(s as Parameters<typeof cb>[0])
    return on('update:download-progress', listener)
  },
  onTreeInvalidated(cb) {
    const listener = (_e: unknown, p: unknown) => cb((p || null) as { connId?: string; db?: string } | null)
    return on('tree:invalidated', listener)
  }
}

contextBridge.exposeInMainWorld('api', api)
