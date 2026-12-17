import { lstat, readdir } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { extname, join } from 'node:path'
import type { DatabaseSync as DatabaseSyncType } from 'node:sqlite'
import { parentPort, workerData } from 'node:worker_threads'
import type { BrowseEntry, IndexProgress, IndexSummary } from '../src/shared/types'

interface IndexWorkerData {
  dbPath: string
  diskId: string
  diskPath: string
  rootPath: string
  ignorePatterns: string[]
  pipePath?: string
  cancelSab?: SharedArrayBuffer
}

interface RawFileRow {
  relPath: string
  parentPath: string
  name: string
  nameLower: string
  isDir: number
  sizeBytes: number
  mtimeMs: number
  ext: string
}

interface HelperFsListResponse {
  entries: BrowseEntry[]
}

const data = workerData as IndexWorkerData
const cancelArr = data.cancelSab ? new Int32Array(data.cancelSab) : null
let cancelledByMsg = false

parentPort?.on('message', (msg: { type?: string }) => {
  if (msg?.type === 'cancel') {
    cancelledByMsg = true
  }
})

function isCancelled(): boolean {
  return cancelledByMsg || (cancelArr !== null && Atomics.load(cancelArr, 0) !== 0)
}

function createSqliteDatabase(dbPath: string): DatabaseSyncType {
  const sqliteMod = process.getBuiltinModule?.('node:sqlite') as
    | { DatabaseSync: new (path: string) => DatabaseSyncType }
    | undefined
  if (!sqliteMod?.DatabaseSync) {
    throw new Error('当前运行时不支持内置 node:sqlite 模块')
  }
  return new sqliteMod.DatabaseSync(dbPath)
}

function normalizeRelPath(p: string): string {
  return p.trim().replace(/\//g, '\\').replace(/^\\+/, '').replace(/\\+$/, '')
}

function shouldIgnore(name: string, relPath: string, ignoreSet: Set<string>): boolean {
  const lowerName = name.toLowerCase()
  if (ignoreSet.has(lowerName)) return true
  const lowerRel = relPath.replace(/\\/g, '/').toLowerCase()
  for (const pat of ignoreSet) {
    if (pat.includes('/') && lowerRel.endsWith(pat)) return true
  }
  return false
}

function accumulateAncestors(parentRel: string, bytes: number, dirSizes: Map<string, number>): void {
  if (!parentRel || bytes <= 0) return
  let cur = parentRel
  while (cur) {
    dirSizes.set(cur, (dirSizes.get(cur) ?? 0) + bytes)
    const idx = cur.lastIndexOf('\\')
    if (idx === -1) break
    cur = cur.slice(0, idx)
  }
}

function callHelperPipe<T>(pipePath: string, action: string, payload: unknown, timeoutMs = 30_000): Promise<T> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(pipePath)
    let buffer = ''
    let settled = false

    const finish = (err: Error | null, val?: T) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      if (err) reject(err)
      else resolve(val as T)
    }

    const timer = setTimeout(() => {
      finish(new Error(`Helper service timed out (${action})`))
    }, timeoutMs)

    socket.on('connect', () => {
      const line = JSON.stringify({ id: `idx-${Date.now()}`, action, payload }) + '\n'
      socket.write(line, 'utf8')
    })

    socket.on('data', chunk => {
      buffer += chunk.toString('utf8')
      const nl = buffer.indexOf('\n')
      if (nl !== -1) {
        const raw = buffer.slice(0, nl).trim()
        try {
          const parsed = JSON.parse(raw) as { ok: boolean; data?: T; error?: string }
          if (!parsed.ok) finish(new Error(parsed.error || 'Helper service operation failed'))
          else finish(null, parsed.data as T)
        } catch (e) {
          finish(new Error(`Invalid helper response: ${(e as Error).message}`))
        }
      }
    })

    socket.on('error', err => finish(err))
    socket.on('end', () => {
      if (!settled) finish(new Error('Helper pipe connection closed unexpectedly'))
    })
  })
}

function postProgress(progress: IndexProgress): void {
  parentPort?.postMessage({ type: 'progress', progress })
}

