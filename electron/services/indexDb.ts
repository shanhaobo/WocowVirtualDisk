import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync as DatabaseSyncType } from 'node:sqlite'
import { Worker } from 'node:worker_threads'
import type { BrowseEntry, IndexProgress, IndexSummary } from '../../src/shared/types'
import type { HelperClient } from './helperClient'

const HELPER_PIPE_PATH = '\\\\.\\pipe\\WocowVirtualDiskHelper'

function createSqliteDatabase(dbPath: string): DatabaseSyncType {
  const sqliteMod = process.getBuiltinModule?.('node:sqlite') as
    | { DatabaseSync: new (path: string) => DatabaseSyncType }
    | undefined
  if (!sqliteMod?.DatabaseSync) {
    throw new Error('当前运行时不支持内置 node:sqlite 模块')
  }
  return new sqliteMod.DatabaseSync(dbPath)
}

function resolveIndexWorkerScript(): { scriptPath: string; execArgv?: string[] } {
  if (typeof __dirname !== 'undefined') {
    if (__dirname.includes('app.asar')) {
      const unpacked = join(__dirname.replace(/app\.asar(?!\.unpacked)/, 'app.asar.unpacked'), 'indexWorker.cjs')
      if (existsSync(unpacked)) return { scriptPath: unpacked }
    }
    const sibling = join(__dirname, 'indexWorker.cjs')
    if (existsSync(sibling)) return { scriptPath: sibling }
  }
  const built = join(process.cwd(), 'dist-electron', 'indexWorker.cjs')
  if (existsSync(built)) return { scriptPath: built }
  const tsSrc = join(process.cwd(), 'electron', 'indexWorker.ts')
  return { scriptPath: tsSrc, execArgv: ['--experimental-transform-types'] }
}

interface ActiveIndexJob {
  worker: Worker
  cancelArr: Int32Array
  cancelled: boolean
  progress: IndexProgress
}

export class IndexDatabase {
  private readonly dbPath: string
  private readonly db: DatabaseSyncType
  private readonly activeJobs = new Map<string, ActiveIndexJob>()

