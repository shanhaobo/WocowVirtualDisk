export type DiskFormat = 'vhdx' | 'vhd' | 'iso'
export type DiskSource = 'watched' | 'manual' | 'attached'
export type VhdType = 'Dynamic' | 'Fixed' | 'Differencing' | 'ISO' | 'Unknown'
export type ThemeMode = 'system' | 'light' | 'dark'
export type CloseBehavior = 'ask' | 'tray' | 'exit'
export type LanguageSetting = 'auto' | 'zh-CN' | 'en' | 'ja' | 'fr' | 'es'
export type Locale = 'zh-CN' | 'en' | 'ja' | 'fr' | 'es'
export type PreviewSourceMode = 'indexed' | 'live'

export interface VolumeInfo {
  partitionNumber?: number
  driveLetter?: string
  mountPaths: string[]
  guidPath?: string
  label: string
  fileSystem: string
  totalBytes: number
  freeBytes: number
}

export interface ShareProtocols {
  webdav?: boolean
  smbName?: string
  smbUsername?: string
  smbPassword?: string
}

export interface DiskShareConfig extends ShareProtocols {
  port: number
  readOnly: boolean
  username: string
  password: string
  autoShareOnMount: boolean
}

export interface SavedPathShare extends ShareProtocols {
  id: string
  name: string
  rootPath: string
  port: number
  readOnly: boolean
  username: string
  password: string
  autoStart: boolean
}

export interface ActiveShareInfo extends ShareProtocols {
  id: string
  name: string
  rootPath: string
  diskId?: string
  port: number
  readOnly: boolean
  authEnabled: boolean
  username: string
  smbAccount?: string
  urls: string[]
  startedAt: string
}

export interface StartShareOptions extends ShareProtocols {
  diskId?: string
  rootPath?: string
  name?: string
  port: number
  readOnly: boolean
  username: string
  password: string
  autoShareOnMount: boolean
}

export interface DiskMetadata {
  preferredDriveLetter?: string
  preferredMountPath?: string
  autoMountOnBoot?: boolean
  tags?: string[]
  notes?: string
  shareConfig?: DiskShareConfig
}

export interface IndexSummary {
  diskId: string
  lastIndexedAt?: string
  fileCount: number
  dirCount: number
  totalBytes: number
}

export interface IndexProgress {
  diskId: string
  diskPath: string
  status: 'running' | 'completed' | 'cancelled' | 'error'
  scannedFiles: number
  scannedDirs: number
  scannedBytes: number
  currentPath: string
  error?: string
}

export interface DiskEntry {
  id: string
  path: string
  name: string
  directory: string
  format: DiskFormat
  source: DiskSource
  exists: boolean
  hostFileSizeBytes: number
  logicalSizeBytes: number
  vhdType: VhdType
  parentPath?: string
  attached: boolean
  isOffline: boolean
  readOnly: boolean
  diskNumber?: number
  volumes: VolumeInfo[]
  primaryDriveLetter?: string
  mountPaths: string[]
  preferredDriveLetter?: string
  preferredMountPath?: string
  autoMountOnBoot: boolean
  tags: string[]
  notes: string
  indexSummary?: IndexSummary
  silentPreviewActive: boolean
  silentPreviewRoot?: string
  shareConfig?: DiskShareConfig
  activeShare?: ActiveShareInfo
  lastModifiedMs?: number
}

export interface AppConfig {
  watchDirs: string[]
  manualPaths: string[]
  diskMeta: Record<string, DiskMetadata>
  indexIgnorePatterns: string[]
  autoIndexOnMount: boolean
  theme: ThemeMode
  language: LanguageSetting
  minimizeToTray: boolean
  closeBehavior: CloseBehavior
  startWithWindows: boolean
  customShares: SavedPathShare[]
}

export interface HelperStatus {
  installed: boolean
  running: boolean
  mode: 'service' | 'uac-fallback'
  taskName: string
  helperDir: string
  registeredHelperDir?: string
  pathMismatch: boolean
  pipeName: string
  version?: string
  lastError?: string
}

export interface CreateDiskOptions {
  name: string
  directory: string
  sizeGB: number
  format: 'vhdx' | 'vhd'
  vhdType: 'Dynamic' | 'Fixed'
  partitionStyle: 'GPT' | 'MBR'
  fileSystem: 'NTFS' | 'ReFS' | 'exFAT'
  volumeLabel: string
  driveLetter?: string
  mountPath?: string
  noDriveLetter?: boolean
  mountAfterCreate: boolean
  blockSizeBytes?: number
}

