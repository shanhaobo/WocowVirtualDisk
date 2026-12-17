import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, renameSync, rmSync, statSync, watch, writeFileSync, type FSWatcher } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, extname, join } from 'node:path'
import {
  normalizeDiskId,
  type ConvertDiskOptions,
  type CreateDiskOptions,
  type CreateDiskProgress,
  type DiskEntry,
  type DiskFormat,
  type DiskSource,
  type GlobalSearchResult,
  type MountDiskOptions,
  type OptimizeDiskOptions,
  type RenameDiskOptions,
  type ResizeDiskOptions,
  type VhdType,
  type VolumeInfo,
} from '../../src/shared/types'
import type { HelperClient } from './helperClient'
import type { IndexDatabase } from './indexDb'
import { resolveLiveRoot } from './previewService'
import type { ConfigStore } from './store'

interface RawInspectDisk {
  path: string
  format: string
  exists: boolean
  hostFileSizeBytes: number
  logicalSizeBytes: number
  vhdType: string
  parentPath?: string | null
  attached: boolean
  isOffline: boolean
  readOnly: boolean
  diskNumber?: number | null
  volumes: VolumeInfo[]
  lastModifiedMs?: number | null
}

interface InspectAllResult {
  disks: RawInspectDisk[]
  availableDriveLetters: string[]
  hasHyperV: boolean
}

const VALID_EXTS = new Set(['.vhdx', '.vhd', '.iso'])

function formatFromExt(filePath: string): DiskFormat | null {
  const ext = extname(filePath).toLowerCase()
  if (ext === '.vhdx') return 'vhdx'
  if (ext === '.vhd') return 'vhd'
  if (ext === '.iso') return 'iso'
  return null
}