  constructor(
    dbPath: string,
    private readonly onProgress?: (progress: IndexProgress) => void,
  ) {
    this.dbPath = dbPath
    this.db = createSqliteDatabase(dbPath)
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA temp_store = MEMORY;
      PRAGMA busy_timeout = 10000;

      CREATE TABLE IF NOT EXISTS disk_index_meta (
        disk_id TEXT PRIMARY KEY,
        disk_path TEXT NOT NULL,
        last_indexed_at TEXT NOT NULL,
        file_count INTEGER NOT NULL,
        dir_count INTEGER NOT NULL,
        total_bytes INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS file_entries (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        disk_id TEXT NOT NULL,
        rel_path TEXT NOT NULL,
        parent_path TEXT NOT NULL,
        name TEXT NOT NULL,
        name_lower TEXT NOT NULL,
        is_dir INTEGER NOT NULL,
        size_bytes INTEGER NOT NULL,
        mtime_ms INTEGER NOT NULL,
        ext TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_entries_disk_parent
        ON file_entries(disk_id, parent_path, is_dir DESC, size_bytes DESC);

      CREATE INDEX IF NOT EXISTS idx_entries_name_lower
        ON file_entries(name_lower);
    `)
  }

  close(): void {
    for (const job of this.activeJobs.values()) {
      job.cancelled = true
      Atomics.store(job.cancelArr, 0, 1)
      try {
        job.worker.postMessage({ type: 'cancel' })
        void job.worker.terminate()
      } catch {
        // ignore
      }
    }
    this.activeJobs.clear()
    this.db.close()
  }

  getActiveJobs(): IndexProgress[] {
    return Array.from(this.activeJobs.values()).map(j => ({ ...j.progress }))
  }

  isIndexing(diskId: string): boolean {
    return this.activeJobs.has(diskId)
  }

  cancelIndexing(diskId: string): void {
    const job = this.activeJobs.get(diskId)
    if (job) {
      job.cancelled = true
      Atomics.store(job.cancelArr, 0, 1)
      try {
        job.worker.postMessage({ type: 'cancel' })
      } catch {
        // ignore
      }
    }
  }

  getAllSummaries(): Map<string, IndexSummary> {
    const rows = this.db
      .prepare('SELECT disk_id, last_indexed_at, file_count, dir_count, total_bytes FROM disk_index_meta')
      .all() as Array<{
        disk_id: string
        last_indexed_at: string
        file_count: number
        dir_count: number
        total_bytes: number
      }>
    const map = new Map<string, IndexSummary>()
    for (const r of rows) {
      map.set(r.disk_id, {
        diskId: r.disk_id,
        lastIndexedAt: r.last_indexed_at,
        fileCount: Number(r.file_count),
        dirCount: Number(r.dir_count),
        totalBytes: Number(r.total_bytes),
      })
    }
    return map
  }

  getSummary(diskId: string): IndexSummary | undefined {
    const r = this.db
      .prepare('SELECT disk_id, last_indexed_at, file_count, dir_count, total_bytes FROM disk_index_meta WHERE disk_id = ?')
      .get(diskId) as
      | { disk_id: string; last_indexed_at: string; file_count: number; dir_count: number; total_bytes: number }
      | undefined
    if (!r) return undefined
    return {
      diskId: r.disk_id,
      lastIndexedAt: r.last_indexed_at,
      fileCount: Number(r.file_count),
      dirCount: Number(r.dir_count),
      totalBytes: Number(r.total_bytes),
    }
  }

  browse(diskId: string, parentPath: string): { entries: BrowseEntry[]; parentTotalBytes: number; lastIndexedAt?: string } {
    const cleanParent = normalizeRelPath(parentPath)
    const rows = this.db
      .prepare(
        `SELECT rel_path, parent_path, name, is_dir, size_bytes, mtime_ms, ext
         FROM file_entries
         WHERE disk_id = ? AND parent_path = ?
         ORDER BY is_dir DESC, size_bytes DESC, name_lower ASC
         LIMIT 5000`,
      )
      .all(diskId, cleanParent) as Array<{
        rel_path: string
        parent_path: string
        name: string
        is_dir: number
        size_bytes: number
        mtime_ms: number
        ext: string
      }>

    const entries: BrowseEntry[] = rows.map(r => ({
      relPath: r.rel_path,
      parentPath: r.parent_path,
      name: r.name,
      isDir: r.is_dir === 1,
      sizeBytes: Number(r.size_bytes),
      mtimeMs: Number(r.mtime_ms),
      ext: r.ext,
    }))

    let parentTotalBytes = 0
    for (const e of entries) parentTotalBytes += e.sizeBytes
    const summary = this.getSummary(diskId)
    return {
      entries,
      parentTotalBytes,
      lastIndexedAt: summary?.lastIndexedAt,
    }
  }

  getFolderSizeMap(diskId: string, parentPath: string): Map<string, number> {
    const cleanParent = normalizeRelPath(parentPath)
    const rows = this.db
      .prepare('SELECT name_lower, size_bytes FROM file_entries WHERE disk_id = ? AND parent_path = ? AND is_dir = 1')
      .all(diskId, cleanParent) as Array<{ name_lower: string; size_bytes: number }>
    const map = new Map<string, number>()
    for (const r of rows) {
      map.set(r.name_lower, Number(r.size_bytes))
    }
    return map
  }

  searchGlobal(
    query: string,
    opts: { diskId?: string; limit?: number } = {},
  ): Array<BrowseEntry & { diskId: string }> {
    const trimmed = query.trim().toLowerCase()
    if (!trimmed) return []
    const limit = Math.min(Math.max(opts.limit ?? 200, 1), 1000)
    const tokens = trimmed.split(/\s+/).filter(Boolean)
    const clauses: string[] = []
    const params: Array<string | number> = []

    if (opts.diskId) {
      clauses.push('disk_id = ?')
      params.push(opts.diskId)
    }
    for (const token of tokens) {
      clauses.push('name_lower LIKE ?')
      params.push(`%${token}%`)
    }
    params.push(limit)

    const sql = `
      SELECT disk_id, rel_path, parent_path, name, is_dir, size_bytes, mtime_ms, ext
      FROM file_entries
      WHERE ${clauses.join(' AND ')}
      ORDER BY is_dir DESC, size_bytes DESC, name_lower ASC
      LIMIT ?
    `
    const rows = this.db.prepare(sql).all(...params) as Array<{
      disk_id: string
      rel_path: string
      parent_path: string
      name: string
      is_dir: number
      size_bytes: number
      mtime_ms: number
      ext: string
    }>

    return rows.map(r => ({
      diskId: r.disk_id,
      relPath: r.rel_path,
      parentPath: r.parent_path,
      name: r.name,
      isDir: r.is_dir === 1,
      sizeBytes: Number(r.size_bytes),
      mtimeMs: Number(r.mtime_ms),
      ext: r.ext,
    }))
  }

  renameDisk(oldId: string, newId: string, newPath: string): void {
    this.db.exec('BEGIN')
    try {
      this.db.prepare('UPDATE disk_index_meta SET disk_id = ?, disk_path = ? WHERE disk_id = ?').run(newId, newPath, oldId)
      this.db.prepare('UPDATE file_entries SET disk_id = ? WHERE disk_id = ?').run(newId, oldId)
      this.db.exec('COMMIT')
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }
  }

  deleteDisk(diskId: string): void {
    this.cancelIndexing(diskId)
    this.db.exec('BEGIN')
    try {
      this.db.prepare('DELETE FROM file_entries WHERE disk_id = ?').run(diskId)
      this.db.prepare('DELETE FROM disk_index_meta WHERE disk_id = ?').run(diskId)
      this.db.exec('COMMIT')
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }
  }

  async indexRoot(params: {
    diskId: string
    diskPath: string
    rootPath: string
    ignorePatterns: string[]
    helperClient?: HelperClient
  }): Promise<IndexSummary | null> {
    const { diskId, diskPath, rootPath, ignorePatterns, helperClient } = params
    if (this.activeJobs.has(diskId)) {
      return null
    }

    const cancelSab = new SharedArrayBuffer(4)
    const cancelArr = new Int32Array(cancelSab)
    const { scriptPath, execArgv } = resolveIndexWorkerScript()

    const initialProgress: IndexProgress = {
      diskId,
      diskPath,
      status: 'running',
      scannedFiles: 0,
      scannedDirs: 0,
      scannedBytes: 0,
      currentPath: '',
    }

    return new Promise<IndexSummary | null>((resolve, reject) => {
      let settled = false
      let workerRef: Worker | null = null
      const finish = (err: Error | null, result?: IndexSummary | null) => {
        if (settled) return
        settled = true
        this.activeJobs.delete(diskId)
        if (workerRef) {
          workerRef.unref()
          void workerRef.terminate().catch(() => {})
        }
        if (err) reject(err)
        else resolve(result ?? null)
      }

      const worker = new Worker(scriptPath, {
        workerData: {
          dbPath: this.dbPath,
          diskId,
          diskPath,
          rootPath,
          ignorePatterns,
          pipePath: helperClient ? HELPER_PIPE_PATH : undefined,
          cancelSab,
        },
        ...(execArgv ? { execArgv } : {}),
      })
      workerRef = worker

      const job: ActiveIndexJob = {
        worker,
        cancelArr,
        cancelled: false,
        progress: initialProgress,
      }
      this.activeJobs.set(diskId, job)
      this.emitProgress(job.progress)

      worker.on('message', (msg: { type: string; progress?: IndexProgress; summary?: IndexSummary; error?: string }) => {
        if (msg.type === 'progress' && msg.progress) {
          job.progress = msg.progress
          this.emitProgress(job.progress)
        } else if (msg.type === 'done') {
          finish(null, msg.summary ?? null)
        } else if (msg.type === 'cancelled') {
          finish(null, null)
        } else if (msg.type === 'error') {
          job.progress = { ...job.progress, status: 'error', error: msg.error || '索引失败' }
          this.emitProgress(job.progress)
          finish(new Error(msg.error || '索引失败'))
        }
      })

      worker.on('error', err => {
        job.progress = { ...job.progress, status: 'error', error: err.message }
        this.emitProgress(job.progress)
        finish(err)
      })

      worker.on('exit', code => {
        if (!settled) {
          if (job.cancelled) {
            job.progress = { ...job.progress, status: 'cancelled' }
            this.emitProgress(job.progress)
            finish(null, null)
          } else if (code !== 0) {
            const err = new Error(`索引工作线程异常退出 (code=${code})`)
            job.progress = { ...job.progress, status: 'error', error: err.message }
            this.emitProgress(job.progress)
            finish(err)
          } else {
            finish(null, null)
          }
        }
      })
    })
  }

  private emitProgress(progress: IndexProgress): void {
    this.onProgress?.({ ...progress })
  }
}

function normalizeRelPath(p: string): string {
  return p.trim().replace(/\//g, '\\').replace(/^\\+/, '').replace(/\\+$/, '')
}
