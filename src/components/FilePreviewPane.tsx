import React, { useEffect, useMemo, useState } from 'react'
import {
  ArrowUp,
  Database,
  Download,
  ExternalLink,
  Eye,
  EyeOff,
  File,
  FileCode2,
  FileImage,
  FileText,
  Folder,
  RefreshCw,
  Search,
  X,
} from 'lucide-react'
import { formatBytes, formatDateTime, formatPercent } from '../shared/format'
import { t } from '../shared/i18n'
import type {
  BrowseEntry,
  BrowseResult,
  DiskEntry,
  FilePreviewContent,
  IndexProgress,
  Locale,
  PreviewSourceMode,
} from '../shared/types'

interface Props {
  locale: Locale
  disk: DiskEntry
  initialPath?: string
  indexJob?: IndexProgress
  onStartSilentPreview: () => Promise<void>
  onStopSilentPreview: () => Promise<void>
  onStartIndex: () => Promise<void>
  onCancelIndex: () => Promise<void>
  onToast: (msg: string, isError?: boolean) => void
}

const CODE_EXTS = new Set(['.ts', '.tsx', '.js', '.jsx', '.json', '.py', '.ps1', '.cpp', '.c', '.h', '.cs', '.rs', '.go', '.yml', '.yaml', '.xml', '.html', '.css', '.sql', '.sh'])
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.svg', '.ico'])

function renderEntryIcon(entry: BrowseEntry) {
  if (entry.isDir) return <Folder className="w-4 h-4 text-amber-500 shrink-0" />
  if (IMAGE_EXTS.has(entry.ext)) return <FileImage className="w-4 h-4 text-emerald-500 shrink-0" />
  if (CODE_EXTS.has(entry.ext)) return <FileCode2 className="w-4 h-4 text-sky-500 shrink-0" />
  if (['.txt', '.md', '.log', '.csv'].includes(entry.ext)) return <FileText className="w-4 h-4 text-zinc-500 shrink-0" />
  return <File className="w-4 h-4 text-zinc-400 shrink-0" />
}

