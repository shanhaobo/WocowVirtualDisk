import { existsSync } from 'node:fs'
import { basename, join } from 'node:path'
import { app, BrowserWindow, dialog, ipcMain, nativeTheme, shell } from 'electron'
import { resolveLocale } from '../src/shared/i18n'
import type {
  AppConfig,
  AppSnapshot,
  ConvertDiskOptions,
  CreateDiskOptions,
  CreateDiskProgress,
  DiskMetadata,
  IndexProgress,
  MountDiskOptions,
  OptimizeDiskOptions,
  PreviewSourceMode,
  RenameDiskOptions,
  ResizeDiskOptions,
  TransferOptions,
  TransferProgress,
} from '../src/shared/types'
import { getConfigPath, getDataDir, getHelperDir, getIndexDbPath, getResourcePath } from './paths'
import { DiskManager } from './services/diskManager'
import { HelperClient } from './services/helperClient'
import { IndexDatabase } from './services/indexDb'
import { PreviewService, resolveLiveRoot } from './services/previewService'
import { ConfigStore } from './services/store'
import { TransferService } from './services/transferService'
import { AppTray } from './tray'

const singleLock = app.requestSingleInstanceLock()
if (!singleLock) {
  app.quit()
}

let mainWindow: BrowserWindow | null = null
let tray: AppTray | null = null
let isQuitting = false

let store: ConfigStore
let helperClient: HelperClient
let indexDb: IndexDatabase
let diskManager: DiskManager
let previewService: PreviewService
let transferService: TransferService

function sendToWindow(channel: string, payload: unknown): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload)
  }
}

async function buildSnapshot(): Promise<AppSnapshot> {
  const helper = await helperClient.getStatus()
  return {
    disks: diskManager.getCachedDisks(),
    config: store.get(),
    helper,
    availableDriveLetters: diskManager.getAvailableDriveLetters(),
    dataDir: getDataDir(),
    defaultCreateDir: join(app.getPath('documents'), 'VirtualDisks'),
    activeIndexJobs: indexDb.getActiveJobs(),
  }
}

async function broadcastSnapshot(): Promise<AppSnapshot> {
  const snap = await buildSnapshot()
  const locale = resolveLocale(snap.config.language, app.getLocale())
  tray?.updateMenu(snap.disks, locale)
  sendToWindow('event:snapshot', snap)
  return snap
}

function showMainWindow(): void {
  if (!mainWindow) return
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.show()
  mainWindow.focus()
}

async function quitApp(): Promise<void> {
  if (isQuitting) return
  isQuitting = true
  try {
    transferService?.cancel()
    await diskManager?.stopAllSilentPreviews()
  } catch {
    // ignore
  }
  diskManager?.dispose()
  indexDb?.close()
  tray?.destroy()
  app.quit()
}

function applyTheme(theme: AppConfig['theme']): void {
  nativeTheme.themeSource = theme
}

function applyLoginItem(startWithWindows: boolean): void {
  if (!app.isPackaged) return
  const exePath = process.env.PORTABLE_EXECUTABLE_FILE || process.execPath
  try {
    app.setLoginItemSettings({
      openAtLogin: startWithWindows,
      path: exePath,
      args: ['--minimized'],
    })
  } catch {
    // ignore
  }
}

function createWindow(): void {
  const iconPath = getResourcePath('resources', 'icon.ico')
  mainWindow = new BrowserWindow({
    width: 1260,
    height: 820,
    minWidth: 980,
    minHeight: 640,
    title: 'WocowVirtualDisk - 虚拟磁盘管理器',
    icon: iconPath,
    show: false,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#18181B' : '#F3F3F3',
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  })

  mainWindow.on('close', event => {
    if (isQuitting) return
    const behavior = store.get().closeBehavior ?? 'ask'
    if (behavior === 'tray') {
      event.preventDefault()
      mainWindow?.hide()
    } else if (behavior === 'exit') {
      event.preventDefault()
      void quitApp()
    } else {
      event.preventDefault()
      showMainWindow()
      sendToWindow('event:closeRequested', {})
    }
  })

  const startMinimized = process.argv.includes('--minimized')
  mainWindow.once('ready-to-show', () => {
    if (!startMinimized) {
      mainWindow?.show()
    }
  })

  if (process.env.VITE_DEV_SERVER_URL) {
    void mainWindow.loadURL(process.env.VITE_DEV_SERVER_URL)
  } else {
    void mainWindow.loadFile(join(__dirname, '..', 'dist', 'index.html'))
  }
}

