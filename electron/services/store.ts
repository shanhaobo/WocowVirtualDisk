import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import {
  createDefaultConfig,
  normalizeDiskId,
  type AppConfig,
  type DiskMetadata,
} from '../../src/shared/types.ts'

function atomicWrite(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true })
  const tmp = `${filePath}.${randomUUID()}.tmp`
  try {
    writeFileSync(tmp, content, { encoding: 'utf8', flag: 'wx', flush: true })
    renameSync(tmp, filePath)
  } finally {
    rmSync(tmp, { force: true })
  }
}

export class ConfigStore {
  private config: AppConfig

  constructor(private readonly configPath: string) {
    this.config = this.load()
  }

  private load(): AppConfig {
    const defaults = createDefaultConfig()
    if (!existsSync(this.configPath)) {
      atomicWrite(this.configPath, JSON.stringify(defaults, null, 2))
      return defaults
    }
    try {
      const raw = readFileSync(this.configPath, 'utf8').replace(/^\uFEFF/, '')
      const parsed = JSON.parse(raw) as Partial<AppConfig>
      return {
        watchDirs: Array.isArray(parsed.watchDirs) ? parsed.watchDirs.filter(Boolean) : defaults.watchDirs,
        manualPaths: Array.isArray(parsed.manualPaths) ? parsed.manualPaths.filter(Boolean) : [],
        diskMeta: parsed.diskMeta && typeof parsed.diskMeta === 'object' ? parsed.diskMeta : {},
        indexIgnorePatterns: Array.isArray(parsed.indexIgnorePatterns)
          ? parsed.indexIgnorePatterns
          : defaults.indexIgnorePatterns,
        autoIndexOnMount: parsed.autoIndexOnMount ?? defaults.autoIndexOnMount,
        theme: parsed.theme === 'light' || parsed.theme === 'dark' ? parsed.theme : 'system',
        language:
          parsed.language === 'zh-CN' ||
          parsed.language === 'en' ||
          parsed.language === 'ja' ||
          parsed.language === 'fr' ||
          parsed.language === 'es'
            ? parsed.language
            : 'auto',
        minimizeToTray: parsed.minimizeToTray ?? true,
        closeBehavior:
          parsed.closeBehavior === 'tray' || parsed.closeBehavior === 'exit' || parsed.closeBehavior === 'ask'
            ? parsed.closeBehavior
            : 'ask',
        startWithWindows: parsed.startWithWindows ?? false,
      }
    } catch {
      return defaults
    }
  }

  get(): AppConfig {
    return structuredClone(this.config)
  }

  save(): void {
    atomicWrite(this.configPath, JSON.stringify(this.config, null, 2))
  }

  patchConfig(patch: Partial<AppConfig>): AppConfig {
    this.config = {
      ...this.config,
      ...patch,
      watchDirs: patch.watchDirs ? dedupePaths(patch.watchDirs) : this.config.watchDirs,
      manualPaths: patch.manualPaths ? dedupePaths(patch.manualPaths) : this.config.manualPaths,
      diskMeta: patch.diskMeta ?? this.config.diskMeta,
    }
    this.save()
    return this.get()
  }

  addWatchDir(dirPath: string): AppConfig {
    const clean = dirPath.trim().replace(/\//g, '\\').replace(/\\+$/, '')
    if (!clean) return this.get()
    return this.patchConfig({ watchDirs: [...this.config.watchDirs, clean] })
  }

  removeWatchDir(dirPath: string): AppConfig {
    const target = normalizeDiskId(dirPath)
    return this.patchConfig({
      watchDirs: this.config.watchDirs.filter(d => normalizeDiskId(d) !== target),
    })
  }

  addManualPath(filePath: string): AppConfig {
    const clean = filePath.trim().replace(/\//g, '\\').replace(/\\+$/, '')
    if (!clean) return this.get()
    return this.patchConfig({ manualPaths: [...this.config.manualPaths, clean] })
  }

  removeManualPath(filePath: string): AppConfig {
    const target = normalizeDiskId(filePath)
    return this.patchConfig({
      manualPaths: this.config.manualPaths.filter(p => normalizeDiskId(p) !== target),
    })
  }

  getDiskMeta(filePath: string): DiskMetadata {
    return this.config.diskMeta[normalizeDiskId(filePath)] ?? {}
  }

  updateDiskMeta(filePath: string, patch: Partial<DiskMetadata>): DiskMetadata {
    const key = normalizeDiskId(filePath)
    const merged: DiskMetadata = {
      ...(this.config.diskMeta[key] ?? {}),
      ...patch,
    }
    if (merged.preferredDriveLetter === '') delete merged.preferredDriveLetter
    if (merged.preferredMountPath === '') delete merged.preferredMountPath
    this.config.diskMeta[key] = merged
    this.save()
    return merged
  }

  renameDiskMeta(oldPath: string, newPath: string): void {
    const oldKey = normalizeDiskId(oldPath)
    const newKey = normalizeDiskId(newPath)
    if (this.config.diskMeta[oldKey]) {
      this.config.diskMeta[newKey] = this.config.diskMeta[oldKey]
      delete this.config.diskMeta[oldKey]
    }
    this.config.manualPaths = this.config.manualPaths.map(p =>
      normalizeDiskId(p) === oldKey ? newPath : p,
    )
    this.save()
  }

  deleteDiskMeta(filePath: string): void {
    const key = normalizeDiskId(filePath)
    delete this.config.diskMeta[key]
    this.config.manualPaths = this.config.manualPaths.filter(p => normalizeDiskId(p) !== key)
    this.save()
  }
}

function dedupePaths(items: string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of items) {
    const clean = item.trim().replace(/\//g, '\\').replace(/\\+$/, '')
    if (!clean) continue
    const key = clean.toLowerCase()
    if (!seen.has(key)) {
      seen.add(key)
      out.push(clean)
    }
  }
  return out
}