export const FilePreviewPane: React.FC<Props> = ({
  locale,
  disk,
  initialPath,
  indexJob,
  onStartSilentPreview,
  onStopSilentPreview,
  onStartIndex,
  onCancelIndex,
  onToast,
}) => {
  const tr = (k: string, v?: Record<string, string | number>) => t(locale, k, v)
  const canBrowseLive = disk.attached || disk.silentPreviewActive
  const [mode, setMode] = useState<PreviewSourceMode>(canBrowseLive ? 'live' : 'indexed')
  const [currentPath, setCurrentPath] = useState(initialPath || '')
  const [filterText, setFilterText] = useState('')
  const [browseData, setBrowseData] = useState<BrowseResult | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [selectedEntry, setSelectedEntry] = useState<BrowseEntry | null>(null)
  const [preview, setPreview] = useState<FilePreviewContent | null>(null)
  const [previewLoading, setPreviewLoading] = useState(false)
  const [silentBusy, setSilentBusy] = useState(false)

  useEffect(() => {
    const nextMode: PreviewSourceMode = disk.attached || disk.silentPreviewActive ? 'live' : 'indexed'
    setMode(nextMode)
    setCurrentPath(initialPath || '')
    setSelectedEntry(null)
    setPreview(null)
    setFilterText('')
  }, [disk.id])

  useEffect(() => {
    if (initialPath !== undefined) {
      setCurrentPath(initialPath)
    }
  }, [initialPath])

  useEffect(() => {
    if (disk.silentPreviewActive && mode !== 'live') {
      setMode('live')
    }
    if (!disk.attached && !disk.silentPreviewActive && mode === 'live') {
      setMode('indexed')
    }
  }, [disk.attached, disk.silentPreviewActive])

  const loadDirectory = async (pathToLoad: string, sourceMode: PreviewSourceMode) => {
    setLoading(true)
    setError('')
    try {
      const res = await window.wvd.browseFiles(disk.id, pathToLoad, sourceMode)
      setBrowseData(res)
    } catch (err) {
      setBrowseData(null)
      setError((err as Error).message || 'Browse failed')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void loadDirectory(currentPath, mode)
  }, [disk.id, currentPath, mode, disk.indexSummary?.lastIndexedAt, disk.attached, disk.silentPreviewActive])

  const loadFilePreview = async (entry: BrowseEntry) => {
    setSelectedEntry(entry)
    if (entry.isDir) {
      setPreview(null)
      return
    }
    setPreviewLoading(true)
    try {
      const res = await window.wvd.readFilePreview(disk.id, entry.relPath)
      setPreview(res)
    } catch (err) {
      setPreview({
        kind: 'unavailable',
        name: entry.name,
        relPath: entry.relPath,
        sizeBytes: entry.sizeBytes,
        mtimeMs: entry.mtimeMs,
        ext: entry.ext,
        message: (err as Error).message || 'Preview unavailable',
        canOpenNative: false,
        canCopyOut: false,
      })
    } finally {
      setPreviewLoading(false)
    }
  }

  const filteredEntries = useMemo(() => {
    const list = browseData?.entries ?? []
    const q = filterText.trim().toLowerCase()
    if (!q) return list
    return list.filter(e => e.name.toLowerCase().includes(q))
  }, [browseData, filterText])

  const breadcrumbs = useMemo(() => {
    if (!currentPath) return []
    const parts = currentPath.split('\\').filter(Boolean)
    return parts.map((label, idx) => ({
      label,
      path: parts.slice(0, idx + 1).join('\\'),
    }))
  }, [currentPath])

  const goUp = () => {
    if (!currentPath) return
    const idx = currentPath.lastIndexOf('\\')
    setCurrentPath(idx === -1 ? '' : currentPath.slice(0, idx))
    setSelectedEntry(null)
    setPreview(null)
  }

  const handleCopyOut = async (entry: BrowseEntry) => {
    try {
      const saved = await window.wvd.copyOutFile(disk.id, entry.relPath, entry.isDir)
      if (saved) onToast(tr('toastCopiedOut', { path: saved }))
    } catch (err) {
      onToast((err as Error).message, true)
    }
  }

  const handleOpenNative = async (entry: BrowseEntry) => {
    try {
      await window.wvd.openFileNative(disk.id, entry.relPath)
    } catch (err) {
      onToast((err as Error).message, true)
    }
  }

  const handleToggleSilent = async () => {
    setSilentBusy(true)
    try {
      if (disk.silentPreviewActive) {
        await onStopSilentPreview()
        setMode('indexed')
      } else {
        await onStartSilentPreview()
        setMode('live')
      }
    } catch (err) {
      onToast((err as Error).message, true)
    } finally {
      setSilentBusy(false)
    }
  }

  const parentTotal = browseData?.parentTotalBytes || 0

  return (
    <div className="fluent-card flex-1 min-h-0 flex flex-col overflow-hidden">
      {/* Preview Toolbar */}
      <div className="px-3.5 py-2.5 border-b border-zinc-200/80 dark:border-zinc-800 flex flex-wrap items-center justify-between gap-2 bg-zinc-50/60 dark:bg-zinc-900/30">
        <div className="flex items-center gap-1.5 flex-wrap">
          <div className="inline-flex rounded-lg bg-zinc-200/70 dark:bg-zinc-800 p-0.5 text-xs">
            <button
              type="button"
              onClick={() => setMode('indexed')}
              className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md font-medium transition ${
                mode === 'indexed'
                  ? 'bg-white dark:bg-zinc-700 text-zinc-900 dark:text-zinc-100 shadow-sm'
                  : 'text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200'
              }`}
            >
              <Database className="w-3.5 h-3.5" />
              {tr('tabIndexed')}
            </button>
            <button
              type="button"
              disabled={!canBrowseLive}
              onClick={() => setMode('live')}
              className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md font-medium transition disabled:opacity-45 ${
                mode === 'live'
                  ? 'bg-white dark:bg-zinc-700 text-zinc-900 dark:text-zinc-100 shadow-sm'
                  : 'text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200'
              }`}
            >
              <Eye className="w-3.5 h-3.5" />
              {tr('tabLive')}
            </button>
          </div>

          {!disk.attached && !disk.silentPreviewActive && (
            <button
              type="button"
              disabled={silentBusy}
              onClick={handleToggleSilent}
              className="fluent-btn-primary"
            >
              <Eye className="w-3.5 h-3.5" />
              {silentBusy ? tr('silentMounting') : tr('silentPreviewBtn')}
            </button>
          )}

          {disk.silentPreviewActive && (
            <button
              type="button"
              disabled={silentBusy}
              onClick={handleToggleSilent}
              className="fluent-btn-danger"
            >
              <EyeOff className="w-3.5 h-3.5" />
              {silentBusy ? tr('unmounting') : tr('stopSilentBtn')}
            </button>
          )}

          {canBrowseLive && !indexJob && (
            <button
              type="button"
              onClick={onStartIndex}
              className="fluent-btn-secondary"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              {disk.indexSummary ? tr('refreshIndex') : tr('buildIndex')}
            </button>
          )}
        </div>

        <div className="flex items-center gap-2">
          {disk.indexSummary && mode === 'indexed' && (
            <span className="text-[11px] text-zinc-400">
              {tr('snapshotInfo', {
                time: formatDateTime(disk.indexSummary.lastIndexedAt),
                files: disk.indexSummary.fileCount.toLocaleString(),
              })}
            </span>
          )}
          <div className="relative">
            <Search className="w-3.5 h-3.5 text-zinc-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              className="fluent-input pl-9 pr-7 w-48"
              placeholder={tr('filterFolderPlaceholder')}
              value={filterText}
              onChange={e => setFilterText(e.target.value)}
            />
            {filterText && (
              <button
                onClick={() => setFilterText('')}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-zinc-400 hover:text-zinc-600"
              >
                <X className="w-3 h-3" />
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Silent Preview Banner */}
      {disk.silentPreviewActive && (
        <div className="px-4 py-1.5 bg-sky-50 dark:bg-sky-950/50 border-b border-sky-200/70 dark:border-sky-900/70 flex items-center justify-between text-xs text-sky-800 dark:text-sky-200">
          <span>{tr('silentBanner')}</span>
        </div>
      )}

      {/* Indexing Progress Banner */}
      {indexJob && indexJob.status === 'running' && (
        <div className="px-4 py-1.5 bg-amber-50 dark:bg-amber-950/40 border-b border-amber-200/70 dark:border-amber-900/60 flex items-center justify-between gap-3 text-xs text-amber-800 dark:text-amber-200">
          <div className="flex items-center gap-2 min-w-0">
            <RefreshCw className="w-3.5 h-3.5 animate-spin shrink-0" />
            <span className="truncate">
              {tr('indexingProgress', {
                files: indexJob.scannedFiles.toLocaleString(),
                size: formatBytes(indexJob.scannedBytes),
              })}
              {indexJob.currentPath ? ` — ${indexJob.currentPath}` : ''}
            </span>
          </div>
          <button onClick={onCancelIndex} className="text-[11px] underline shrink-0 hover:opacity-80">
            {tr('cancelScan')}
          </button>
        </div>
      )}

      {/* Breadcrumbs */}
      <div className="px-3.5 py-1.5 border-b border-zinc-200/70 dark:border-zinc-800 flex items-center gap-1 text-xs overflow-x-auto">
        <button
          type="button"
          onClick={goUp}
          disabled={!currentPath}
          className="p-1 rounded hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-30"
          title={tr('upLevelTip')}
        >
          <ArrowUp className="w-3.5 h-3.5" />
        </button>
        <button
          type="button"
          onClick={() => {
            setCurrentPath('')
            setSelectedEntry(null)
            setPreview(null)
          }}
          className="px-1.5 py-0.5 rounded hover:bg-zinc-100 dark:hover:bg-zinc-800 font-medium text-zinc-700 dark:text-zinc-200 shrink-0"
        >
          {disk.primaryDriveLetter ? `${disk.primaryDriveLetter}:\\` : tr('rootDir')}
        </button>
        {breadcrumbs.map(b => (
          <React.Fragment key={b.path}>
            <span className="text-zinc-400">/</span>
            <button
              type="button"
              onClick={() => {
                setCurrentPath(b.path)
                setSelectedEntry(null)
                setPreview(null)
              }}
              className="px-1.5 py-0.5 rounded hover:bg-zinc-100 dark:hover:bg-zinc-800 text-zinc-700 dark:text-zinc-200 shrink-0 max-w-[180px] truncate"
            >
              {b.label}
            </button>
          </React.Fragment>
        ))}
      </div>

      {/* Split Explorer + Content Inspector */}
      <div className="flex-1 min-h-0 flex divide-x divide-zinc-200/80 dark:divide-zinc-800">
        <div className="flex-1 min-w-0 overflow-y-auto">
          {loading ? (
            <div className="h-full flex items-center justify-center text-xs text-zinc-400">{tr('loadingDir')}</div>
          ) : error ? (
            <div className="h-full flex flex-col items-center justify-center p-6 text-center gap-2">
              <div className="text-xs text-red-500">{error}</div>
            </div>
          ) : mode === 'indexed' && !disk.indexSummary ? (
            <div className="h-full flex flex-col items-center justify-center p-6 text-center gap-3">
              <Database className="w-8 h-8 text-zinc-300 dark:text-zinc-700" />
              <div className="text-xs text-zinc-500 max-w-sm">{tr('noIndexYet')}</div>
              {canBrowseLive ? (
                <button onClick={onStartIndex} className="fluent-btn-primary">
                  {tr('scanIndexNow')}
                </button>
              ) : (
                <button onClick={handleToggleSilent} disabled={silentBusy} className="fluent-btn-primary">
                  <Eye className="w-3.5 h-3.5" />
                  {silentBusy ? tr('silentMounting') : tr('openSilentNow')}
                </button>
              )}
            </div>
          ) : filteredEntries.length === 0 ? (
            <div className="h-full flex items-center justify-center text-xs text-zinc-400">{tr('dirEmpty')}</div>
          ) : (
            <table className="w-full text-xs border-collapse">
              <thead className="sticky top-0 bg-zinc-50/95 dark:bg-[#222227]/95 backdrop-blur border-b border-zinc-200/70 dark:border-zinc-800 text-[11px] text-zinc-500">
                <tr>
                  <th className="text-left font-medium px-3 py-2">{tr('colName')}</th>
                  <th className="text-left font-medium px-2 py-2 w-28">{tr('colRatio')}</th>
                  <th className="text-right font-medium px-2 py-2 w-24">{tr('colSize')}</th>
                  <th className="text-right font-medium px-3 py-2 w-32 hidden xl:table-cell">{tr('colModified')}</th>
                  <th className="w-16 px-2 py-2"></th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-100 dark:divide-zinc-800/60">
                {filteredEntries.map(entry => {
                  const pct = parentTotal > 0 ? Math.min(100, (entry.sizeBytes / parentTotal) * 100) : 0
                  const isSelected = selectedEntry?.relPath === entry.relPath
                  return (
                    <tr
                      key={entry.relPath}
                      onClick={() => void loadFilePreview(entry)}
                      onDoubleClick={() => {
                        if (entry.isDir) {
                          setCurrentPath(entry.relPath)
                          setSelectedEntry(null)
                          setPreview(null)
                        } else if (disk.primaryDriveLetter || disk.mountPaths.length > 0) {
                          void handleOpenNative(entry)
                        }
                      }}
                      className={`group cursor-pointer transition ${
                        isSelected
                          ? 'bg-[#0067C0]/10 dark:bg-[#60CDFF]/15'
                          : 'hover:bg-zinc-100/70 dark:hover:bg-zinc-800/50'
                      }`}
                    >
                      <td className="px-3 py-1.5 max-w-[260px]">
                        <div className="flex items-center gap-2 min-w-0">
                          {renderEntryIcon(entry)}
                          <span className="truncate text-zinc-800 dark:text-zinc-100">{entry.name}</span>
                        </div>
                      </td>
                      <td className="px-2 py-1.5">
                        {entry.sizeBytes > 0 && parentTotal > 0 ? (
                          <div className="flex items-center gap-1.5">
                            <div className="flex-1 h-1.5 rounded-full bg-zinc-200/80 dark:bg-zinc-800 overflow-hidden">
                              <div
                                className={`h-full rounded-full ${
                                  entry.isDir
                                    ? 'bg-amber-400 dark:bg-amber-500'
                                    : 'bg-[#0067C0] dark:bg-[#60CDFF]'
                                }`}
                                style={{ width: `${Math.max(2, pct)}%` }}
                              />
                            </div>
                            <span className="text-[10px] text-zinc-400 w-9 text-right">
                              {formatPercent(entry.sizeBytes, parentTotal)}
                            </span>
                          </div>
                        ) : (
                          <span className="text-[10px] text-zinc-400">—</span>
                        )}
                      </td>
                      <td className="px-2 py-1.5 text-right font-mono text-[11px] text-zinc-600 dark:text-zinc-300">
                        {entry.isDir && entry.sizeBytes === 0 ? '—' : formatBytes(entry.sizeBytes)}
                      </td>
                      <td className="px-3 py-1.5 text-right font-mono text-[11px] text-zinc-400 hidden xl:table-cell">
                        {formatDateTime(entry.mtimeMs)}
                      </td>
                      <td className="px-2 py-1.5 text-right">
                        {canBrowseLive && (
                          <div className="opacity-0 group-hover:opacity-100 flex items-center justify-end gap-1 transition">
                            <button
                              type="button"
                              title={tr('copyOutTip')}
                              onClick={e => {
                                e.stopPropagation()
                                void handleCopyOut(entry)
                              }}
                              className="p-1 rounded hover:bg-zinc-200 dark:hover:bg-zinc-700 text-zinc-600 dark:text-zinc-300"
                            >
                              <Download className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        )}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          )}
        </div>

        {/* Right File Content Inspector */}
        <div className="w-80 xl:w-96 shrink-0 flex flex-col bg-zinc-50/40 dark:bg-zinc-900/20 overflow-hidden">
          {!selectedEntry ? (
            <div className="h-full flex flex-col items-center justify-center p-6 text-center text-xs text-zinc-400 gap-1.5">
              <FileText className="w-7 h-7 text-zinc-300 dark:text-zinc-700" />
              <span>{tr('selectFileHint')}</span>
              <span className="text-[11px]">{tr('dblClickDirHint')}</span>
            </div>
          ) : selectedEntry.isDir ? (
            <div className="p-4 space-y-3 text-xs">
              <div className="flex items-center gap-2">
                <Folder className="w-5 h-5 text-amber-500 shrink-0" />
                <div className="font-semibold truncate">{selectedEntry.name}</div>
              </div>
              <div className="space-y-1.5 text-zinc-500 dark:text-zinc-400">
                <div>{tr('propPath')}<span className="font-mono break-all text-zinc-700 dark:text-zinc-300">{selectedEntry.relPath}</span></div>
                <div>{tr('propTotalSize')}<span className="font-mono text-zinc-700 dark:text-zinc-300">{selectedEntry.sizeBytes > 0 ? formatBytes(selectedEntry.sizeBytes) : tr('visibleAfterIndex')}</span></div>
                <div>{tr('propModified')}<span className="font-mono">{formatDateTime(selectedEntry.mtimeMs)}</span></div>
              </div>
              <div className="flex gap-2 pt-2">
                <button
                  onClick={() => {
                    setCurrentPath(selectedEntry.relPath)
                    setSelectedEntry(null)
                    setPreview(null)
                  }}
                  className="fluent-btn-primary flex-1"
                >
                  {tr('openDir')}
                </button>
                {canBrowseLive && (
                  <button onClick={() => handleCopyOut(selectedEntry)} className="fluent-btn-secondary">
                    <Download className="w-3.5 h-3.5" /> {tr('copyOut')}
                  </button>
                )}
              </div>
            </div>
          ) : previewLoading ? (
            <div className="h-full flex items-center justify-center text-xs text-zinc-400">{tr('loadingPreview')}</div>
          ) : preview ? (
            <div className="h-full flex flex-col overflow-hidden">
              <div className="p-3 border-b border-zinc-200/70 dark:border-zinc-800 space-y-2">
                <div className="font-semibold text-xs truncate" title={preview.name}>{preview.name}</div>
                <div className="flex items-center justify-between text-[11px] text-zinc-400 font-mono">
                  <span>{formatBytes(preview.sizeBytes || selectedEntry.sizeBytes)}</span>
                  <span>{formatDateTime(preview.mtimeMs || selectedEntry.mtimeMs)}</span>
                </div>
                <div className="flex gap-1.5">
                  {preview.canCopyOut && (
                    <button onClick={() => handleCopyOut(selectedEntry)} className="fluent-btn-primary flex-1">
                      <Download className="w-3.5 h-3.5" /> {tr('copyOutOneClick')}
                    </button>
                  )}
                  {preview.canOpenNative && (
                    <button onClick={() => handleOpenNative(selectedEntry)} className="fluent-btn-secondary">
                      <ExternalLink className="w-3.5 h-3.5" /> {tr('openNative')}
                    </button>
                  )}
                </div>
              </div>

              <div className="flex-1 min-h-0 overflow-auto p-3">
                {preview.kind === 'image' && preview.dataUrl ? (
                  <div className="flex items-center justify-center bg-zinc-200/40 dark:bg-zinc-950/60 rounded-lg p-2">
                    <img src={preview.dataUrl} alt={preview.name} className="max-w-full max-h-[380px] object-contain rounded" />
                  </div>
                ) : preview.kind === 'text' ? (
                  <div className="space-y-2">
                    {preview.truncated && (
                      <div className="text-[11px] text-amber-600 dark:text-amber-400">{tr('truncatedHint')}</div>
                    )}
                    <pre className="text-[11px] leading-relaxed font-mono whitespace-pre-wrap break-all text-zinc-700 dark:text-zinc-200 select-text">
                      {preview.text || tr('emptyFile')}
                    </pre>
                  </div>
                ) : (
                  <div className="text-xs text-zinc-500 dark:text-zinc-400 leading-relaxed space-y-3">
                    <p>{preview.message}</p>
                    {preview.kind === 'unavailable' && !canBrowseLive && (
                      <button onClick={handleToggleSilent} disabled={silentBusy} className="fluent-btn-primary">
                        <Eye className="w-3.5 h-3.5" /> {tr('openSilentNow')}
                      </button>
                    )}
                  </div>
                )}
              </div>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  )
}