function registerIpcHandlers(): void {
  ipcMain.handle('app:getSnapshot', async () => {
    if (diskManager.getCachedDisks().length === 0) {
      await diskManager.refresh()
    }
    const snap = await buildSnapshot()
    const locale = resolveLocale(snap.config.language, app.getLocale())
    tray?.updateMenu(snap.disks, locale)
    return snap
  })

  ipcMain.handle('app:refresh', async () => {
    await diskManager.refresh()
    return broadcastSnapshot()
  })

  ipcMain.handle('disk:mount', async (_evt, options: MountDiskOptions) => {
    const res = await diskManager.mountDisk(options)
    await broadcastSnapshot()
    return res
  })

  ipcMain.handle('disk:dismount', async (_evt, diskPath: string) => {
    await diskManager.dismountDisk(diskPath)
    await broadcastSnapshot()
  })

  ipcMain.handle('disk:create', async (_evt, options: CreateDiskOptions) => {
    const res = await diskManager.createDisk(options)
    await broadcastSnapshot()
    return res
  })

  ipcMain.handle('disk:cancelCreate', async () => {
    diskManager.cancelCreateDisk()
  })

  ipcMain.handle('disk:optimize', async (_evt, options: OptimizeDiskOptions) => {
    const res = await diskManager.optimizeDisk(options)
    await broadcastSnapshot()
    return res
  })

  ipcMain.handle('disk:resize', async (_evt, options: ResizeDiskOptions) => {
    const res = await diskManager.resizeDisk(options)
    await broadcastSnapshot()
    return res
  })

  ipcMain.handle('disk:convert', async (_evt, options: ConvertDiskOptions) => {
    const res = await diskManager.convertDisk(options)
    await broadcastSnapshot()
    return res
  })

  ipcMain.handle('disk:rename', async (_evt, options: RenameDiskOptions) => {
    const res = await diskManager.renameDisk(options)
    await broadcastSnapshot()
    return res
  })

  ipcMain.handle('disk:delete', async (_evt, diskPath: string, deleteFile: boolean) => {
    await diskManager.deleteDisk(diskPath, deleteFile)
    await broadcastSnapshot()
  })

  ipcMain.handle('config:updateDiskMeta', async (_evt, diskPath: string, patch: Partial<DiskMetadata>) => {
    store.updateDiskMeta(diskPath, patch)
    await diskManager.refresh()
    return broadcastSnapshot()
  })

  ipcMain.handle('config:patch', async (_evt, patch: Partial<AppConfig>) => {
    const updated = store.patchConfig(patch)
    if (patch.theme) applyTheme(updated.theme)
    if (patch.startWithWindows !== undefined) applyLoginItem(updated.startWithWindows)
    if (patch.watchDirs) {
      diskManager.setupWatchers()
      await diskManager.refresh()
    }
    return broadcastSnapshot()
  })

  ipcMain.handle('config:addWatchDir', async (_evt, dirPath?: string) => {
    let target = dirPath
    if (!target) {
      const picked = await dialog.showOpenDialog({
        title: '选择要自动扫描的虚拟磁盘目录',
        properties: ['openDirectory'],
      })
      if (picked.canceled || !picked.filePaths[0]) return null
      target = picked.filePaths[0]
    }
    store.addWatchDir(target)
    diskManager.setupWatchers()
    await diskManager.refresh()
    return broadcastSnapshot()
  })

  ipcMain.handle('config:removeWatchDir', async (_evt, dirPath: string) => {
    store.removeWatchDir(dirPath)
    diskManager.setupWatchers()
    await diskManager.refresh()
    return broadcastSnapshot()
  })

  ipcMain.handle('config:addManualDisk', async (_evt, filePath?: string) => {
    let target = filePath
    if (!target) {
      const picked = await dialog.showOpenDialog({
        title: '添加外部虚拟磁盘镜像',
        properties: ['openFile'],
        filters: [{ name: '虚拟磁盘镜像', extensions: ['vhdx', 'vhd', 'iso'] }],
      })
      if (picked.canceled || !picked.filePaths[0]) return null
      target = picked.filePaths[0]
    }
    store.addManualPath(target)
    await diskManager.refresh()
    return broadcastSnapshot()
  })

  ipcMain.handle('config:removeManualDisk', async (_evt, filePath: string) => {
    store.removeManualPath(filePath)
    await diskManager.refresh()
    return broadcastSnapshot()
  })

  ipcMain.handle('index:start', async (_evt, diskId: string) => {
    // Run asynchronously in background; progress streams via event:indexProgress
    void diskManager.triggerIndex(diskId).catch(() => {})
  })

  ipcMain.handle('index:cancel', async (_evt, diskId: string) => {
    indexDb.cancelIndexing(diskId)
  })

  ipcMain.handle('preview:startSilent', async (_evt, diskPath: string) => {
    const res = await diskManager.startSilentPreview(diskPath)
    await broadcastSnapshot()
    return res
  })

  ipcMain.handle('preview:stopSilent', async (_evt, diskPath: string) => {
    await diskManager.stopSilentPreview(diskPath)
    await broadcastSnapshot()
  })

  ipcMain.handle('preview:browse', async (_evt, diskId: string, relPath: string, mode: PreviewSourceMode) => {
    const disk = diskManager.getDiskById(diskId)
    if (!disk) throw new Error('未找到虚拟磁盘')
    return previewService.browse(disk, relPath, mode)
  })

  ipcMain.handle('preview:readFile', async (_evt, diskId: string, relPath: string) => {
    const disk = diskManager.getDiskById(diskId)
    if (!disk) throw new Error('未找到虚拟磁盘')
    return previewService.readFilePreview(disk, relPath)
  })

  ipcMain.handle('preview:searchGlobal', async (_evt, query: string, diskId?: string) => {
    return diskManager.searchGlobal(query, diskId)
  })

  ipcMain.handle('preview:copyOut', async (_evt, diskId: string, relPath: string, isDir: boolean) => {
    const disk = diskManager.getDiskById(diskId)
    if (!disk) throw new Error('未找到虚拟磁盘')
    const baseName = basename(relPath)

    if (isDir) {
      const picked = await dialog.showOpenDialog({
        title: `选择文件夹「${baseName}」的拷出目标目录`,
        properties: ['openDirectory', 'createDirectory'],
      })
      if (picked.canceled || !picked.filePaths[0]) return null
      const dest = join(picked.filePaths[0], baseName)
      return previewService.copyOut(disk, relPath, dest)
    }

    const saved = await dialog.showSaveDialog({
      title: `拷出文件「${baseName}」`,
      defaultPath: baseName,
    })
    if (saved.canceled || !saved.filePath) return null
    return previewService.copyOut(disk, relPath, saved.filePath)
  })

  ipcMain.handle('preview:openNative', async (_evt, diskId: string, relPath: string) => {
    const disk = diskManager.getDiskById(diskId)
    if (!disk) throw new Error('未找到虚拟磁盘')
    const root = resolveLiveRoot(disk)
    if (!root || root.startsWith('\\\\?\\Volume')) {
      throw new Error('静默只读预览模式下无法直接用外部程序打开，请使用「一键拷出」或正式挂载磁盘')
    }
    const full = join(root, relPath)
    const err = await shell.openPath(full)
    if (err) throw new Error(err)
  })

  ipcMain.handle('disk:openExplorer', async (_evt, diskId: string, targetPath?: string) => {
    const disk = diskManager.getDiskById(diskId)
    if (!disk) throw new Error('未找到虚拟磁盘')
    const target = targetPath || (disk.primaryDriveLetter ? `${disk.primaryDriveLetter}:\\` : disk.mountPaths[0])
    if (!target) throw new Error('磁盘当前没有已分配的盘符或文件夹挂载点')
    const err = await shell.openPath(target)
    if (err) throw new Error(err)
  })

  ipcMain.handle('disk:revealImage', async (_evt, diskPath: string) => {
    shell.showItemInFolder(diskPath)
  })

  ipcMain.handle('helper:status', async () => helperClient.getStatus())
  ipcMain.handle('helper:install', async () => {
    const status = await helperClient.installOrRepairHelper()
    await diskManager.refresh()
    await broadcastSnapshot()
    return status
  })
  ipcMain.handle('helper:uninstall', async () => {
    const status = await helperClient.uninstallHelper()
    await broadcastSnapshot()
    return status
  })

  ipcMain.handle('dialog:pickDirectory', async (_evt, title?: string, defaultPath?: string) => {
    let resolvedDefault: string | undefined
    if (defaultPath && defaultPath.trim()) {
      const cleaned = defaultPath.trim().replace(/\//g, '\\')
      if (existsSync(cleaned)) {
        resolvedDefault = cleaned
      } else {
        const parent = join(cleaned, '..')
        if (existsSync(parent)) resolvedDefault = parent
      }
    }
    const picked = await dialog.showOpenDialog({
      title: title || '选择目录',
      defaultPath: resolvedDefault,
      properties: ['openDirectory', 'createDirectory'],
    })
    if (picked.canceled || !picked.filePaths[0]) return null
    return picked.filePaths[0]
  })

  ipcMain.handle('dialog:pickSaveDiskPath', async (_evt, defaultName: string, format: 'vhdx' | 'vhd') => {
    const saved = await dialog.showSaveDialog({
      title: '选择目标虚拟磁盘路径',
      defaultPath: defaultName,
      filters: [{ name: format.toUpperCase(), extensions: [format] }],
    })
    if (saved.canceled || !saved.filePath) return null
    return saved.filePath
  })

  ipcMain.handle('app:openDataDir', async () => {
    await shell.openPath(getDataDir())
  })

  ipcMain.handle('app:openPath', async (_evt, targetPath: string) => {
    if (targetPath) await shell.openPath(targetPath)
  })

  ipcMain.handle('app:listLocalDrives', async () => {
    const drives: Array<{ letter: string; path: string }> = []
    for (let code = 65; code <= 90; code++) {
      const letter = String.fromCharCode(code)
      const root = `${letter}:\\`
      if (existsSync(root)) {
        drives.push({ letter, path: root })
      }
    }
    return drives
  })

  ipcMain.handle('app:resolveClose', async (_evt, action: 'tray' | 'exit', remember: boolean) => {
    if (remember) {
      store.patchConfig({ closeBehavior: action, minimizeToTray: action === 'tray' })
      await broadcastSnapshot()
    }
    if (action === 'tray') {
      mainWindow?.hide()
    } else {
      await quitApp()
    }
  })

  ipcMain.handle('transfer:start', async (_evt, options: TransferOptions) => {
    return transferService.start(options)
  })

  ipcMain.handle('transfer:cancel', async () => {
    transferService.cancel()
  })

  ipcMain.handle('transfer:getProgress', async () => {
    return transferService.getProgress()
  })
}

app.on('second-instance', () => {
  showMainWindow()
})

app.on('before-quit', () => {
  isQuitting = true
})

app.whenReady().then(async () => {
  store = new ConfigStore(getConfigPath())
  applyTheme(store.get().theme)

  helperClient = new HelperClient(getResourcePath('resources', 'WocowDiskHelper.exe'), getHelperDir(), getConfigPath())
  indexDb = new IndexDatabase(getIndexDbPath(), (progress: IndexProgress) => {
    sendToWindow('event:indexProgress', progress)
  })
  diskManager = new DiskManager(
    store,
    helperClient,
    indexDb,
    () => {
      void broadcastSnapshot()
    },
    (progress: CreateDiskProgress) => {
      sendToWindow('event:createProgress', progress)
    },
  )
  previewService = new PreviewService(indexDb, helperClient)
  transferService = new TransferService(
    (progress: TransferProgress) => {
      sendToWindow('event:transferProgress', progress)
    },
    (options: TransferOptions, progress: TransferProgress) => {
      if (progress.status === 'completed' || progress.status === 'completed-with-errors') {
        void diskManager.refresh().then(() => broadcastSnapshot())
        if (store.get().autoIndexOnMount) {
          const checkPaths = [options.destinationPath.toLowerCase()]
          if (options.mode === 'move') checkPaths.push(options.sourcePath.toLowerCase())
          for (const d of diskManager.getCachedDisks()) {
            const roots: string[] = []
            if (d.primaryDriveLetter) roots.push(`${d.primaryDriveLetter.toLowerCase()}:\\`)
            for (const mp of d.mountPaths) roots.push(mp.toLowerCase())
            if (roots.some(r => checkPaths.some(cp => cp.startsWith(r)))) {
              void diskManager.triggerIndex(d.id).catch(() => {})
            }
          }
        }
      }
    },
  )

  registerIpcHandlers()
  createWindow()

  tray = new AppTray(getResourcePath('resources', 'icon.png'), {
    onShowWindow: () => showMainWindow(),
    onRefresh: () => void diskManager.refresh().then(() => broadcastSnapshot()),
    onMount: (disk, readOnly) => {
      void diskManager.mountDisk({ path: disk.path, readOnly }).then(() => broadcastSnapshot()).catch(() => showMainWindow())
    },
    onDismount: disk => {
      void diskManager.dismountDisk(disk.path).then(() => broadcastSnapshot()).catch(() => showMainWindow())
    },
    onOpenExplorer: disk => {
      const target = disk.primaryDriveLetter ? `${disk.primaryDriveLetter}:\\` : disk.mountPaths[0]
      if (target) void shell.openPath(target)
    },
    onQuit: async () => {
      await quitApp()
    },
  })

  await diskManager.refresh()
  await broadcastSnapshot()
})

app.on('window-all-closed', () => {
  if (store?.get().closeBehavior !== 'tray') {
    void quitApp()
  }
})