async function run(): Promise<void> {
  const { dbPath, diskId, diskPath, rootPath, ignorePatterns, pipePath } = data
  const ignoreSet = new Set(ignorePatterns.map(p => p.trim().toLowerCase()).filter(Boolean))
  const normalizedRoot = rootPath.endsWith('\\') ? rootPath : `${rootPath}\\`

  const progress: IndexProgress = {
    diskId,
    diskPath,
    status: 'running',
    scannedFiles: 0,
    scannedDirs: 0,
    scannedBytes: 0,
    currentPath: '',
  }
  postProgress(progress)

  let useHelperFs = false
  try {
    await readdir(normalizedRoot)
  } catch {
    if (pipePath) {
      useHelperFs = true
    } else {
      throw new Error('无法访问虚拟磁盘根目录')
    }
  }

  const rows: RawFileRow[] = []
  const dirSizes = new Map<string, number>()
  let fileCount = 0
  let dirCount = 0
  let totalBytes = 0
  let lastEmit = Date.now()

  const maybeEmitProgress = (currentPath: string, force = false) => {
    const now = Date.now()
    if (force || now - lastEmit >= 250) {
      lastEmit = now
      progress.scannedFiles = fileCount
      progress.scannedDirs = dirCount
      progress.scannedBytes = totalBytes
      progress.currentPath = currentPath
      postProgress({ ...progress })
    }
  }

  const stack: string[] = ['']
  const LSTAT_BATCH = 32

  while (stack.length > 0) {
    if (isCancelled()) {
      progress.status = 'cancelled'
      postProgress({ ...progress })
      parentPort?.postMessage({ type: 'cancelled' })
      return
    }

    const relDir = stack.pop()!
    maybeEmitProgress(relDir || '\\')

    if (useHelperFs && pipePath) {
      try {
        const res = await callHelperPipe<HelperFsListResponse>(pipePath, 'fsListDir', {
          rootPath: normalizedRoot,
          relPath: relDir,
        })
        for (const item of res.entries || []) {
          if (shouldIgnore(item.name, item.relPath, ignoreSet)) continue
          const rel = normalizeRelPath(item.relPath)
          const parent = normalizeRelPath(item.parentPath)
          if (item.isDir) {
            dirCount++
            rows.push({
              relPath: rel,
              parentPath: parent,
              name: item.name,
              nameLower: item.name.toLowerCase(),
              isDir: 1,
              sizeBytes: 0,
              mtimeMs: item.mtimeMs,
              ext: '',
            })
            stack.push(rel)
          } else {
            fileCount++
            totalBytes += item.sizeBytes
            rows.push({
              relPath: rel,
              parentPath: parent,
              name: item.name,
              nameLower: item.name.toLowerCase(),
              isDir: 0,
              sizeBytes: item.sizeBytes,
              mtimeMs: item.mtimeMs,
              ext: item.ext,
            })
            accumulateAncestors(parent, item.sizeBytes, dirSizes)
          }
        }
      } catch {
        // skip unreadable directory
      }
      continue
    }

    const absDir = relDir ? join(normalizedRoot, relDir) : normalizedRoot
    let dirents
    try {
      dirents = await readdir(absDir, { withFileTypes: true })
    } catch {
      continue
    }

    // Filter out ignored entries & symlinks first, then stat in concurrent batches
    const candidates: Array<{ name: string; childRel: string; fullChild: string; isDir: boolean }> = []
    for (const d of dirents) {
      if (d.isSymbolicLink()) continue
      const childRel = relDir ? `${relDir}\\${d.name}` : d.name
      if (shouldIgnore(d.name, childRel, ignoreSet)) continue
      const isDir = d.isDirectory()
      if (!isDir && !d.isFile()) continue
      candidates.push({
        name: d.name,
        childRel,
        fullChild: join(absDir, d.name),
        isDir,
      })
    }

    for (let i = 0; i < candidates.length; i += LSTAT_BATCH) {
      if (isCancelled()) {
        progress.status = 'cancelled'
        postProgress({ ...progress })
        parentPort?.postMessage({ type: 'cancelled' })
        return
      }

      const slice = candidates.slice(i, i + LSTAT_BATCH)
      const stats = await Promise.all(
        slice.map(async item => {
          try {
            const st = await lstat(item.fullChild)
            return { item, ok: true as const, size: st.size, mtimeMs: Math.round(st.mtimeMs) }
          } catch {
            return { item, ok: false as const, size: 0, mtimeMs: 0 }
          }
        }),
      )

      for (const r of stats) {
        if (r.item.isDir) {
          dirCount++
          rows.push({
            relPath: r.item.childRel,
            parentPath: relDir,
            name: r.item.name,
            nameLower: r.item.name.toLowerCase(),
            isDir: 1,
            sizeBytes: 0,
            mtimeMs: r.ok ? r.mtimeMs : 0,
            ext: '',
          })
          stack.push(r.item.childRel)
        } else if (r.ok) {
          fileCount++
          totalBytes += r.size
          rows.push({
            relPath: r.item.childRel,
            parentPath: relDir,
            name: r.item.name,
            nameLower: r.item.name.toLowerCase(),
            isDir: 0,
            sizeBytes: r.size,
            mtimeMs: r.mtimeMs,
            ext: extname(r.item.name).toLowerCase(),
          })
          accumulateAncestors(relDir, r.size, dirSizes)
        }
      }

      maybeEmitProgress(relDir || '\\')
    }
  }

  if (isCancelled()) {
    progress.status = 'cancelled'
    postProgress({ ...progress })
    parentPort?.postMessage({ type: 'cancelled' })
    return
  }

  // Apply rolled-up directory sizes
  for (const row of rows) {
    if (row.isDir === 1) {
      row.sizeBytes = dirSizes.get(row.relPath) ?? 0
    }
  }

  maybeEmitProgress('SQLite...', true)

  // Atomic SQLite write on worker thread (zero main-thread blocking!)
  const indexedAt = new Date().toISOString()
  const db = createSqliteDatabase(dbPath)
  try {
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA temp_store = MEMORY;
      PRAGMA busy_timeout = 15000;
      PRAGMA cache_size = -32000;
    `)

    const delStmt = db.prepare('DELETE FROM file_entries WHERE disk_id = ?')
    const insStmt = db.prepare(
      `INSERT INTO file_entries (disk_id, rel_path, parent_path, name, name_lower, is_dir, size_bytes, mtime_ms, ext)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    const upsertMeta = db.prepare(
      `INSERT INTO disk_index_meta (disk_id, disk_path, last_indexed_at, file_count, dir_count, total_bytes)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(disk_id) DO UPDATE SET
         disk_path = excluded.disk_path,
         last_indexed_at = excluded.last_indexed_at,
         file_count = excluded.file_count,
         dir_count = excluded.dir_count,
         total_bytes = excluded.total_bytes`,
    )

    db.exec('BEGIN')
    try {
      delStmt.run(diskId)
      for (let i = 0; i < rows.length; i++) {
        if ((i & 4095) === 0 && isCancelled()) {
          db.exec('ROLLBACK')
          progress.status = 'cancelled'
          postProgress({ ...progress })
          parentPort?.postMessage({ type: 'cancelled' })
          return
        }
        const r = rows[i]
        insStmt.run(diskId, r.relPath, r.parentPath, r.name, r.nameLower, r.isDir, r.sizeBytes, r.mtimeMs, r.ext)
      }
      upsertMeta.run(diskId, diskPath, indexedAt, fileCount, dirCount, totalBytes)
      db.exec('COMMIT')
    } catch (err) {
      try {
        db.exec('ROLLBACK')
      } catch {
        // ignore rollback error
      }
      throw err
    }
  } finally {
    db.close()
  }

  const summary: IndexSummary = {
    diskId,
    lastIndexedAt: indexedAt,
    fileCount,
    dirCount,
    totalBytes,
  }
  progress.status = 'completed'
  progress.scannedFiles = fileCount
  progress.scannedDirs = dirCount
  progress.scannedBytes = totalBytes
  progress.currentPath = ''
  postProgress({ ...progress })
  parentPort?.postMessage({ type: 'done', summary })
}

void run()
  .catch(err => {
    const msg = (err as Error)?.message || String(err)
    parentPort?.postMessage({
      type: 'error',
      error: msg,
    })
  })
  .finally(() => {
    parentPort?.close()
  })