function scanDirectoryForImages(dirPath: string, maxDepth = 2): string[] {
  const results: string[] = []
  if (!existsSync(dirPath)) return results

  const walk = (current: string, depth: number) => {
    let items
    try {
      items = readdirSync(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const item of items) {
      const full = join(current, item.name)
      if (item.isFile()) {
        if (VALID_EXTS.has(extname(item.name).toLowerCase())) {
          results.push(full)
        }
      } else if (item.isDirectory() && depth < maxDepth) {
        if (item.name.startsWith('$') || item.name === 'System Volume Information') continue
        walk(full, depth + 1)
      }
    }
  }

  walk(dirPath, 0)
  return results
}

export class DiskManager {
  private disks: DiskEntry[] = []
  private availableDriveLetters: string[] = []
  private readonly silentSessions = new Map<string, { path: string; guidPath: string }>()
  private readonly watchers: FSWatcher[] = []
  private watchDebounce: ReturnType<typeof setTimeout> | null = null
  private activeCreateCancelFile: string | null = null

  constructor(
    private readonly store: ConfigStore,
    private readonly helper: HelperClient,
    private readonly indexDb: IndexDatabase,
    private readonly onChanged: () => void,
    private readonly onCreateProgress?: (progress: CreateDiskProgress) => void,
  ) {
    this.setupWatchers()
  }

  dispose(): void {
    for (const w of this.watchers) {
      try { w.close() } catch { /* ignore */ }
    }
    this.watchers.length = 0
    if (this.watchDebounce) clearTimeout(this.watchDebounce)
  }

  setupWatchers(): void {
    this.dispose()
    const cfg = this.store.get()
    for (const dir of cfg.watchDirs) {
      if (!existsSync(dir)) continue
      try {
        const watcher = watch(dir, { persistent: false }, (_evt, filename) => {
          if (filename && !VALID_EXTS.has(extname(String(filename)).toLowerCase())) return
          if (this.watchDebounce) clearTimeout(this.watchDebounce)
          this.watchDebounce = setTimeout(() => {
            void this.refresh().then(() => this.onChanged()).catch(() => {})
          }, 800)
        })
        this.watchers.push(watcher)
      } catch {
        // ignore unwatchable dir
      }
    }
  }

  getCachedDisks(): DiskEntry[] {
    return this.disks
  }

  getAvailableDriveLetters(): string[] {
    return this.availableDriveLetters
  }

  getDiskById(diskId: string): DiskEntry | undefined {
    const norm = normalizeDiskId(diskId)
    return this.disks.find(d => d.id === norm)
  }

  async refresh(): Promise<DiskEntry[]> {
    const cfg = this.store.get()
    const sourceMap = new Map<string, { path: string; source: DiskSource }>()

    for (const dir of cfg.watchDirs) {
      for (const file of scanDirectoryForImages(dir)) {
        const id = normalizeDiskId(file)
        if (!sourceMap.has(id)) {
          sourceMap.set(id, { path: file, source: 'watched' })
        }
      }
    }

    for (const file of cfg.manualPaths) {
      const id = normalizeDiskId(file)
      if (!sourceMap.has(id) && formatFromExt(file)) {
        sourceMap.set(id, { path: file, source: 'manual' })
      }
    }

    const knownPaths = Array.from(sourceMap.values()).map(v => v.path)
    let inspected: InspectAllResult = { disks: [], availableDriveLetters: [], hasHyperV: false }
    try {
      inspected = await this.helper.invoke<InspectAllResult>(
        'inspectAll',
        { knownPaths },
        { requiresElevation: false, timeoutMs: 30_000 },
      )
    } catch {
      // Fallback to basic local stat if PowerShell fails
      inspected = {
        disks: knownPaths.map(p => this.statFallback(p)),
        availableDriveLetters: [],
        hasHyperV: false,
      }
    }

    this.availableDriveLetters = inspected.availableDriveLetters ?? []
    const summaries = this.indexDb.getAllSummaries()
    const merged: DiskEntry[] = []

    for (const raw of inspected.disks ?? []) {
      const format = (formatFromExt(raw.path) || (raw.format as DiskFormat)) || 'vhdx'
      const id = normalizeDiskId(raw.path)
      const known = sourceMap.get(id)
      const meta = this.store.getDiskMeta(raw.path)
      const silent = this.silentSessions.get(id)

      const volumes = Array.isArray(raw.volumes) ? raw.volumes : []
      let primaryDriveLetter: string | undefined
      const mountPaths: string[] = []
      for (const v of volumes) {
        if (!primaryDriveLetter && v.driveLetter) {
          primaryDriveLetter = v.driveLetter.toUpperCase()
        }
        if (Array.isArray(v.mountPaths)) {
          for (const mp of v.mountPaths) {
            if (mp && !mountPaths.includes(mp)) mountPaths.push(mp)
          }
        }
      }

      // If a silent session was manually dismounted externally, clean it up
      if (silent && !raw.attached) {
        this.silentSessions.delete(id)
      }

      const isSilentNow = Boolean(this.silentSessions.get(id)) && !primaryDriveLetter && mountPaths.length === 0

      merged.push({
        id,
        path: raw.path,
        name: basename(raw.path),
        directory: dirname(raw.path),
        format,
        source: known ? known.source : 'attached',
        exists: raw.exists,
        hostFileSizeBytes: raw.hostFileSizeBytes ?? 0,
        logicalSizeBytes: raw.logicalSizeBytes ?? raw.hostFileSizeBytes ?? 0,
        vhdType: (raw.vhdType as VhdType) || (format === 'iso' ? 'ISO' : 'Unknown'),
        parentPath: raw.parentPath || undefined,
        attached: Boolean(raw.attached),
        isOffline: Boolean(raw.isOffline),
        readOnly: Boolean(raw.readOnly),
        diskNumber: raw.diskNumber ?? undefined,
        volumes,
        primaryDriveLetter,
        mountPaths,
        preferredDriveLetter: meta.preferredDriveLetter,
        preferredMountPath: meta.preferredMountPath,
        autoMountOnBoot: Boolean(meta.autoMountOnBoot),
        tags: meta.tags ?? [],
        notes: meta.notes ?? '',
        indexSummary: summaries.get(id),
        silentPreviewActive: isSilentNow,
        silentPreviewRoot: isSilentNow ? this.silentSessions.get(id)?.guidPath : undefined,
        lastModifiedMs: raw.lastModifiedMs ?? undefined,
      })
    }

    merged.sort((a, b) => {
      if (a.attached !== b.attached) return a.attached ? -1 : 1
      return a.name.localeCompare(b.name, 'zh-CN')
    })

    this.disks = merged
    return this.disks
  }

  private statFallback(filePath: string): RawInspectDisk {
    const format = formatFromExt(filePath) ?? 'vhdx'
    let exists = false
    let size = 0
    let mtimeMs: number | null = null
    try {
      const st = statSync(filePath)
      exists = true
      size = st.size
      mtimeMs = Math.round(st.mtimeMs)
    } catch {
      // missing
    }
    return {
      path: filePath,
      format,
      exists,
      hostFileSizeBytes: size,
      logicalSizeBytes: size,
      vhdType: format === 'iso' ? 'ISO' : 'Unknown',
      attached: false,
      isOffline: false,
      readOnly: format === 'iso',
      volumes: [],
      lastModifiedMs: mtimeMs,
    }
  }

  async mountDisk(options: MountDiskOptions): Promise<DiskEntry> {
    const id = normalizeDiskId(options.path)
    // If currently in silent preview, dismount silent session first so we mount with user's RW/letter options cleanly
    if (this.silentSessions.has(id)) {
      await this.stopSilentPreview(options.path)
    }

    const meta = this.store.getDiskMeta(options.path)
    const driveLetter = options.noDriveLetter
      ? undefined
      : options.driveLetter !== undefined
        ? (options.driveLetter || undefined)
        : meta.preferredDriveLetter
    const mountPath = options.mountPath !== undefined ? (options.mountPath || undefined) : meta.preferredMountPath

    await this.helper.invoke(
      'mountDisk',
      {
        path: options.path,
        driveLetter: driveLetter || undefined,
        mountPath: mountPath || undefined,
        noDriveLetter: Boolean(options.noDriveLetter),
        readOnly: Boolean(options.readOnly),
        silentPreview: false,
      },
      { requiresElevation: true, timeoutMs: 60_000 },
    )

    if (options.driveLetter) {
      this.store.updateDiskMeta(options.path, { preferredDriveLetter: options.driveLetter.toUpperCase() })
    }
    if (options.mountPath) {
      this.store.updateDiskMeta(options.path, { preferredMountPath: options.mountPath })
    }

    await this.refresh()
    this.onChanged()

    const updated = this.getDiskById(id)
    if (!updated) throw new Error('挂载完成但未找到磁盘条目')

    if (this.store.get().autoIndexOnMount) {
      void this.triggerIndex(updated.id).catch(() => {})
    }
    return updated
  }

  async dismountDisk(diskPath: string): Promise<void> {
    const id = normalizeDiskId(diskPath)
    this.indexDb.cancelIndexing(id)
    this.silentSessions.delete(id)
    await this.helper.invoke('dismountDisk', { path: diskPath }, { requiresElevation: true, timeoutMs: 45_000 })
    await this.refresh()
    this.onChanged()
  }

  async startSilentPreview(diskPath: string): Promise<DiskEntry> {
    const id = normalizeDiskId(diskPath)
    const existing = this.getDiskById(id)
    if (existing?.attached && (existing.primaryDriveLetter || existing.mountPaths.length > 0)) {
      return existing
    }

    const res = await this.helper.invoke<{ guidPath?: string | null }>(
      'mountDisk',
      { path: diskPath, readOnly: true, silentPreview: true },
      { requiresElevation: true, timeoutMs: 60_000 },
    )

    if (!res.guidPath) {
      throw new Error('静默只读挂载成功，但未获取到卷路径（磁盘可能未初始化或无可用分区）')
    }
    this.silentSessions.set(id, { path: diskPath, guidPath: res.guidPath })
    await this.refresh()
    this.onChanged()

    const updated = this.getDiskById(id)
    if (!updated) throw new Error('未能定位预览中的虚拟磁盘')
    return updated
  }

  async stopSilentPreview(diskPath: string): Promise<void> {
    const id = normalizeDiskId(diskPath)
    if (!this.silentSessions.has(id)) return
    this.indexDb.cancelIndexing(id)
    this.silentSessions.delete(id)
    try {
      await this.helper.invoke('dismountDisk', { path: diskPath }, { requiresElevation: true, timeoutMs: 30_000 })
    } catch {
      // ignore if already detached
    }
    await this.refresh()
    this.onChanged()
  }

  async stopAllSilentPreviews(): Promise<void> {
    const sessions = Array.from(this.silentSessions.values())
    this.silentSessions.clear()
    for (const s of sessions) {
      try {
        await this.helper.invoke('dismountDisk', { path: s.path }, { requiresElevation: true, timeoutMs: 15_000 })
      } catch {
        // best effort cleanup
      }
    }
  }

  cancelCreateDisk(): void {
    if (this.activeCreateCancelFile) {
      try {
        writeFileSync(this.activeCreateCancelFile, 'cancel', 'utf8')
      } catch {
        // ignore
      }
    }
  }

  async createDisk(options: CreateDiskOptions): Promise<DiskEntry> {
    const idToken = randomUUID()
    const progressFile = join(tmpdir(), `wvd-create-prog-${idToken}.json`)
    const cancelFile = join(tmpdir(), `wvd-create-cancel-${idToken}.flag`)
    this.activeCreateCancelFile = cancelFile

    let lastRaw = ''
    const pollTimer = setInterval(() => {
      try {
        if (!existsSync(progressFile)) return
        const raw = readFileSync(progressFile, 'utf8')
        if (raw && raw !== lastRaw) {
          lastRaw = raw
          const prog = JSON.parse(raw) as CreateDiskProgress
          this.onCreateProgress?.(prog)
        }
      } catch {
        // ignore transient file replace race
      }
    }, 300)

    try {
      const res = await this.helper.invoke<{ disk: RawInspectDisk }>(
        'createDisk',
        { ...options, progressFile, cancelFile },
        { requiresElevation: true, timeoutMs: options.vhdType === 'Fixed' ? 43_200_000 : 600_000 },
      )
      const createdPath = res.disk.path
      if (options.driveLetter || options.mountPath) {
        this.store.updateDiskMeta(createdPath, {
          preferredDriveLetter: options.driveLetter ? options.driveLetter.toUpperCase() : undefined,
          preferredMountPath: options.mountPath || undefined,
        })
      }
      const cfg = this.store.get()
      const inWatch = cfg.watchDirs.some(d => normalizeDiskId(dirname(createdPath)).startsWith(normalizeDiskId(d)))
      if (!inWatch) {
        this.store.addManualPath(createdPath)
      }

      await this.refresh()
      this.onChanged()
      const created = this.getDiskById(createdPath)
      if (!created) throw new Error('Virtual disk created, but failed to refresh list')
      return created
    } finally {
      clearInterval(pollTimer)
      this.activeCreateCancelFile = null
      rmSync(progressFile, { force: true })
      rmSync(`${progressFile}.tmp`, { force: true })
      rmSync(cancelFile, { force: true })
    }
  }

  async optimizeDisk(options: OptimizeDiskOptions): Promise<{ savedBytes: number; beforeBytes: number; afterBytes: number }> {
    const id = normalizeDiskId(options.path)
    if (this.silentSessions.has(id)) {
      await this.stopSilentPreview(options.path)
    }
    const res = await this.helper.invoke<{ savedBytes: number; beforeBytes: number; afterBytes: number }>(
      'optimizeDisk',
      options,
      { requiresElevation: true, timeoutMs: 1_800_000 },
    )
    await this.refresh()
    this.onChanged()
    return res
  }

  async resizeDisk(options: ResizeDiskOptions): Promise<DiskEntry> {
    const id = normalizeDiskId(options.path)
    if (this.silentSessions.has(id)) {
      await this.stopSilentPreview(options.path)
    }
    await this.helper.invoke('resizeDisk', options, { requiresElevation: true, timeoutMs: 300_000 })
    await this.refresh()
    this.onChanged()
    const updated = this.getDiskById(id)
    if (!updated) throw new Error('扩容完成但未找到磁盘条目')
    return updated
  }

  async convertDisk(options: ConvertDiskOptions): Promise<DiskEntry> {
    const id = normalizeDiskId(options.sourcePath)
    if (this.silentSessions.has(id)) {
      await this.stopSilentPreview(options.sourcePath)
    }
    const res = await this.helper.invoke<{ disk: RawInspectDisk }>(
      'convertDisk',
      options,
      { requiresElevation: true, timeoutMs: 3_600_000 },
    )
    const dstPath = res.disk.path
    const cfg = this.store.get()
    const inWatch = cfg.watchDirs.some(d => normalizeDiskId(dirname(dstPath)).startsWith(normalizeDiskId(d)))
    if (!inWatch) {
      this.store.addManualPath(dstPath)
    }
    await this.refresh()
    this.onChanged()
    const created = this.getDiskById(dstPath)
    if (!created) throw new Error('转换完成但未找到目标磁盘')
    return created
  }

  async renameDisk(options: RenameDiskOptions): Promise<DiskEntry> {
    const id = normalizeDiskId(options.path)
    const disk = this.getDiskById(id)
    if (!disk) throw new Error('未找到指定磁盘')
    if (disk.attached) throw new Error('请先卸载虚拟磁盘再重命名')

    const ext = extname(disk.path)
    const trimmed = options.newName.trim()
    if (!trimmed || /[\\/:*?"<>|]/.test(trimmed)) {
      throw new Error('新文件名包含非法字符')
    }
    const finalName = trimmed.toLowerCase().endsWith(ext.toLowerCase()) ? trimmed : `${trimmed}${ext}`
    const newPath = join(dirname(disk.path), finalName)
    if (existsSync(newPath)) {
      throw new Error(`目标文件已存在: ${finalName}`)
    }

    renameSync(disk.path, newPath)
    this.store.renameDiskMeta(disk.path, newPath)
    this.indexDb.renameDisk(id, normalizeDiskId(newPath), newPath)
    await this.refresh()
    this.onChanged()
    const updated = this.getDiskById(newPath)
    if (!updated) throw new Error('重命名后刷新失败')
    return updated
  }

  async deleteDisk(diskPath: string, deleteFile: boolean): Promise<void> {
    const id = normalizeDiskId(diskPath)
    const disk = this.getDiskById(id)
    if (disk?.attached) {
      throw new Error('请先卸载虚拟磁盘后再执行删除')
    }
    if (deleteFile && existsSync(diskPath)) {
      rmSync(diskPath, { force: true })
    }
    this.store.deleteDiskMeta(diskPath)
    this.indexDb.deleteDisk(id)
    await this.refresh()
    this.onChanged()
  }

  async triggerIndex(diskId: string): Promise<void> {
    const disk = this.getDiskById(diskId)
    if (!disk) throw new Error('未找到虚拟磁盘')
    const root = resolveLiveRoot(disk)
    if (!root) {
      throw new Error('磁盘未挂载且未处于静默预览模式，无法扫描索引')
    }
    const cfg = this.store.get()
    await this.indexDb.indexRoot({
      diskId: disk.id,
      diskPath: disk.path,
      rootPath: root,
      ignorePatterns: cfg.indexIgnorePatterns,
      helperClient: this.helper,
    })
    await this.refresh()
    this.onChanged()
  }

  searchGlobal(query: string, diskId?: string): GlobalSearchResult[] {
    const hits = this.indexDb.searchGlobal(query, { diskId, limit: 250 })
    const diskMap = new Map(this.disks.map(d => [d.id, d]))
    return hits.map(h => {
      const disk = diskMap.get(h.diskId)
      return {
        diskId: h.diskId,
        diskName: disk?.name ?? basename(h.diskId),
        diskPath: disk?.path ?? h.diskId,
        format: disk?.format ?? 'vhdx',
        attached: Boolean(disk?.attached),
        driveLetter: disk?.primaryDriveLetter,
        relPath: h.relPath,
        parentPath: h.parentPath,
        name: h.name,
        isDir: h.isDir,
        sizeBytes: h.sizeBytes,
        mtimeMs: h.mtimeMs,
        ext: h.ext,
      }
    })
  }
}