export type CreateDiskPhase = 'allocating' | 'initializing' | 'formatting' | 'mounting' | 'done' | 'cancelled'

export interface CreateDiskProgress {
  phase: CreateDiskPhase
  percent: number
  writtenBytes: number
  totalBytes: number
  speedBytesPerSec: number
  elapsedSeconds: number
  etaSeconds: number | null
}

export interface MountDiskOptions {
  path: string
  driveLetter?: string
  mountPath?: string
  noDriveLetter?: boolean
  readOnly?: boolean
}

export interface ResizeDiskOptions {
  path: string
  newSizeGB: number
  extendPartition: boolean
}

export interface OptimizeDiskOptions {
  path: string
  mode?: 'Full' | 'Quick'
}

export interface ConvertDiskOptions {
  sourcePath: string
  destinationPath: string
  targetFormat: 'vhdx' | 'vhd'
  targetType: 'Dynamic' | 'Fixed'
}

export interface RenameDiskOptions {
  path: string
  newName: string
}

export interface BrowseEntry {
  relPath: string
  parentPath: string
  name: string
  isDir: boolean
  sizeBytes: number
  mtimeMs: number
  ext: string
}

export interface BrowseResult {
  diskId: string
  mode: PreviewSourceMode
  currentPath: string
  parentTotalBytes: number
  entries: BrowseEntry[]
  lastIndexedAt?: string
  rootPath?: string
}

export interface GlobalSearchResult {
  diskId: string
  diskName: string
  diskPath: string
  format: DiskFormat
  attached: boolean
  driveLetter?: string
  relPath: string
  parentPath: string
  name: string
  isDir: boolean
  sizeBytes: number
  mtimeMs: number
  ext: string
}

export interface FilePreviewContent {
  kind: 'text' | 'image' | 'binary' | 'too-large' | 'unavailable'
  name: string
  relPath: string
  sizeBytes: number
  mtimeMs: number
  ext: string
  mimeType?: string
  text?: string
  truncated?: boolean
  dataUrl?: string
  message?: string
  canOpenNative: boolean
  canCopyOut: boolean
}

export interface OperationResult {
  ok: boolean
  message?: string
  data?: unknown
}

export type TransferMode = 'diff' | 'copy' | 'move' | 'mirror'
export type TransferPreset = 'small-files' | 'smb-nas' | 'large-hdd'

export interface TransferOptions {
  sourcePath: string
  destinationPath: string
  includeSourceFolder?: boolean
  mode: TransferMode
  preset: TransferPreset
  threads: number
  unbufferedIo: boolean
  smbCompress: boolean
  restartable: boolean
  fatTimeTolerance: boolean
  skipAcl: boolean
  quietFileLog: boolean
  retryCount: number
  retryWaitSec: number
  excludeDirs: string[]
}

export interface TransferProgress {
  jobId: string
  status: 'running' | 'completed' | 'completed-with-errors' | 'cancelled' | 'error'
  scanningTotal: boolean
  totalFiles: number
  totalBytes: number
  copiedFiles: number
  copiedBytes: number
  failedFiles: number
  percent: number | null
  speedBytesPerSec: number
  filesPerSec: number
  elapsedSeconds: number
  etaSeconds: number | null
  currentFile: string
  exitCode?: number
  errors: string[]
  commandPreview: string
}

export interface AppSnapshot {
  disks: DiskEntry[]
  config: AppConfig
  helper: HelperStatus
  availableDriveLetters: string[]
  dataDir: string
  defaultCreateDir: string
  activeIndexJobs: IndexProgress[]
  activeShares: ActiveShareInfo[]
}

export const DEFAULT_IGNORE_PATTERNS = [
  '$RECYCLE.BIN',
  'System Volume Information',
  '.git',
  'node_modules',
  '__pycache__',
]

export function createDefaultConfig(): AppConfig {
  return {
    watchDirs: [],
    manualPaths: [],
    diskMeta: {},
    indexIgnorePatterns: [...DEFAULT_IGNORE_PATTERNS],
    autoIndexOnMount: true,
    theme: 'system',
    language: 'auto',
    minimizeToTray: true,
    closeBehavior: 'ask',
    startWithWindows: false,
    customShares: [],
  }
}

export function normalizeDiskId(filePath: string): string {
  return filePath.trim().replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase()
}

export function shareLabel(share: ActiveShareInfo): string {
  return [share.smbName && 'SMB', share.webdav !== false && 'WebDAV :' + share.port].filter(Boolean).join(' + ')
}
