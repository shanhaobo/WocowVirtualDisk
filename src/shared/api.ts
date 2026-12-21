import type {
  ActiveShareInfo,
  AppConfig,
  AppSnapshot,
  BrowseResult,
  ConvertDiskOptions,
  CreateDiskOptions,
  CreateDiskProgress,
  DiskEntry,
  DiskMetadata,
  FilePreviewContent,
  GlobalSearchResult,
  HelperStatus,
  IndexProgress,
  MountDiskOptions,
  OptimizeDiskOptions,
  PreviewSourceMode,
  RenameDiskOptions,
  ResizeDiskOptions,
  StartShareOptions,
  TransferOptions,
  TransferProgress,
} from './types'

export interface WvdApi {
  getSnapshot(): Promise<AppSnapshot>
  refresh(): Promise<AppSnapshot>

  // Disk lifecycle
  mountDisk(options: MountDiskOptions): Promise<DiskEntry>
  dismountDisk(diskPath: string): Promise<void>
  createDisk(options: CreateDiskOptions): Promise<DiskEntry>
  cancelCreateDisk(): Promise<void>
  optimizeDisk(options: OptimizeDiskOptions): Promise<{ savedBytes: number; beforeBytes: number; afterBytes: number }>
  resizeDisk(options: ResizeDiskOptions): Promise<DiskEntry>
  convertDisk(options: ConvertDiskOptions): Promise<DiskEntry>
  renameDisk(options: RenameDiskOptions): Promise<DiskEntry>
  deleteDisk(diskPath: string, deleteFile: boolean): Promise<void>

  // Metadata & config
  updateDiskMeta(diskPath: string, patch: Partial<DiskMetadata>): Promise<AppSnapshot>
  patchConfig(patch: Partial<AppConfig>): Promise<AppSnapshot>
  addWatchDir(dirPath?: string): Promise<AppSnapshot | null>
  removeWatchDir(dirPath: string): Promise<AppSnapshot>
  addManualDisk(filePath?: string): Promise<AppSnapshot | null>
  removeManualDisk(filePath: string): Promise<AppSnapshot>

  // Indexing & preview
  startIndex(diskId: string): Promise<void>
  cancelIndex(diskId: string): Promise<void>
  startSilentPreview(diskPath: string): Promise<DiskEntry>
  stopSilentPreview(diskPath: string): Promise<void>
  browseFiles(diskId: string, relPath: string, mode: PreviewSourceMode): Promise<BrowseResult>
  readFilePreview(diskId: string, relPath: string): Promise<FilePreviewContent>
  searchGlobal(query: string, diskId?: string): Promise<GlobalSearchResult[]>
  copyOutFile(diskId: string, relPath: string, isDir: boolean): Promise<string | null>
  openFileNative(diskId: string, relPath: string): Promise<void>
  openDiskInExplorer(diskId: string, targetPath?: string): Promise<void>
  revealImageInExplorer(diskPath: string): Promise<void>

  // Helper service & system dialogs
  getHelperStatus(): Promise<HelperStatus>
  installHelper(): Promise<HelperStatus>
  uninstallHelper(): Promise<HelperStatus>
  pickDirectory(title?: string, defaultPath?: string): Promise<string | null>
  pickSaveDiskPath(defaultName: string, format: 'vhdx' | 'vhd'): Promise<string | null>
  openDataDir(): Promise<void>
  openPath(targetPath: string): Promise<void>
  listLocalDrives(): Promise<Array<{ letter: string; path: string }>>
  resolveClose(action: 'tray' | 'exit', remember: boolean): Promise<void>

  // High-speed disk transfer (Robocopy / FastCopy style)
  startTransfer(options: TransferOptions): Promise<string>
  cancelTransfer(): Promise<void>
  getTransferProgress(): Promise<TransferProgress | null>

  // Built-in HTTP / WebDAV LAN sharing (virtual disks, local drives, or any folder)
  startShare(options: StartShareOptions): Promise<ActiveShareInfo>
  stopShare(shareId: string): Promise<void>
  removeSavedShare(shareId: string): Promise<void>

  // Events
  onSnapshotUpdated(cb: (snapshot: AppSnapshot) => void): () => void
  onIndexProgress(cb: (progress: IndexProgress) => void): () => void
  onCreateProgress(cb: (progress: CreateDiskProgress) => void): () => void
  onTransferProgress(cb: (progress: TransferProgress) => void): () => void
  onCloseRequested(cb: () => void): () => void
}

declare global {
  interface Window {
    wvd: WvdApi
  }
}
