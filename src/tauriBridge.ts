import { invoke } from '@tauri-apps/api/core'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'
import type { WvdApi } from './shared/api'
import type { AppSnapshot, CreateDiskProgress, IndexProgress, TransferProgress } from './shared/types'

async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(cmd, args)
  } catch (err) {
    if (err instanceof Error) throw err
    throw new Error(typeof err === 'string' ? err : String(err))
  }
}

function subscribeEvent<T>(eventName: string, cb: (payload: T) => void): () => void {
  let active = true
  let unlisten: UnlistenFn | null = null

  void listen<T>(eventName, evt => {
    if (active) cb(evt.payload)
  }).then(fn => {
    if (active) {
      unlisten = fn
    } else {
      fn()
    }
  })

  return () => {
    active = false
    if (unlisten) {
      unlisten()
      unlisten = null
    }
  }
}

export function createTauriApi(): WvdApi {
  return {
    getSnapshot: () => call<AppSnapshot>('app_get_snapshot'),
    refresh: () => call<AppSnapshot>('app_refresh'),

    mountDisk: options => call('disk_mount', { options }),
    dismountDisk: diskPath => call('disk_dismount', { diskPath }),
    createDisk: options => call('disk_create', { options }),
    cancelCreateDisk: () => call('disk_cancel_create'),
    optimizeDisk: options => call('disk_optimize', { options }),
    resizeDisk: options => call('disk_resize', { options }),
    convertDisk: options => call('disk_convert', { options }),
    renameDisk: options => call('disk_rename', { options }),
    deleteDisk: (diskPath, deleteFile) => call('disk_delete', { diskPath, deleteFile }),

    updateDiskMeta: (diskPath, patch) => call('config_update_disk_meta', { diskPath, patch }),
    patchConfig: patch => call('config_patch', { patch }),
    addWatchDir: dirPath => call('config_add_watch_dir', { dirPath: dirPath ?? null }),
    removeWatchDir: dirPath => call('config_remove_watch_dir', { dirPath }),
    addManualDisk: filePath => call('config_add_manual_disk', { filePath: filePath ?? null }),
    removeManualDisk: filePath => call('config_remove_manual_disk', { filePath }),

    startIndex: diskId => call('index_start', { diskId }),
    cancelIndex: diskId => call('index_cancel', { diskId }),
    startSilentPreview: diskPath => call('preview_start_silent', { diskPath }),
    stopSilentPreview: diskPath => call('preview_stop_silent', { diskPath }),
    browseFiles: (diskId, relPath, mode) => call('preview_browse', { diskId, relPath, mode }),
    readFilePreview: (diskId, relPath) => call('preview_read_file', { diskId, relPath }),
    searchGlobal: (query, diskId) => call('preview_search_global', { query, diskId: diskId ?? null }),
    copyOutFile: (diskId, relPath, isDir) => call('preview_copy_out', { diskId, relPath, isDir }),
    openFileNative: (diskId, relPath) => call('preview_open_native', { diskId, relPath }),
    openDiskInExplorer: (diskId, targetPath) =>
      call('disk_open_explorer', { diskId, targetPath: targetPath ?? null }),
    revealImageInExplorer: diskPath => call('disk_reveal_image', { diskPath }),

    getHelperStatus: () => call('helper_status'),
    installHelper: () => call('helper_install'),
    uninstallHelper: () => call('helper_uninstall'),
    pickDirectory: (title, defaultPath) =>
      call('dialog_pick_directory', { title: title ?? null, defaultPath: defaultPath ?? null }),
    pickSaveDiskPath: (defaultName, format) =>
      call('dialog_pick_save_disk_path', { defaultName, format }),
    openDataDir: () => call('app_open_data_dir'),
    openPath: targetPath => call('app_open_path', { targetPath }),
    listLocalDrives: () => call('app_list_local_drives'),
    resolveClose: (action, remember) => call('app_resolve_close', { action, remember }),

    startTransfer: options => call('transfer_start', { options }),
    cancelTransfer: () => call('transfer_cancel'),
    getTransferProgress: () => call('transfer_get_progress'),

    startShare: options => call('share_start', { options }),
    stopShare: shareId => call('share_stop', { shareId }),
    removeSavedShare: shareId => call('share_remove_saved', { shareId }),

    onSnapshotUpdated: cb => subscribeEvent<AppSnapshot>('event:snapshot', cb),
    onIndexProgress: cb => subscribeEvent<IndexProgress>('event:indexProgress', cb),
    onCreateProgress: cb => subscribeEvent<CreateDiskProgress>('event:createProgress', cb),
    onTransferProgress: cb => subscribeEvent<TransferProgress>('event:transferProgress', cb),
    onCloseRequested: cb => subscribeEvent<void>('event:closeRequested', () => cb()),
  }
}

export function notifyWindowReady(): void {
  void invoke('app_show_ready')
}
