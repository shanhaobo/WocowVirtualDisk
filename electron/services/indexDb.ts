import { lstat, readdir } from 'node:fs/promises'
import { extname, join } from 'node:path'
import type { DatabaseSync as DatabaseSyncType } from 'node:sqlite'
import type { BrowseEntry, IndexProgress, IndexSummary } from '../../src/shared/types'
import type { HelperClient } from './helperClient'

function createSqliteDatabase(dbPath: string): DatabaseSyncType {
  const sqliteMod = process.getBuiltinModule?.('node:sqlite') as
    | { DatabaseSync: new (path: string) => DatabaseSyncType }
    | undefined
  if (!sqliteMod?.DatabaseSync) {
    throw new Error('当前运行时不支持内置 node:sqlite 模块')
  }
  return new sqliteMod.DatabaseSync(dbPath)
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

export class IndexDatabase {
  private readonly db: DatabaseSyncType
  private readonly activeJobs = new Map<string, { cancelled: boolean; progress: IndexProgress }>()

  constructor(
    dbPath: string,
    private readonly onProgress?: (progress: IndexProgress) => void,
  ) {
    this.db = createSqliteDatabase(dbPath)
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA temp_store = MEMORY;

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
    }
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

    const ignoreSet = new Set(ignorePatterns.map(p => p.trim().toLowerCase()).filter(Boolean))
    const jobState = {
      cancelled: false,
      progress: {
        diskId,
        diskPath,
        status: 'running' as const,
        scannedFiles: 0,
        scannedDirs: 0,
        scannedBytes: 0,
        currentPath: '',
      } as IndexProgress,
    }
    this.activeJobs.set(diskId, jobState)
    this.emitProgress(jobState.progress)

    const rows: RawFileRow[] = []
    const dirSizes = new Map<string, number>()
    let fileCount = 0
    let dirCount = 0
    let totalBytes = 0
    let lastEmit = Date.now()
    let useHelperFs = false
    let dirsVisited = 0

    const normalizedRoot = rootPath.endsWith('\\') ? rootPath : `${rootPath}\\`

    // Test direct fs access first; if EACCES on \\?\Volume{...}\ switch to helper fsListDir
    try {
      await readdir(normalizedRoot)
    } catch {
      if (helperClient) {
        useHelperFs = true
      } else {
        jobState.progress.status = 'error'
        jobState.progress.error = '无法访问虚拟磁盘根目录'
        this.emitProgress(jobState.progress)
        this.activeJobs.delete(diskId)
        throw new Error('无法访问虚拟磁盘根目录')
      }
    }

    const stack: string[] = ['']
    try {
      while (stack.length > 0) {
        if (jobState.cancelled) {
          jobState.progress.status = 'cancelled'
          this.emitProgress(jobState.progress)
          return null
        }

        const relDir = stack.pop()!
        dirsVisited++
        if (dirsVisited % 80 === 0) {
          await new Promise<void>(resolve => setImmediate(resolve))
        }

        const now = Date.now()
        if (now - lastEmit >= 250) {
          lastEmit = now
          jobState.progress.scannedFiles = fileCount
          jobState.progress.scannedDirs = dirCount
          jobState.progress.scannedBytes = totalBytes
          jobState.progress.currentPath = relDir || '\\'
          this.emitProgress(jobState.progress)
        }

        if (useHelperFs && helperClient) {
          try {
            const res = await helperClient.invoke<HelperFsListResponse>('fsListDir', {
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

        for (const d of dirents) {
          const childRel = relDir ? `${relDir}\\${d.name}` : d.name
          if (shouldIgnore(d.name, childRel, ignoreSet)) continue
          if (d.isSymbolicLink()) continue

          const fullChild = join(absDir, d.name)
          if (d.isDirectory()) {
            dirCount++
            let mtimeMs = 0
            try {
              const st = await lstat(fullChild)
              mtimeMs = Math.round(st.mtimeMs)
            } catch {
              // ignore
            }
            rows.push({
              relPath: childRel,
              parentPath: relDir,
              name: d.name,
              nameLower: d.name.toLowerCase(),
              isDir: 1,
              sizeBytes: 0,
              mtimeMs,
              ext: '',
            })
            stack.push(childRel)
          } else if (d.isFile()) {
            let size = 0
            let mtimeMs = 0
            try {
              const st = await lstat(fullChild)
              size = st.size
              mtimeMs = Math.round(st.mtimeMs)
            } catch {
              continue
            }
            fileCount++
            totalBytes += size
            rows.push({
              relPath: childRel,
              parentPath: relDir,
              name: d.name,
              nameLower: d.name.toLowerCase(),
              isDir: 0,
              sizeBytes: size,
              mtimeMs,
              ext: extname(d.name).toLowerCase(),
            })
            accumulateAncestors(relDir, size, dirSizes)
          }
        }
      }

      if (jobState.cancelled) {
        jobState.progress.status = 'cancelled'
        this.emitProgress(jobState.progress)
        return null
      }

      // Apply rolled-up directory sizes
      for (const row of rows) {
        if (row.isDir === 1) {
          row.sizeBytes = dirSizes.get(row.relPath) ?? 0
        }
      }

      // Atomic SQLite write
      const indexedAt = new Date().toISOString()
      const delStmt = this.db.prepare('DELETE FROM file_entries WHERE disk_id = ?')
      const insStmt = this.db.prepare(
        `INSERT INTO file_entries (disk_id, rel_path, parent_path, name, name_lower, is_dir, size_bytes, mtime_ms, ext)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      const upsertMeta = this.db.prepare(
        `INSERT INTO disk_index_meta (disk_id, disk_path, last_indexed_at, file_count, dir_count, total_bytes)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(disk_id) DO UPDATE SET
           disk_path = excluded.disk_path,
           last_indexed_at = excluded.last_indexed_at,
           file_count = excluded.file_count,
           dir_count = excluded.dir_count,
           total_bytes = excluded.total_bytes`,
      )

      this.db.exec('BEGIN')
      try {
        delStmt.run(diskId)
        for (const r of rows) {
          insStmt.run(diskId, r.relPath, r.parentPath, r.name, r.nameLower, r.isDir, r.sizeBytes, r.mtimeMs, r.ext)
        }
        upsertMeta.run(diskId, diskPath, indexedAt, fileCount, dirCount, totalBytes)
        this.db.exec('COMMIT')
      } catch (err) {
        this.db.exec('ROLLBACK')
        throw err
      }

      jobState.progress.status = 'completed'
      jobState.progress.scannedFiles = fileCount
      jobState.progress.scannedDirs = dirCount
      jobState.progress.scannedBytes = totalBytes
      jobState.progress.currentPath = ''
      this.emitProgress(jobState.progress)

      return {
        diskId,
        lastIndexedAt: indexedAt,
        fileCount,
        dirCount,
        totalBytes,
      }
    } catch (err) {
      jobState.progress.status = 'error'
      jobState.progress.error = (err as Error).message
      this.emitProgress(jobState.progress)
      throw err
    } finally {
      this.activeJobs.delete(diskId)
    }
  }

  private emitProgress(progress: IndexProgress): void {
    this.onProgress?.({ ...progress })
  }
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
