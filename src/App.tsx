import React, { useEffect, useMemo, useRef, useState } from 'react'
import pkg from '../package.json'
import {
  ArrowLeftRight,
  Disc,
  Edit3,
  ExternalLink,
  FilePlus,
  Folder,
  FolderOpen,
  FolderPlus,
  Globe,
  HardDrive,
  Lock,
  Pin,
  Plus,
  Power,
  RefreshCw,
  Search,
  Settings,
  Share2,
  ShieldAlert,
  ShieldCheck,
  Tag,
  Trash2,
  X,
  Zap,
} from 'lucide-react'
import { AdvancedToolsDrawer } from './components/AdvancedToolsDrawer'
import { CreateDiskModal } from './components/CreateDiskModal'
import { FilePreviewPane } from './components/FilePreviewPane'
import { SettingsModal } from './components/SettingsModal'
import { ShareDiskModal } from './components/ShareDiskModal'
import { TransferModal } from './components/TransferModal'
import { formatBytes, formatPercent } from './shared/format'
import { LANGUAGE_LIST, resolveLocale, t } from './shared/i18n'
import {
  normalizeDiskId,
  shareLabel,
  type AppSnapshot,
  type CreateDiskOptions,
  type DiskEntry,
  type GlobalSearchResult,
  type IndexProgress,
  type LanguageSetting,
} from './shared/types'

type SidebarFilter = 'all' | 'mounted' | `dir:${string}` | 'manual' | 'attached'

