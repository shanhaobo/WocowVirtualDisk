import { contextBridge, ipcRenderer } from 'electron'
import type { WvdApi } from '../src/shared/api'
import type { AppSnapshot, CreateDiskProgress, IndexProgress, TransferProgress } from '../src/shared/types'

const api: WvdApi = {
  getSnapshot: () => ipcRenderer.invoke('app:getSnapshot'),
  refresh: () => ipcRenderer.invoke('app:refresh'),

  mountDisk: options => ipcRenderer.invoke('disk:mount', options),
  dismountDisk: diskPath => ipcRenderer.invoke('disk:dismount', diskPath),
  createDisk: options => ipcRenderer.invoke('disk:create', options),
  cancelCreateDisk: () => ipcRenderer.invoke('disk:cancelCreate'),
  optimizeDisk: options => ipcRenderer.invoke('disk:optimize', options),
  resizeDisk: options => ipcRenderer.invoke('disk:resize', options),
  convertDisk: options => ipcRenderer.invoke('disk:convert', options),
  renameDisk: options => ipcRenderer.invoke('disk:rename', options),
  deleteDisk: (diskPath, deleteFile) => ipcRenderer.invoke('disk:delete', diskPath, deleteFile),

  updateDiskMeta: (diskPath, patch) => ipcRenderer.invoke('config:updateDiskMeta', diskPath, patch),
  patchConfig: patch => ipcRenderer.invoke('config:patch', patch),
  addWatchDir: dirPath => ipcRenderer.invoke('config:addWatchDir', dirPath),
  removeWatchDir: dirPath => ipcRenderer.invoke('config:removeWatchDir', dirPath),
  addManualDisk: filePath => ipcRenderer.invoke('config:addManualDisk', filePath),
  removeManualDisk: filePath => ipcRenderer.invoke('config:removeManualDisk', filePath),

  startIndex: diskId => ipcRenderer.invoke('index:start', diskId),
  cancelIndex: diskId => ipcRenderer.invoke('index:cancel', diskId),
  startSilentPreview: diskPath => ipcRenderer.invoke('preview:startSilent', diskPath),
  stopSilentPreview: diskPath => ipcRenderer.invoke('preview:stopSilent', diskPath),
  browseFiles: (diskId, relPath, mode) => ipcRenderer.invoke('preview:browse', diskId, relPath, mode),
  readFilePreview: (diskId, relPath) => ipcRenderer.invoke('preview:readFile', diskId, relPath),
  searchGlobal: (query, diskId) => ipcRenderer.invoke('preview:searchGlobal', query, diskId),
  copyOutFile: (diskId, relPath, isDir) => ipcRenderer.invoke('preview:copyOut', diskId, relPath, isDir),
  openFileNative: (diskId, relPath) => ipcRenderer.invoke('preview:openNative', diskId, relPath),
  openDiskInExplorer: (diskId, targetPath) => ipcRenderer.invoke('disk:openExplorer', diskId, targetPath),
  revealImageInExplorer: diskPath => ipcRenderer.invoke('disk:revealImage', diskPath),

  getHelperStatus: () => ipcRenderer.invoke('helper:status'),
  installHelper: () => ipcRenderer.invoke('helper:install'),
  uninstallHelper: () => ipcRenderer.invoke('helper:uninstall'),
  pickDirectory: (title, defaultPath) => ipcRenderer.invoke('dialog:pickDirectory', title, defaultPath),
  pickSaveDiskPath: (defaultName, format) => ipcRenderer.invoke('dialog:pickSaveDiskPath', defaultName, format),
  openDataDir: () => ipcRenderer.invoke('app:openDataDir'),
  openPath: targetPath => ipcRenderer.invoke('app:openPath', targetPath),
  listLocalDrives: () => ipcRenderer.invoke('app:listLocalDrives'),
  resolveClose: (action, remember) => ipcRenderer.invoke('app:resolveClose', action, remember),

  startTransfer: options => ipcRenderer.invoke('transfer:start', options),
  cancelTransfer: () => ipcRenderer.invoke('transfer:cancel'),
  getTransferProgress: () => ipcRenderer.invoke('transfer:getProgress'),

  onSnapshotUpdated: cb => {
    const handler = (_evt: Electron.IpcRendererEvent, snap: AppSnapshot) => cb(snap)
    ipcRenderer.on('event:snapshot', handler)
    return () => ipcRenderer.removeListener('event:snapshot', handler)
  },
  onIndexProgress: cb => {
    const handler = (_evt: Electron.IpcRendererEvent, progress: IndexProgress) => cb(progress)
    ipcRenderer.on('event:indexProgress', handler)
    return () => ipcRenderer.removeListener('event:indexProgress', handler)
  },
  onCreateProgress: cb => {
    const handler = (_evt: Electron.IpcRendererEvent, progress: CreateDiskProgress) => cb(progress)
    ipcRenderer.on('event:createProgress', handler)
    return () => ipcRenderer.removeListener('event:createProgress', handler)
  },
  onTransferProgress: cb => {
    const handler = (_evt: Electron.IpcRendererEvent, progress: TransferProgress) => cb(progress)
    ipcRenderer.on('event:transferProgress', handler)
    return () => ipcRenderer.removeListener('event:transferProgress', handler)
  },
  onCloseRequested: cb => {
    const handler = () => cb()
    ipcRenderer.on('event:closeRequested', handler)
    return () => ipcRenderer.removeListener('event:closeRequested', handler)
  },
}

contextBridge.exposeInMainWorld('wvd', api)