export default function App() {
  const [snapshot, setSnapshot] = useState<AppSnapshot | null>(null)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [filter, setFilter] = useState<SidebarFilter>('all')
  const [busyMap, setBusyMap] = useState<Record<string, boolean>>({})
  const [refreshing, setRefreshing] = useState(false)
  const [indexJobs, setIndexJobs] = useState<Record<string, IndexProgress>>({})

  // Modals
  const [showCreate, setShowCreate] = useState(false)
  const [showSettings, setShowSettings] = useState(false)
  const [showShareModal, setShowShareModal] = useState(false)
  const [shareModalDiskId, setShareModalDiskId] = useState<string | null>(null)
  const [showTransfer, setShowTransfer] = useState(false)
  const [transferInitSrc, setTransferInitSrc] = useState('')
  const [transferRunning, setTransferRunning] = useState(false)
  const [renameTarget, setRenameTarget] = useState<DiskEntry | null>(null)
  const [renameInput, setRenameInput] = useState('')
  const [deleteTarget, setDeleteTarget] = useState<DiskEntry | null>(null)
  const [deletePhysicalFile, setDeletePhysicalFile] = useState(false)
  const [showCloseConfirm, setShowCloseConfirm] = useState(false)
  const [rememberCloseChoice, setRememberCloseChoice] = useState(false)
  const [editingNote, setEditingNote] = useState(false)
  const [noteDraft, setNoteDraft] = useState('')
  const [tagsDraft, setTagsDraft] = useState('')

  // Mount options per selected disk (Drive Letter [default] vs Folder Mount)
  const [mountMode, setMountMode] = useState<'drive' | 'folder'>('drive')
  const [mountFolderInput, setMountFolderInput] = useState('')
  const [mountReadOnly, setMountReadOnly] = useState(false)
  const [selectedLetter, setSelectedLetter] = useState('')

  // Global cross-disk search
  const [globalQuery, setGlobalQuery] = useState('')
  const [globalHits, setGlobalHits] = useState<GlobalSearchResult[]>([])
  const [showGlobalResults, setShowGlobalResults] = useState(false)
  const [jumpPath, setJumpPath] = useState<string | undefined>(undefined)
  const searchBoxRef = useRef<HTMLDivElement>(null)

  // Toast
  const [toast, setToast] = useState<{ text: string; isError: boolean } | null>(null)
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const locale = useMemo(
    () => resolveLocale(snapshot?.config.language ?? 'auto'),
    [snapshot?.config.language],
  )
  const localeRef = useRef(locale)
  localeRef.current = locale
  const tr = (k: string, v?: Record<string, string | number>) => t(locale, k, v)

  useEffect(() => {
    document.title = `WocowVirtualDisk - ${t(locale, 'appSubtitle')}`
  }, [locale])

  const showToast = (text: string, isError = false) => {
    const clean = text.replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/i, '')
    setToast({ text: clean, isError })
    if (toastTimer.current) clearTimeout(toastTimer.current)
    toastTimer.current = setTimeout(() => setToast(null), isError ? 5000 : 3200)
  }

  // Apply dark / light theme class
  useEffect(() => {
    const theme = snapshot?.config.theme ?? 'system'
    const media = window.matchMedia('(prefers-color-scheme: dark)')
    const apply = () => {
      const dark = theme === 'dark' || (theme === 'system' && media.matches)
      document.documentElement.classList.toggle('dark', dark)
    }
    apply()
    media.addEventListener('change', apply)
    return () => media.removeEventListener('change', apply)
  }, [snapshot?.config.theme])

  // Initial load + live IPC subscriptions
  useEffect(() => {
    let mounted = true
    void window.wvd.getSnapshot().then(snap => {
      if (!mounted) return
      setSnapshot(snap)
      if (snap.disks.length > 0) {
        setSelectedId(prev => prev ?? snap.disks[0].id)
      }
      const jobs: Record<string, IndexProgress> = {}
      for (const j of snap.activeIndexJobs) jobs[j.diskId] = j
      setIndexJobs(jobs)
    })

    const offSnap = window.wvd.onSnapshotUpdated(snap => {
      setSnapshot(snap)
      setSelectedId(prev => {
        if (prev && snap.disks.some(d => d.id === prev)) return prev
        return snap.disks[0]?.id ?? null
      })
    })

    const offIdx = window.wvd.onIndexProgress(progress => {
      setIndexJobs(prev => {
        const next = { ...prev }
        if (progress.status === 'running') {
          next[progress.diskId] = progress
        } else {
          delete next[progress.diskId]
        }
        return next
      })
      if (progress.status === 'completed') {
        showToast(t(localeRef.current, 'toastIndexDone', { n: progress.scannedFiles.toLocaleString() }))
      } else if (progress.status === 'error' && progress.error) {
        showToast(t(localeRef.current, 'toastIndexErr', { err: progress.error }), true)
      }
    })

    const offTransfer = window.wvd.onTransferProgress(p => {
      setTransferRunning(p.status === 'running')
    })

    const offCloseReq = window.wvd.onCloseRequested(() => {
      setRememberCloseChoice(false)
      setShowCloseConfirm(true)
    })

    return () => {
      mounted = false
      offSnap()
      offIdx()
      offTransfer()
      offCloseReq()
    }
  }, [])

  useEffect(() => {
    const onDocClick = (e: MouseEvent) => {
      if (searchBoxRef.current && !searchBoxRef.current.contains(e.target as Node)) {
        setShowGlobalResults(false)
      }
    }
    document.addEventListener('mousedown', onDocClick)
    return () => document.removeEventListener('mousedown', onDocClick)
  }, [])

  useEffect(() => {
    const q = globalQuery.trim()
    if (!q) {
      setGlobalHits([])
      return
    }
    const timer = setTimeout(() => {
      void window.wvd.searchGlobal(q).then(hits => {
        setGlobalHits(hits)
        setShowGlobalResults(true)
      })
    }, 180)
    return () => clearTimeout(timer)
  }, [globalQuery])

  const disks = snapshot?.disks ?? []
  const config = snapshot?.config
  const helper = snapshot?.helper

  const filteredDisks = useMemo(() => {
    return disks.filter(d => {
      if (filter === 'all') return true
      if (filter === 'mounted') return d.attached && !d.silentPreviewActive
      if (filter === 'manual') return d.source === 'manual'
      if (filter === 'attached') return d.source === 'attached'
      if (filter.startsWith('dir:')) {
        const dir = normalizeDiskId(filter.slice(4))
        return normalizeDiskId(d.directory).startsWith(dir)
      }
      return true
    })
  }, [disks, filter])

  const selectedDisk = useMemo(
    () => disks.find(d => d.id === selectedId) ?? filteredDisks[0] ?? null,
    [disks, filteredDisks, selectedId],
  )

  useEffect(() => {
    if (!selectedDisk) return
    setSelectedLetter(selectedDisk.primaryDriveLetter || selectedDisk.preferredDriveLetter || '')
    setMountFolderInput(selectedDisk.mountPaths[0] || selectedDisk.preferredMountPath || '')
    setMountMode(
      selectedDisk.format !== 'iso' &&
        !selectedDisk.primaryDriveLetter &&
        !selectedDisk.preferredDriveLetter &&
        Boolean(selectedDisk.preferredMountPath || selectedDisk.mountPaths.length > 0)
        ? 'folder'
        : 'drive',
    )
    setMountReadOnly(selectedDisk.format === 'iso' ? true : selectedDisk.readOnly)
    setEditingNote(false)
  }, [selectedDisk?.id, selectedDisk?.primaryDriveLetter, selectedDisk?.preferredDriveLetter])

  const setDiskBusy = (diskId: string, val: boolean) => {
    setBusyMap(prev => ({ ...prev, [diskId]: val }))
  }

  const handleRefresh = async () => {
    setRefreshing(true)
    try {
      const snap = await window.wvd.refresh()
      setSnapshot(snap)
    } catch (err) {
      showToast((err as Error).message, true)
    } finally {
      setRefreshing(false)
    }
  }

  const handleMount = async (disk: DiskEntry, letter?: string, readOnly?: boolean) => {
    setDiskBusy(disk.id, true)
    try {
      const updated = await window.wvd.mountDisk({
        path: disk.path,
        driveLetter: letter !== undefined ? (letter || '') : (disk.preferredDriveLetter || ''),
        mountPath: '',
        noDriveLetter: false,
        readOnly: readOnly ?? false,
      })
      showToast(
        tr('toastMounted', {
          name: updated.name,
          target: updated.primaryDriveLetter ? ` → ${updated.primaryDriveLetter}:\\` : '',
        }),
      )
    } catch (err) {
      showToast((err as Error).message, true)
    } finally {
      setDiskBusy(disk.id, false)
    }
  }

  const handleDismount = async (disk: DiskEntry) => {
    setDiskBusy(disk.id, true)
    try {
      await window.wvd.dismountDisk(disk.path)
      showToast(tr('toastUnmounted', { name: disk.name }))
    } catch (err) {
      showToast((err as Error).message, true)
    } finally {
      setDiskBusy(disk.id, false)
    }
  }

  const handleCreateDisk = async (opts: CreateDiskOptions) => {
    const created = await window.wvd.createDisk(opts)
    setSelectedId(created.id)
    showToast(tr('toastCreated', { name: created.name }))
  }

  const handleOptimize = async (disk: DiskEntry, mode: 'Full' | 'Quick') => {
    setDiskBusy(disk.id, true)
    try {
      const res = await window.wvd.optimizeDisk({ path: disk.path, mode })
      showToast(tr('toastOptimized', { saved: formatBytes(res.savedBytes) }))
    } catch (err) {
      showToast((err as Error).message, true)
    } finally {
      setDiskBusy(disk.id, false)
    }
  }

  const handleResize = async (disk: DiskEntry, newSizeGB: number, extendPartition: boolean) => {
    setDiskBusy(disk.id, true)
    try {
      await window.wvd.resizeDisk({ path: disk.path, newSizeGB, extendPartition })
      showToast(tr('toastResized', { gb: newSizeGB }))
    } catch (err) {
      showToast((err as Error).message, true)
    } finally {
      setDiskBusy(disk.id, false)
    }
  }

  const handleMountFolder = async (disk: DiskEntry, mountPath: string, keepDriveLetter: boolean) => {
    setDiskBusy(disk.id, true)
    try {
      await window.wvd.mountDisk({
        path: disk.path,
        mountPath,
        noDriveLetter: !keepDriveLetter,
        readOnly: mountReadOnly,
      })
      showToast(tr('toastMountedFolder', { path: mountPath }))
    } catch (err) {
      showToast((err as Error).message, true)
    } finally {
      setDiskBusy(disk.id, false)
    }
  }

  const handleConvert = async (
    disk: DiskEntry,
    destinationPath: string,
    targetFormat: 'vhdx' | 'vhd',
    targetType: 'Dynamic' | 'Fixed',
  ) => {
    setDiskBusy(disk.id, true)
    try {
      const created = await window.wvd.convertDisk({
        sourcePath: disk.path,
        destinationPath,
        targetFormat,
        targetType,
      })
      setSelectedId(created.id)
      showToast(tr('toastConverted', { name: created.name }))
    } catch (err) {
      showToast((err as Error).message, true)
    } finally {
      setDiskBusy(disk.id, false)
    }
  }

  const handleRenameConfirm = async () => {
    if (!renameTarget || !renameInput.trim()) return
    setDiskBusy(renameTarget.id, true)
    try {
      const updated = await window.wvd.renameDisk({ path: renameTarget.path, newName: renameInput.trim() })
      setSelectedId(updated.id)
      setRenameTarget(null)
      showToast(tr('toastRenamed', { name: updated.name }))
    } catch (err) {
      showToast((err as Error).message, true)
    } finally {
      setDiskBusy(renameTarget.id, false)
    }
  }

  const handleDeleteConfirm = async () => {
    if (!deleteTarget) return
    setDiskBusy(deleteTarget.id, true)
    try {
      await window.wvd.deleteDisk(deleteTarget.path, deletePhysicalFile)
      showToast(
        deletePhysicalFile
          ? tr('toastDeletedFile', { name: deleteTarget.name })
          : tr('toastDeletedRecord', { name: deleteTarget.name }),
      )
      setDeleteTarget(null)
    } catch (err) {
      showToast((err as Error).message, true)
    } finally {
      setDiskBusy(deleteTarget.id, false)
    }
  }

  const handleSaveNotes = async () => {
    if (!selectedDisk) return
    const tags = tagsDraft
      .split(/[,，\s]+/)
      .map(tVal => tVal.trim())
      .filter(Boolean)
    await window.wvd.updateDiskMeta(selectedDisk.path, { notes: noteDraft.trim(), tags })
    setEditingNote(false)
    showToast(tr('toastMetaSaved'))
  }

  const handleJumpSearchResult = (hit: GlobalSearchResult) => {
    setSelectedId(hit.diskId)
    setJumpPath(hit.isDir ? hit.relPath : hit.parentPath)
    setShowGlobalResults(false)
  }

  const availableLettersForSelected = useMemo(() => {
    const letters = new Set(snapshot?.availableDriveLetters ?? [])
    if (selectedDisk?.primaryDriveLetter) letters.add(selectedDisk.primaryDriveLetter)
    if (selectedDisk?.preferredDriveLetter) letters.add(selectedDisk.preferredDriveLetter)
    return Array.from(letters).sort()
  }, [snapshot?.availableDriveLetters, selectedDisk?.primaryDriveLetter, selectedDisk?.preferredDriveLetter])

  const selectedBusy = selectedDisk ? Boolean(busyMap[selectedDisk.id]) : false
  const primaryVol = selectedDisk?.volumes[0]
  const usedBytes = primaryVol ? Math.max(0, primaryVol.totalBytes - primaryVol.freeBytes) : 0
  const usedPct = primaryVol && primaryVol.totalBytes > 0 ? Math.min(100, (usedBytes / primaryVol.totalBytes) * 100) : 0

  return (
    <div className="h-screen flex flex-col bg-[#F3F3F3] dark:bg-[#18181B] text-zinc-900 dark:text-zinc-100">
      {/* Top Bar */}
      <header className="h-13 shrink-0 px-4 py-2 border-b border-zinc-200/80 dark:border-zinc-800 bg-white/80 dark:bg-[#202025]/90 backdrop-blur flex items-center gap-3">
        <div className="flex items-center gap-2 shrink-0">
          <div className="w-7 h-7 rounded-lg bg-gradient-to-br from-[#0078D4] to-[#004E8C] flex items-center justify-center text-white shadow-sm">
            <HardDrive className="w-4 h-4" />
          </div>
          <div className="leading-tight">
            <div className="flex items-center gap-1.5">
              <span className="text-xs font-bold tracking-tight">WocowVirtualDisk</span>
              <span className="px-1.5 py-0.5 rounded bg-zinc-100 dark:bg-zinc-800 font-mono text-[10px] text-zinc-500 dark:text-zinc-400">
                v{pkg.version}
              </span>
            </div>
            <div className="text-[10px] text-zinc-400">{tr('appSubtitle')}</div>
          </div>
        </div>

        {/* Global Cross-Disk Search (icon cleanly separated with pl-9) */}
        <div ref={searchBoxRef} className="relative flex-1 max-w-xl mx-auto">
          <Search className="w-3.5 h-3.5 text-zinc-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="text"
            className="fluent-input w-full pl-9 pr-8 py-1.5"
            placeholder={tr('searchGlobalPlaceholder')}
            value={globalQuery}
            onFocus={() => globalHits.length > 0 && setShowGlobalResults(true)}
            onChange={e => setGlobalQuery(e.target.value)}
          />
          {globalQuery && (
            <button
              onClick={() => {
                setGlobalQuery('')
                setGlobalHits([])
                setShowGlobalResults(false)
              }}
              className="absolute right-2.5 top-1/2 -translate-y-1/2 text-zinc-400 hover:text-zinc-600"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}

          {showGlobalResults && globalQuery.trim() && (
            <div className="absolute left-0 right-0 top-full mt-1.5 z-40 rounded-xl bg-white dark:bg-[#242429] border border-zinc-200 dark:border-zinc-700 shadow-2xl max-h-96 overflow-y-auto">
              {globalHits.length === 0 ? (
                <div className="p-4 text-center text-xs text-zinc-400">
                  {tr('searchEmpty', { q: globalQuery })}
                </div>
              ) : (
                <div className="divide-y divide-zinc-100 dark:divide-zinc-800">
                  <div className="px-3 py-1.5 text-[11px] text-zinc-400 bg-zinc-50 dark:bg-zinc-900/50">
                    {tr('searchFound', { n: globalHits.length })}
                  </div>
                  {globalHits.map((hit, idx) => (
                    <button
                      key={`${hit.diskId}-${hit.relPath}-${idx}`}
                      type="button"
                      onClick={() => handleJumpSearchResult(hit)}
                      className="w-full px-3 py-2 flex items-center justify-between gap-3 hover:bg-zinc-100/80 dark:hover:bg-zinc-800/70 text-left text-xs transition"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="font-medium truncate">{hit.name}</span>
                          <span
                            className={`px-1.5 py-0.5 rounded text-[10px] font-medium shrink-0 ${
                              hit.attached
                                ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300'
                                : 'bg-zinc-200/80 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-400'
                            }`}
                          >
                            {hit.diskName}
                            {hit.driveLetter ? ` (${hit.driveLetter}:)` : ` (${tr('offlineTag')})`}
                          </span>
                        </div>
                        <div className="text-[11px] text-zinc-400 font-mono truncate mt-0.5">{hit.relPath}</div>
                      </div>
                      <span className="font-mono text-[11px] text-zinc-400 shrink-0">{formatBytes(hit.sizeBytes)}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Right Header Controls */}
        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => setShowSettings(true)}
            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-medium border transition ${
              helper?.running && !helper.pathMismatch
                ? 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/50 dark:text-emerald-300 dark:border-emerald-900'
                : 'bg-amber-50 text-amber-700 border-amber-200 hover:bg-amber-100 dark:bg-amber-950/50 dark:text-amber-300 dark:border-amber-900'
            }`}
            title={tr('helperManageTip')}
          >
            {helper?.running && !helper.pathMismatch ? (
              <>
                <ShieldCheck className="w-3.5 h-3.5" /> {tr('helperRunning')}
              </>
            ) : helper?.pathMismatch ? (
              <>
                <ShieldAlert className="w-3.5 h-3.5" /> {tr('helperMismatch')}
              </>
            ) : (
              <>
                <ShieldAlert className="w-3.5 h-3.5" /> {tr('helperEnable')}
              </>
            )}
          </button>

          <button
            type="button"
            onClick={() => {
              setShareModalDiskId(null)
              setShowShareModal(true)
            }}
            className={`fluent-btn-secondary relative ${
              (snapshot?.activeShares?.length ?? 0) > 0
                ? 'border-sky-400/70 text-sky-700 dark:text-sky-300 bg-sky-50/60 dark:bg-sky-950/40'
                : ''
            }`}
          >
            <Share2 className="w-3.5 h-3.5 text-sky-500" />
            {tr('shareBtn')}
            {(snapshot?.activeShares?.length ?? 0) > 0 && (
              <span className="px-1.5 py-0.2 rounded-full text-[10px] font-semibold bg-sky-500 text-white">
                {snapshot?.activeShares?.length}
              </span>
            )}
          </button>

          <button
            type="button"
            onClick={() => {
              const root =
                selectedDisk?.attached && !selectedDisk.silentPreviewActive
                  ? selectedDisk.primaryDriveLetter
                    ? `${selectedDisk.primaryDriveLetter}:\\`
                    : selectedDisk.mountPaths[0] || ''
                  : ''
              setTransferInitSrc(root)
              setShowTransfer(true)
            }}
            className="fluent-btn-secondary relative"
          >
            <ArrowLeftRight className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
            {tr('transferBtn')}
            {transferRunning && (
              <span className="w-2 h-2 rounded-full bg-emerald-500 animate-ping absolute -top-0.5 -right-0.5" />
            )}
          </button>

          <button type="button" onClick={() => setShowCreate(true)} className="fluent-btn-primary">
            <Plus className="w-3.5 h-3.5" /> {tr('newDisk')}
          </button>

          {/* Compact Language Switcher */}
          <div className="relative flex items-center">
            <Globe className="w-3.5 h-3.5 text-zinc-400 absolute left-2 pointer-events-none" />
            <select
              aria-label={tr('languageLabel')}
              className="fluent-input pl-7 pr-2 py-1.5 text-[11px] cursor-pointer"
              value={config?.language ?? 'auto'}
              onChange={e => void window.wvd.patchConfig({ language: e.target.value as LanguageSetting })}
            >
              {LANGUAGE_LIST.map(lang => (
                <option key={lang.value} value={lang.value}>
                  {lang.label}
                </option>
              ))}
            </select>
          </div>

          <button
            type="button"
            onClick={handleRefresh}
            disabled={refreshing}
            className="fluent-btn-secondary px-2"
            title={tr('refreshTip')}
          >
            <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
          </button>

          <button
            type="button"
            onClick={() => setShowSettings(true)}
            className="fluent-btn-secondary px-2"
            title={tr('settings')}
          >
            <Settings className="w-3.5 h-3.5" />
          </button>
        </div>
      </header>

      {/* Main Split Body */}
      <div className="flex-1 min-h-0 flex overflow-hidden">
        {/* Left Sidebar */}
        <aside className="w-72 shrink-0 border-r border-zinc-200/80 dark:border-zinc-800 bg-white/60 dark:bg-[#1C1C20]/80 flex flex-col overflow-hidden">
          <div className="p-2.5 border-b border-zinc-200/70 dark:border-zinc-800 space-y-1 text-xs">
            <div className="flex items-center gap-1">
              <button
                onClick={() => setFilter('all')}
                className={`flex-1 px-2.5 py-1.5 rounded-lg text-left font-medium transition ${
                  filter === 'all'
                    ? 'bg-[#0067C0]/10 text-[#0067C0] dark:bg-[#60CDFF]/15 dark:text-[#60CDFF]'
                    : 'text-zinc-600 dark:text-zinc-300 hover:bg-zinc-200/50 dark:hover:bg-zinc-800'
                }`}
              >
                {tr('filterAll', { n: disks.length })}
              </button>
              <button
                onClick={() => setFilter('mounted')}
                className={`flex-1 px-2.5 py-1.5 rounded-lg text-left font-medium transition ${
                  filter === 'mounted'
                    ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                    : 'text-zinc-600 dark:text-zinc-300 hover:bg-zinc-200/50 dark:hover:bg-zinc-800'
                }`}
              >
                {tr('filterMounted', { n: disks.filter(d => d.attached && !d.silentPreviewActive).length })}
              </button>
            </div>

            {config?.watchDirs.length ? (
              config.watchDirs.map(dir => (
                <div
                  key={dir}
                  className={`group flex items-center rounded-lg transition ${
                    filter === `dir:${dir}`
                      ? 'bg-[#0067C0]/10 text-[#0067C0] dark:bg-[#60CDFF]/15 dark:text-[#60CDFF]'
                      : 'text-zinc-500 dark:text-zinc-400 hover:bg-zinc-200/50 dark:hover:bg-zinc-800'
                  }`}
                >
                  <button
                    onClick={() => setFilter(`dir:${dir}`)}
                    className="flex-1 min-w-0 flex items-center gap-2 px-2.5 py-1 text-left"
                    title={dir}
                  >
                    <Folder className="w-3.5 h-3.5 shrink-0" />
                    <span className="truncate font-mono text-[11px]">{dir}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      if (filter === `dir:${dir}`) setFilter('all')
                      void window.wvd.removeWatchDir(dir)
                    }}
                    title={tr('removeWatchDirTip')}
                    className="opacity-0 group-hover:opacity-100 p-1 mr-1 rounded hover:bg-zinc-300/60 dark:hover:bg-zinc-700 text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200 transition"
                  >
                    <X className="w-3 h-3" />
                  </button>
                </div>
              ))
            ) : (
              <div className="px-2.5 py-1 text-[11px] text-zinc-400">{tr('noWatchDirsHint')}</div>
            )}

            <div className="flex gap-1.5 pt-1">
              <button
                type="button"
                onClick={() => void window.wvd.addWatchDir()}
                className="flex-1 inline-flex items-center justify-center gap-1 py-1 rounded-lg border border-dashed border-zinc-300 dark:border-zinc-700 text-[11px] text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200 hover:border-zinc-400 transition"
              >
                <FolderPlus className="w-3 h-3" /> {tr('addDir')}
              </button>
              <button
                type="button"
                onClick={() => void window.wvd.addManualDisk()}
                className="flex-1 inline-flex items-center justify-center gap-1 py-1 rounded-lg border border-dashed border-zinc-300 dark:border-zinc-700 text-[11px] text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200 hover:border-zinc-400 transition"
              >
                <FilePlus className="w-3 h-3" /> {tr('addImage')}
              </button>
            </div>
          </div>

          <div className="flex-1 overflow-y-auto p-2 space-y-1.5">
            {filteredDisks.length === 0 ? (
              <div className="p-6 text-center text-xs text-zinc-400 space-y-2">
                <div>{tr('noDisksFiltered')}</div>
                <button onClick={() => setShowCreate(true)} className="fluent-btn-primary">
                  {tr('createFirstDisk')}
                </button>
              </div>
            ) : (
              filteredDisks.map(disk => {
                const isSelected = selectedDisk?.id === disk.id
                const isUserMounted = disk.attached && !disk.silentPreviewActive
                const isBusy = Boolean(busyMap[disk.id])
                return (
                  <div
                    key={disk.id}
                    onClick={() => {
                      setSelectedId(disk.id)
                      setJumpPath(undefined)
                    }}
                    className={`group rounded-xl p-2.5 cursor-pointer border transition ${
                      isSelected
                        ? 'bg-white dark:bg-[#26262C] border-[#0067C0]/60 dark:border-[#60CDFF]/60 shadow-sm'
                        : 'bg-transparent border-transparent hover:bg-white/70 dark:hover:bg-zinc-800/50'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex items-center gap-2 min-w-0">
                        <div
                          className={`w-2 h-2 rounded-full shrink-0 ${
                            isUserMounted
                              ? 'bg-emerald-500 shadow-[0_0_6px_rgba(16,185,129,0.7)]'
                              : disk.silentPreviewActive
                                ? 'bg-sky-500'
                                : 'bg-zinc-300 dark:bg-zinc-600'
                          }`}
                        />
                        {disk.format === 'iso' ? (
                          <Disc className="w-4 h-4 text-violet-500 shrink-0" />
                        ) : (
                          <HardDrive className="w-4 h-4 text-[#0067C0] dark:text-[#60CDFF] shrink-0" />
                        )}
                        <span className="text-xs font-semibold truncate">{disk.name}</span>
                      </div>

                      <div className="flex items-center gap-1 shrink-0">
                        {disk.primaryDriveLetter && (
                          <span className="px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300 font-mono text-[10px] font-bold">
                            {disk.primaryDriveLetter}:
                          </span>
                        )}
                        {!disk.primaryDriveLetter && disk.preferredDriveLetter && (
                          <span className="px-1.5 py-0.5 rounded bg-zinc-200/70 text-zinc-500 dark:bg-zinc-800 dark:text-zinc-400 font-mono text-[10px]">
                            {disk.preferredDriveLetter}:
                          </span>
                        )}
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={e => {
                            e.stopPropagation()
                            if (isUserMounted) void handleDismount(disk)
                            else void handleMount(disk)
                          }}
                          title={isUserMounted ? tr('quickUnmount') : tr('quickMount')}
                          className="opacity-0 group-hover:opacity-100 p-1 rounded-md hover:bg-zinc-200 dark:hover:bg-zinc-700 text-zinc-600 dark:text-zinc-300 transition"
                        >
                          <Power className={`w-3.5 h-3.5 ${isUserMounted ? 'text-emerald-500' : ''}`} />
                        </button>
                      </div>
                    </div>

                    <div className="mt-1.5 flex items-center justify-between text-[11px] text-zinc-400">
                      <div className="flex items-center gap-1.5">
                        <span className="uppercase font-mono text-[10px] px-1 rounded bg-zinc-100 dark:bg-zinc-800 text-zinc-500 dark:text-zinc-400">
                          {disk.format}
                        </span>
                        <span>{formatBytes(disk.hostFileSizeBytes)}</span>
                      </div>
                      <div className="flex items-center gap-1">
                        {disk.activeShare && (
                          <span
                            title={shareLabel(disk.activeShare)}
                            className="inline-flex items-center gap-0.5 px-1 py-0.5 rounded bg-sky-100 text-sky-700 dark:bg-sky-950 dark:text-sky-300 font-mono text-[9px] font-semibold"
                          >
                            <Share2 className="w-2.5 h-2.5" /> {shareLabel(disk.activeShare)}
                          </span>
                        )}
                        {disk.autoMountOnBoot && (
                          <span title={tr('autoMountBoot')}>
                            <Pin className="w-3 h-3 text-[#0067C0] dark:text-[#60CDFF]" />
                          </span>
                        )}
                        {disk.readOnly && isUserMounted && (
                          <span title={tr('readOnlyMounted')}>
                            <Lock className="w-3 h-3 text-amber-500" />
                          </span>
                        )}
                      </div>
                    </div>
                  </div>
                )
              })
            )}
          </div>
        </aside>

        {/* Right Main Workspace */}
        <main className="flex-1 min-w-0 p-4 flex flex-col gap-3 overflow-hidden">
          {!selectedDisk ? (
            <div className="h-full fluent-card flex flex-col items-center justify-center text-center p-8 gap-3">
              <HardDrive className="w-12 h-12 text-zinc-300 dark:text-zinc-700" />
              <div className="text-sm font-medium text-zinc-600 dark:text-zinc-300">{tr('emptySelection')}</div>
              <div className="flex gap-2">
                <button onClick={() => setShowCreate(true)} className="fluent-btn-primary">
                  <Plus className="w-3.5 h-3.5" /> {tr('newDisk')}
                </button>
                <button onClick={() => void window.wvd.addManualDisk()} className="fluent-btn-secondary">
                  {tr('addExistingImage')}
                </button>
              </div>
            </div>
          ) : (
            <>
              <section className="fluent-card p-4 space-y-3 shrink-0">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2 flex-wrap">
                      <h1 className="text-base font-bold truncate">{selectedDisk.name}</h1>
                      <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold uppercase bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-300">
                        {selectedDisk.format}
                        {selectedDisk.vhdType !== 'Unknown' && selectedDisk.vhdType !== 'ISO' ? ` · ${selectedDisk.vhdType}` : ''}
                      </span>
                      {selectedDisk.attached && !selectedDisk.silentPreviewActive ? (
                        <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300">
                          {tr('statusMounted')} {selectedDisk.primaryDriveLetter ? `${selectedDisk.primaryDriveLetter}:\\` : selectedDisk.mountPaths[0] || ''}
                          {selectedDisk.readOnly ? tr('statusReadOnly') : ''}
                        </span>
                      ) : selectedDisk.silentPreviewActive ? (
                        <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-sky-100 text-sky-700 dark:bg-sky-950 dark:text-sky-300">
                          {tr('statusSilent')}
                        </span>
                      ) : (
                        <span className="px-2 py-0.5 rounded-full text-[10px] font-medium bg-zinc-200/70 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-400">
                          {tr('statusUnmounted')}
                        </span>
                      )}
                      {selectedDisk.activeShare && (
                        <button
                          type="button"
                          onClick={() => {
                            setShareModalDiskId(selectedDisk.id)
                            setShowShareModal(true)
                          }}
                          className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-sky-100 text-sky-700 hover:bg-sky-200 dark:bg-sky-950 dark:text-sky-300 transition"
                          title={selectedDisk.activeShare.urls[0]}
                        >
                          <Share2 className="w-3 h-3" />
                          {shareLabel(selectedDisk.activeShare)}
                        </button>
                      )}
                      {selectedDisk.mountPaths.map(mp => (
                        <button
                          key={mp}
                          type="button"
                          onClick={() => void window.wvd.openDiskInExplorer(selectedDisk.id, mp)}
                          className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-mono bg-teal-100 text-teal-800 hover:bg-teal-200 dark:bg-teal-950 dark:text-teal-300 transition"
                          title={tr('openMountFolderTip')}
                        >
                          <FolderOpen className="w-3 h-3" /> {mp}
                        </button>
                      ))}
                      {selectedDisk.tags.map(tItem => (
                        <span key={tItem} className="px-2 py-0.5 rounded-full text-[10px] bg-blue-50 dark:bg-blue-950/60 text-blue-700 dark:text-blue-300">
                          #{tItem}
                        </span>
                      ))}
                    </div>

                    <div className="mt-1 flex items-center gap-2 text-[11px] text-zinc-400">
                      <button
                        type="button"
                        onClick={() => void window.wvd.revealImageInExplorer(selectedDisk.path)}
                        className="font-mono hover:text-[#0067C0] dark:hover:text-[#60CDFF] truncate transition"
                        title={tr('revealImageTip')}
                      >
                        {selectedDisk.path}
                      </button>
                      {selectedDisk.notes && !editingNote && (
                        <span className="text-zinc-500 dark:text-zinc-400 truncate">· {selectedDisk.notes}</span>
                      )}
                      <button
                        type="button"
                        onClick={() => {
                          setNoteDraft(selectedDisk.notes)
                          setTagsDraft(selectedDisk.tags.join(', '))
                          setEditingNote(v => !v)
                        }}
                        className="inline-flex items-center gap-0.5 text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200 shrink-0"
                      >
                        <Tag className="w-3 h-3" /> {tr('notesTags')}
                      </button>
                    </div>
                  </div>

                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      disabled={selectedBusy || selectedDisk.attached}
                      onClick={() => {
                        setRenameTarget(selectedDisk)
                        setRenameInput(selectedDisk.name)
                      }}
                      className="fluent-btn-secondary px-2"
                      title={selectedDisk.attached ? tr('renameTipLocked') : tr('renameTip')}
                    >
                      <Edit3 className="w-3.5 h-3.5" />
                    </button>
                    <button
                      type="button"
                      disabled={selectedBusy || selectedDisk.attached}
                      onClick={() => {
                        setDeleteTarget(selectedDisk)
                        setDeletePhysicalFile(false)
                      }}
                      className="fluent-btn-secondary px-2 hover:text-red-600"
                      title={selectedDisk.attached ? tr('deleteTipLocked') : tr('deleteTip')}
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>

                {editingNote && (
                  <div className="flex flex-wrap items-center gap-2 p-2.5 rounded-xl bg-zinc-50 dark:bg-zinc-900/60 border border-zinc-200/80 dark:border-zinc-800 text-xs">
                    <input
                      type="text"
                      className="fluent-input flex-1 min-w-[180px]"
                      placeholder={tr('notesPlaceholder')}
                      value={noteDraft}
                      onChange={e => setNoteDraft(e.target.value)}
                    />
                    <input
                      type="text"
                      className="fluent-input w-48"
                      placeholder={tr('tagsPlaceholder')}
                      value={tagsDraft}
                      onChange={e => setTagsDraft(e.target.value)}
                    />
                    <button onClick={handleSaveNotes} className="fluent-btn-primary">{tr('save')}</button>
                    <button onClick={() => setEditingNote(false)} className="fluent-btn-secondary">{tr('cancel')}</button>
                  </div>
                )}

                <div className="grid grid-cols-1 md:grid-cols-3 gap-3 items-center bg-zinc-50/80 dark:bg-zinc-900/40 rounded-xl px-3.5 py-2.5 border border-zinc-200/60 dark:border-zinc-800/80 text-xs">
                  <div>
                    <div className="text-[11px] text-zinc-400">{tr('logicalVsHost')}</div>
                    <div className="font-mono font-semibold mt-0.5">
                      {formatBytes(selectedDisk.logicalSizeBytes)}
                      <span className="text-zinc-400 font-normal"> / {formatBytes(selectedDisk.hostFileSizeBytes)}</span>
                    </div>
                  </div>
                  <div className="md:col-span-2">
                    {primaryVol && primaryVol.totalBytes > 0 ? (
                      <div className="space-y-1">
                        <div className="flex items-center justify-between text-[11px]">
                          <span className="text-zinc-500 dark:text-zinc-400">
                            {tr('volumeInfo', {
                              label: primaryVol.label || tr('unnamedVolume'),
                              fs: primaryVol.fileSystem || '—',
                            })}
                          </span>
                          <span className="font-mono text-zinc-600 dark:text-zinc-300">
                            {tr('usedFree', {
                              used: formatBytes(usedBytes),
                              free: formatBytes(primaryVol.freeBytes),
                              pct: formatPercent(usedBytes, primaryVol.totalBytes),
                            })}
                          </span>
                        </div>
                        <div className="h-2 rounded-full bg-zinc-200 dark:bg-zinc-800 overflow-hidden">
                          <div
                            className={`h-full rounded-full transition-all ${
                              usedPct > 90 ? 'bg-red-500' : usedPct > 75 ? 'bg-amber-500' : 'bg-[#0067C0] dark:bg-[#60CDFF]'
                            }`}
                            style={{ width: `${Math.max(1, usedPct)}%` }}
                          />
                        </div>
                      </div>
                    ) : (
                      <div className="text-[11px] text-zinc-400">
                        {selectedDisk.indexSummary
                          ? tr('indexedStats', {
                              files: selectedDisk.indexSummary.fileCount.toLocaleString(),
                              size: formatBytes(selectedDisk.indexSummary.totalBytes),
                            })
                          : tr('mountToSeeSpace')}
                      </div>
                    )}
                  </div>
                </div>

                <div className="space-y-2.5">
                  {selectedDisk.attached && !selectedDisk.silentPreviewActive ? (
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        disabled={selectedBusy}
                        onClick={() => void handleDismount(selectedDisk)}
                        className="fluent-btn-danger"
                      >
                        <Power className="w-3.5 h-3.5" />
                        {selectedBusy ? tr('unmounting') : tr('unmountDisk')}
                      </button>
                      {!selectedDisk.primaryDriveLetter && (
                        <>
                          <select
                            className="fluent-input w-28"
                            value={selectedLetter}
                            onChange={e => {
                              const val = e.target.value
                              setSelectedLetter(val)
                              void window.wvd.updateDiskMeta(selectedDisk.path, { preferredDriveLetter: val })
                            }}
                            title={tr('preferredLetter')}
                          >
                            <option value="">{tr('autoLetter')}</option>
                            {availableLettersForSelected.map(l => (
                              <option key={l} value={l}>{tr('driveOption', { l })}</option>
                            ))}
                          </select>
                          <button
                            type="button"
                            disabled={selectedBusy}
                            onClick={() => void handleMount(selectedDisk, selectedLetter, selectedDisk.readOnly)}
                            className="fluent-btn-primary"
                          >
                            <HardDrive className="w-3.5 h-3.5" />
                            {selectedBusy
                              ? tr('mounting')
                              : selectedLetter
                                ? tr('assignToLetterBtn', { l: selectedLetter })
                                : tr('assignLetterBtn')}
                          </button>
                        </>
                      )}
                      {(selectedDisk.primaryDriveLetter || selectedDisk.mountPaths.length > 0) && (
                        <>
                          <button
                            type="button"
                            onClick={() => void window.wvd.openDiskInExplorer(selectedDisk.id)}
                            className="fluent-btn-primary"
                          >
                            <ExternalLink className="w-3.5 h-3.5" />
                            {tr('openDrive', {
                              target: selectedDisk.primaryDriveLetter
                                ? `${selectedDisk.primaryDriveLetter}:\\`
                                : tr('mountFolderLabel'),
                            })}
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              const root = selectedDisk.primaryDriveLetter
                                ? `${selectedDisk.primaryDriveLetter}:\\`
                                : selectedDisk.mountPaths[0] || ''
                              setTransferInitSrc(root)
                              setShowTransfer(true)
                            }}
                            className="fluent-btn-secondary"
                          >
                            <Zap className="w-3.5 h-3.5 text-emerald-500" />
                            {tr('transferBtn')}
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setShareModalDiskId(selectedDisk.id)
                              setShowShareModal(true)
                            }}
                            className={
                              selectedDisk.activeShare
                                ? 'fluent-btn-secondary border-sky-400/70 text-sky-700 dark:text-sky-300 bg-sky-50/60 dark:bg-sky-950/40'
                                : 'fluent-btn-secondary'
                            }
                          >
                            <Share2 className="w-3.5 h-3.5 text-sky-500" />
                            {selectedDisk.activeShare
                              ? shareLabel(selectedDisk.activeShare)
                              : tr('shareBtn')}
                          </button>
                        </>
                      )}

                      <div className="h-4 w-px bg-zinc-200 dark:bg-zinc-700 mx-1 hidden sm:block" />

                      <label className="inline-flex items-center gap-1.5 text-xs text-zinc-600 dark:text-zinc-300 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={selectedDisk.autoMountOnBoot}
                          onChange={e => {
                            const checked = e.target.checked
                            void window.wvd.updateDiskMeta(selectedDisk.path, { autoMountOnBoot: checked })
                            if (checked && !helper?.installed) {
                              showToast(tr('toastAutoMountHint'))
                            }
                          }}
                        />
                        {tr('autoMountBoot')}
                      </label>
                    </div>
                  ) : (
                    <>
                      {/* Explicit Drive Letter vs Folder Mount Radio Cards */}
                      {selectedDisk.format !== 'iso' && (
                        <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                          <label
                            className={`flex items-start gap-2 px-3 py-2 rounded-xl border cursor-pointer transition ${
                              mountMode === 'drive'
                                ? 'border-[#0067C0] bg-[#0067C0]/5 dark:border-[#60CDFF] dark:bg-[#60CDFF]/10'
                                : 'border-zinc-200/90 dark:border-zinc-700/80 hover:bg-zinc-50 dark:hover:bg-zinc-800/40'
                            }`}
                          >
                            <input
                              type="radio"
                              name="quickMountMode"
                              checked={mountMode === 'drive'}
                              onChange={() => setMountMode('drive')}
                              className="mt-0.5 accent-[#0067C0] dark:accent-[#60CDFF]"
                            />
                            <div className="min-w-0">
                              <div className="flex items-center gap-1.5 text-xs font-semibold">
                                <span>{tr('mountToDriveTitle')}</span>
                                <span className="px-1.5 py-0.5 rounded-full text-[9px] font-medium bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300">
                                  {tr('recommendedBadge')}
                                </span>
                              </div>
                              <p className="text-[10px] text-zinc-500 dark:text-zinc-400 mt-0.5 leading-snug">
                                {tr('mountToDrivePro')}
                              </p>
                            </div>
                          </label>

                          <label
                            className={`flex items-start gap-2 px-3 py-2 rounded-xl border cursor-pointer transition ${
                              mountMode === 'folder'
                                ? 'border-[#0067C0] bg-[#0067C0]/5 dark:border-[#60CDFF] dark:bg-[#60CDFF]/10'
                                : 'border-zinc-200/90 dark:border-zinc-700/80 hover:bg-zinc-50 dark:hover:bg-zinc-800/40'
                            }`}
                          >
                            <input
                              type="radio"
                              name="quickMountMode"
                              checked={mountMode === 'folder'}
                              onChange={() => setMountMode('folder')}
                              className="mt-0.5 accent-[#0067C0] dark:accent-[#60CDFF]"
                            />
                            <div className="min-w-0">
                              <div className="text-xs font-semibold">{tr('mountToFolderTitle')}</div>
                              <p className="text-[10px] text-zinc-500 dark:text-zinc-400 mt-0.5 leading-snug">
                                {tr('mountToFolderPro')}
                              </p>
                            </div>
                          </label>
                        </div>
                      )}

                      <div className="flex flex-wrap items-center gap-2">
                        {mountMode === 'drive' || selectedDisk.format === 'iso' ? (
                          <>
                            <select
                              className="fluent-input w-28"
                              value={selectedLetter}
                              onChange={e => {
                                const val = e.target.value
                                setSelectedLetter(val)
                                void window.wvd.updateDiskMeta(selectedDisk.path, { preferredDriveLetter: val })
                              }}
                              title={tr('preferredLetter')}
                            >
                              <option value="">{tr('autoLetter')}</option>
                              {availableLettersForSelected.map(l => (
                                <option key={l} value={l}>{tr('driveOption', { l })}</option>
                              ))}
                            </select>

                            <button
                              type="button"
                              disabled={selectedBusy}
                              onClick={() => void handleMount(selectedDisk, selectedLetter, mountReadOnly)}
                              className="fluent-btn-primary"
                            >
                              <Power className="w-3.5 h-3.5" />
                              {selectedBusy
                                ? tr('mounting')
                                : selectedLetter
                                  ? tr('mountToLetter', { l: selectedLetter })
                                  : tr('mountDisk')}
                            </button>
                          </>
                        ) : (
                          <>
                            <input
                              type="text"
                              className="fluent-input flex-1 min-w-[220px] font-mono"
                              placeholder={tr('folderMountPlaceholder')}
                              value={mountFolderInput}
                              onChange={e => setMountFolderInput(e.target.value)}
                            />
                            <button
                              type="button"
                              onClick={async () => {
                                const picked = await window.wvd.pickDirectory(tr('mountFolderTargetLabel'), mountFolderInput)
                                if (picked) setMountFolderInput(picked)
                              }}
                              className="fluent-btn-secondary"
                            >
                              <FolderOpen className="w-3.5 h-3.5" /> {tr('choose')}
                            </button>
                            <button
                              type="button"
                              disabled={selectedBusy || !mountFolderInput.trim()}
                              onClick={() => void handleMountFolder(selectedDisk, mountFolderInput.trim(), false)}
                              className="fluent-btn-primary"
                            >
                              <Power className="w-3.5 h-3.5" />
                              {selectedBusy ? tr('mounting') : tr('mountToFolderBtn')}
                            </button>
                          </>
                        )}

                        {selectedDisk.format !== 'iso' && (
                          <label className="inline-flex items-center gap-1.5 text-xs text-zinc-600 dark:text-zinc-300 px-2 cursor-pointer">
                            <input
                              type="checkbox"
                              checked={mountReadOnly}
                              onChange={e => setMountReadOnly(e.target.checked)}
                            />
                            {tr('readOnlyMount')}
                          </label>
                        )}

                        <div className="h-4 w-px bg-zinc-200 dark:bg-zinc-700 mx-1 hidden sm:block" />

                        <label className="inline-flex items-center gap-1.5 text-xs text-zinc-600 dark:text-zinc-300 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={selectedDisk.autoMountOnBoot}
                            onChange={e => {
                              const checked = e.target.checked
                              void window.wvd.updateDiskMeta(selectedDisk.path, { autoMountOnBoot: checked })
                              if (checked && !helper?.installed) {
                                showToast(tr('toastAutoMountHint'))
                              }
                            }}
                          />
                          {tr('autoMountBoot')}
                        </label>
                      </div>
                    </>
                  )}
                </div>
              </section>

              <div className="shrink-0">
                <AdvancedToolsDrawer
                  locale={locale}
                  disk={selectedDisk}
                  busy={selectedBusy}
                  onOptimize={mode => handleOptimize(selectedDisk, mode)}
                  onResize={(gb, ext) => handleResize(selectedDisk, gb, ext)}
                  onMountFolder={(mp, keepLetter) => handleMountFolder(selectedDisk, mp, keepLetter)}
                  onConvert={(dst, fmt, type) => handleConvert(selectedDisk, dst, fmt, type)}
                  onOpenTransfer={() => {
                    const root =
                      selectedDisk.attached && !selectedDisk.silentPreviewActive
                        ? selectedDisk.primaryDriveLetter
                          ? `${selectedDisk.primaryDriveLetter}:\\`
                          : selectedDisk.mountPaths[0] || ''
                        : ''
                    setTransferInitSrc(root)
                    setShowTransfer(true)
                  }}
                />
              </div>

              <FilePreviewPane
                locale={locale}
                disk={selectedDisk}
                initialPath={jumpPath}
                indexJob={indexJobs[selectedDisk.id]}
                onStartSilentPreview={() => window.wvd.startSilentPreview(selectedDisk.path).then(() => {})}
                onStopSilentPreview={() => window.wvd.stopSilentPreview(selectedDisk.path)}
                onStartIndex={() => window.wvd.startIndex(selectedDisk.id)}
                onCancelIndex={() => window.wvd.cancelIndex(selectedDisk.id)}
                onToast={showToast}
              />
            </>
          )}
        </main>
      </div>

      {showTransfer && (
        <TransferModal
          locale={locale}
          disks={disks}
          initialSource={transferInitSrc}
          onClose={() => setShowTransfer(false)}
        />
      )}

      {showCreate && (
        <CreateDiskModal
          locale={locale}
          defaultDir={config?.watchDirs[0] || snapshot?.defaultCreateDir || ''}
          onClose={() => setShowCreate(false)}
          onCreate={handleCreateDisk}
        />
      )}

      {showSettings && config && helper && (
        <SettingsModal
          locale={locale}
          config={config}
          helper={helper}
          dataDir={snapshot?.dataDir ?? ''}
          onClose={() => setShowSettings(false)}
          onPatchConfig={async patch => {
            await window.wvd.patchConfig(patch)
          }}
          onAddWatchDir={async () => {
            await window.wvd.addWatchDir()
          }}
          onRemoveWatchDir={async dir => {
            await window.wvd.removeWatchDir(dir)
          }}
          onInstallHelper={async () => {
            await window.wvd.installHelper()
          }}
          onUninstallHelper={async () => {
            await window.wvd.uninstallHelper()
          }}
        />
      )}

      {renameTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 backdrop-blur-[2px] p-4">
          <div className="w-full max-w-md rounded-2xl bg-white dark:bg-[#222227] border border-zinc-200 dark:border-zinc-800 shadow-2xl p-5 space-y-4">
            <h3 className="text-sm font-semibold">{tr('renameTitle')}</h3>
            <input
              type="text"
              className="fluent-input w-full"
              value={renameInput}
              onChange={e => setRenameInput(e.target.value)}
              onKeyDown={e => e.key === 'Enter' && void handleRenameConfirm()}
              autoFocus
            />
            <div className="flex justify-end gap-2">
              <button onClick={() => setRenameTarget(null)} className="fluent-btn-secondary">{tr('cancel')}</button>
              <button onClick={() => void handleRenameConfirm()} className="fluent-btn-primary">{tr('renameConfirm')}</button>
            </div>
          </div>
        </div>
      )}

      {deleteTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 backdrop-blur-[2px] p-4">
          <div className="w-full max-w-md rounded-2xl bg-white dark:bg-[#222227] border border-zinc-200 dark:border-zinc-800 shadow-2xl p-5 space-y-4">
            <h3 className="text-sm font-semibold text-red-600 dark:text-red-400">{tr('deleteTitle')}</h3>
            <p className="text-xs text-zinc-600 dark:text-zinc-300 leading-relaxed">
              {tr('deleteTarget')}
              <span className="font-mono font-semibold">{deleteTarget.name}</span> ({formatBytes(deleteTarget.hostFileSizeBytes)})
            </p>
            <label className="flex items-start gap-2 text-xs text-red-600 dark:text-red-400 cursor-pointer p-2.5 rounded-xl bg-red-50 dark:bg-red-950/40 border border-red-200/70 dark:border-red-900">
              <input
                type="checkbox"
                className="mt-0.5"
                checked={deletePhysicalFile}
                onChange={e => setDeletePhysicalFile(e.target.checked)}
              />
              <span>{tr('deletePhysicalLabel')}</span>
            </label>
            <div className="flex justify-end gap-2">
              <button onClick={() => setDeleteTarget(null)} className="fluent-btn-secondary">{tr('cancel')}</button>
              <button onClick={() => void handleDeleteConfirm()} className="fluent-btn-danger">
                {deletePhysicalFile ? tr('deletePhysicalBtn') : tr('deleteRecordBtn')}
              </button>
            </div>
          </div>
        </div>
      )}

      {showShareModal && (
        <ShareDiskModal
          initialDisk={shareModalDiskId ? disks.find(d => d.id === shareModalDiskId) ?? null : null}
          allDisks={disks}
          activeShares={snapshot?.activeShares ?? []}
          savedShares={config?.customShares ?? []}
          locale={locale}
          onClose={() => setShowShareModal(false)}
          onToast={showToast}
        />
      )}

      {showCloseConfirm && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 backdrop-blur-[2px] p-4">
          <div className="w-full max-w-md rounded-2xl bg-white dark:bg-[#222227] border border-zinc-200 dark:border-zinc-800 shadow-2xl p-5 space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold">{tr('closeDialogTitle')}</h3>
              <button
                type="button"
                onClick={() => setShowCloseConfirm(false)}
                className="p-1 rounded-lg hover:bg-zinc-100 dark:hover:bg-zinc-800 text-zinc-500"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <p className="text-xs text-zinc-600 dark:text-zinc-300 leading-relaxed">
              {tr('closeDialogDesc')}
            </p>
            <label className="flex items-center gap-2 text-xs text-zinc-600 dark:text-zinc-300 cursor-pointer">
              <input
                type="checkbox"
                checked={rememberCloseChoice}
                onChange={e => setRememberCloseChoice(e.target.checked)}
              />
              <span>{tr('closeRememberLabel')}</span>
            </label>
            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setShowCloseConfirm(false)}
                className="fluent-btn-secondary"
              >
                {tr('cancel')}
              </button>
              <button
                type="button"
                onClick={() => {
                  setShowCloseConfirm(false)
                  void window.wvd.resolveClose('exit', rememberCloseChoice)
                }}
                className="fluent-btn-danger"
              >
                {tr('closeExitBtn')}
              </button>
              <button
                type="button"
                onClick={() => {
                  setShowCloseConfirm(false)
                  void window.wvd.resolveClose('tray', rememberCloseChoice)
                }}
                className="fluent-btn-primary"
              >
                {tr('closeToTrayBtn')}
              </button>
            </div>
          </div>
        </div>
      )}

      {toast && (
        <div
          className={`fixed bottom-4 right-4 z-50 max-w-md px-4 py-2.5 rounded-xl shadow-xl border text-xs font-medium flex items-center gap-2 ${
            toast.isError
              ? 'bg-red-600 text-white border-red-500'
              : 'bg-zinc-900 text-white border-zinc-700 dark:bg-zinc-100 dark:text-zinc-900 dark:border-zinc-300'
          }`}
        >
          <span>{toast.text}</span>
          <button onClick={() => setToast(null)} className="opacity-70 hover:opacity-100">
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}
    </div>
  )
}
