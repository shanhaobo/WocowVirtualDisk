import React, { useEffect, useMemo, useState } from 'react'
import {
  AlertTriangle,
  ArrowLeftRight,
  ChevronDown,
  ChevronRight,
  FolderOpen,
  HardDrive,
  Network,
  Play,
  X,
  Zap,
} from 'lucide-react'
import { t } from '../shared/i18n'
import type {
  DiskEntry,
  Locale,
  TransferMode,
  TransferOptions,
  TransferPreset,
  TransferProgress,
} from '../shared/types'
import { OperationProgressModal } from './OperationProgressModal'

interface Props {
  locale: Locale
  disks: DiskEntry[]
  initialSource?: string
  initialDest?: string
  onClose: () => void
}

const PRESET_DEFAULTS: Record<
  TransferPreset,
  Pick<
    TransferOptions,
    'threads' | 'unbufferedIo' | 'smbCompress' | 'restartable' | 'fatTimeTolerance' | 'skipAcl' | 'quietFileLog'
  >
> = {
  'small-files': {
    threads: 32,
    unbufferedIo: false,
    smbCompress: false,
    restartable: false,
    fatTimeTolerance: true,
    skipAcl: true,
    quietFileLog: false,
  },
  'smb-nas': {
    threads: 32,
    unbufferedIo: false,
    smbCompress: true,
    restartable: false,
    fatTimeTolerance: true,
    skipAcl: true,
    quietFileLog: false,
  },
  'large-hdd': {
    threads: 4,
    unbufferedIo: true,
    smbCompress: false,
    restartable: false,
    fatTimeTolerance: true,
    skipAcl: true,
    quietFileLog: false,
  },
}

export const TransferModal: React.FC<Props> = ({
  locale,
  disks,
  initialSource = '',
  initialDest = '',
  onClose,
}) => {
  const tr = (k: string, v?: Record<string, string | number>) => t(locale, k, v)
  const [sourcePath, setSourcePath] = useState(initialSource)
  const [destinationPath, setDestinationPath] = useState(initialDest)
  const [includeSourceFolder, setIncludeSourceFolder] = useState(true)
  const [mode, setMode] = useState<TransferMode>('diff')
  const [preset, setPreset] = useState<TransferPreset>('small-files')

  // Advanced options (all cardified!)
  const [showAdvanced, setShowAdvanced] = useState(false)
  const [threads, setThreads] = useState(32)
  const [unbufferedIo, setUnbufferedIo] = useState(false)
  const [smbCompress, setSmbCompress] = useState(false)
  const [restartable, setRestartable] = useState(false)
  const [fatTimeTolerance, setFatTimeTolerance] = useState(true)
  const [skipAcl, setSkipAcl] = useState(true)
  const [quietFileLog, setQuietFileLog] = useState(false)
  const [excludeText, setExcludeText] = useState('$RECYCLE.BIN, System Volume Information')
  const [retryCount, setRetryCount] = useState(2)
  const [retryWaitSec, setRetryWaitSec] = useState(1)

  const [localDrives, setLocalDrives] = useState<Array<{ letter: string; path: string }>>([])
  const [progress, setProgress] = useState<TransferProgress | null>(null)
  const [showProgressModal, setShowProgressModal] = useState(false)
  const [error, setError] = useState('')

  const mountedDisks = disks.filter(d => d.attached && !d.silentPreviewActive && (d.primaryDriveLetter || d.mountPaths.length > 0))
  const mountedLetterSet = useMemo(
    () => new Set(mountedDisks.map(d => d.primaryDriveLetter?.toUpperCase()).filter(Boolean)),
    [mountedDisks],
  )
  const otherLocalDrives = useMemo(
    () => localDrives.filter(drv => !mountedLetterSet.has(drv.letter.toUpperCase())),
    [localDrives, mountedLetterSet],
  )

  const srcClean = sourcePath.trim().replace(/\//g, '\\').replace(/\\+$/, '')
  const dstClean = destinationPath.trim().replace(/\//g, '\\').replace(/\\+$/, '')
  const isSrcRoot = /^[A-Za-z]:$/.test(srcClean) || /^\\\\[^\\]+\\[^\\]+$/.test(srcClean)
  const srcFolderName = !isSrcRoot && srcClean ? srcClean.split('\\').pop() || '' : ''
  const dstFolderName = !(/^[A-Za-z]:$/.test(dstClean) || /^\\\\[^\\]+\\[^\\]+$/.test(dstClean)) && dstClean
    ? dstClean.split('\\').pop() || ''
    : ''
  const effectiveDestination = useMemo(() => {
    if (!dstClean) return ''
    const dstNorm = /^[A-Za-z]:$/.test(dstClean) ? `${dstClean}\\` : dstClean
    if (!includeSourceFolder || !srcFolderName) return dstNorm
    if (dstFolderName && dstFolderName.toLowerCase() === srcFolderName.toLowerCase()) return dstNorm
    return dstNorm.endsWith('\\') ? `${dstNorm}${srcFolderName}` : `${dstNorm}\\${srcFolderName}`
  }, [dstClean, dstFolderName, includeSourceFolder, srcFolderName])

  useEffect(() => {
    void window.wvd.listLocalDrives().then(setLocalDrives)
    void window.wvd.getTransferProgress().then(p => {
      if (p) {
        setProgress(p)
        if (p.status === 'running') setShowProgressModal(true)
      }
    })
    const off = window.wvd.onTransferProgress(p => {
      setProgress(p)
    })
    return () => off()
  }, [])

  const applyPreset = (next: TransferPreset) => {
    setPreset(next)
    const cfg = PRESET_DEFAULTS[next]
    setThreads(cfg.threads)
    setUnbufferedIo(cfg.unbufferedIo)
    setSmbCompress(cfg.smbCompress)
    setRestartable(cfg.restartable)
    setFatTimeTolerance(cfg.fatTimeTolerance)
    setSkipAcl(cfg.skipAcl)
    setQuietFileLog(cfg.quietFileLog)
  }

  const handlePick = async (which: 'src' | 'dst') => {
    const current = which === 'src' ? sourcePath : destinationPath
    const picked = await window.wvd.pickDirectory(
      which === 'src' ? tr('sourceDirLabel') : tr('destDirLabel'),
      current,
    )
    if (!picked) return
    if (which === 'src') setSourcePath(picked)
    else setDestinationPath(picked)
  }

  const handleSwap = () => {
    setSourcePath(destinationPath)
    setDestinationPath(sourcePath)
  }

  const handleStart = async () => {
    setError('')
    const excludeDirs = excludeText
      .split(/[,，\n]+/)
      .map(s => s.trim())
      .filter(Boolean)

    // Immediately show centered foreground progress modal at t=0ms!
    setProgress({
      jobId: 'starting',
      status: 'running',
      scanningTotal: true,
      totalFiles: 0,
      totalBytes: 0,
      copiedFiles: 0,
      copiedBytes: 0,
      failedFiles: 0,
      percent: null,
      speedBytesPerSec: 0,
      filesPerSec: 0,
      elapsedSeconds: 0,
      etaSeconds: null,
      currentFile: '',
      errors: [],
      commandPreview: '',
    })
    setShowProgressModal(true)

    try {
      await window.wvd.startTransfer({
        sourcePath: sourcePath.trim(),
        destinationPath: destinationPath.trim(),
        includeSourceFolder,
        mode,
        preset,
        threads,
        unbufferedIo,
        smbCompress,
        restartable,
        fatTimeTolerance,
        skipAcl,
        quietFileLog,
        retryCount,
        retryWaitSec,
        excludeDirs,
      })
    } catch (err) {
      const clean = ((err as Error).message || 'Transfer failed').replace(
        /^Error invoking remote method '[^']+':\s*(Error:\s*)?/i,
        '',
      )
      setShowProgressModal(false)
      setProgress(null)
      setError(clean)
    }
  }

  const handleCancel = async () => {
    await window.wvd.cancelTransfer()
  }

  const getDiskRoot = (d: DiskEntry) => (d.primaryDriveLetter ? `${d.primaryDriveLetter}:\\` : d.mountPaths[0])

  // Dedicated centered foreground progress popup until work finishes!
  if (showProgressModal && progress) {
    const shownTarget = effectiveDestination || destinationPath.trim()
    return (
      <OperationProgressModal
        locale={locale}
        kind="transfer"
        subtitle={`${sourcePath.trim()}  →  ${shownTarget}`}
        transferProgress={progress}
        transferDestPath={shownTarget}
        quietFileLog={quietFileLog}
        onCancel={handleCancel}
        onOpenDestination={
          shownTarget
            ? () => void window.wvd.openPath(shownTarget)
            : undefined
        }
        onClose={() => {
          setShowProgressModal(false)
          if (progress.status === 'completed' || progress.status === 'completed-with-errors') {
            onClose()
          }
        }}
      />
    )
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 backdrop-blur-[2px] p-4">
      <div className="w-full max-w-3xl rounded-2xl bg-white dark:bg-[#222227] border border-zinc-200 dark:border-zinc-800 shadow-2xl overflow-hidden flex flex-col max-h-[88vh]">
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-3.5 border-b border-zinc-200/80 dark:border-zinc-800 shrink-0">
          <div className="flex items-center gap-2.5">
            <div className="w-7 h-7 rounded-lg bg-gradient-to-br from-emerald-500 to-teal-600 flex items-center justify-center text-white">
              <Zap className="w-4 h-4" />
            </div>
            <div>
              <h2 className="text-sm font-semibold leading-tight">{tr('transferTitle')}</h2>
              <p className="text-[11px] text-zinc-400">{tr('transferSubtitle')}</p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="p-1 rounded-lg hover:bg-zinc-100 dark:hover:bg-zinc-800 text-zinc-500"
            title={tr('cancel')}
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <div className="p-5 space-y-4 overflow-y-auto text-xs">
          {/* Source & Destination Pickers */}
          <div className="rounded-xl border border-zinc-200/90 dark:border-zinc-800 bg-zinc-50/70 dark:bg-zinc-900/40 p-3.5 space-y-3">
            <div className="grid grid-cols-[1fr_auto_1fr] items-end gap-2">
              <div className="space-y-1">
                <label className="block font-medium text-zinc-700 dark:text-zinc-200">{tr('sourceDirLabel')}</label>
                <div className="flex gap-1.5">
                  <input
                    type="text"
                    className="fluent-input flex-1 font-mono"
                    placeholder={tr('sourcePlaceholder')}
                    value={sourcePath}
                    onChange={e => setSourcePath(e.target.value)}
                  />
                  <button type="button" onClick={() => handlePick('src')} className="fluent-btn-secondary px-2.5 shrink-0">
                    <FolderOpen className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>

              <button
                type="button"
                onClick={handleSwap}
                title={tr('swapPathsTip')}
                className="fluent-btn-secondary px-2 py-1.5 mb-0.5"
              >
                <ArrowLeftRight className="w-3.5 h-3.5" />
              </button>

              <div className="space-y-1">
                <label className="block font-medium text-zinc-700 dark:text-zinc-200">{tr('destDirLabel')}</label>
                <div className="flex gap-1.5">
                  <input
                    type="text"
                    className="fluent-input flex-1 font-mono"
                    placeholder={tr('destPlaceholder')}
                    value={destinationPath}
                    onChange={e => setDestinationPath(e.target.value)}
                  />
                  <button type="button" onClick={() => handlePick('dst')} className="fluent-btn-secondary px-2.5 shrink-0">
                    <FolderOpen className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-1 text-[11px]">
              <div className="flex items-center gap-1 flex-wrap">
                <span className="text-zinc-400 mr-1">{tr('quickPickMounted')} →</span>
                {mountedDisks.map(d => {
                  const root = getDiskRoot(d)
                  return (
                    <button
                      key={`src-${d.id}`}
                      type="button"
                      onClick={() => setSourcePath(root)}
                      className="px-1.5 py-0.5 rounded bg-white dark:bg-zinc-800 border border-zinc-200 dark:border-zinc-700 hover:border-[#0067C0] dark:hover:border-[#60CDFF] font-mono transition"
                      title={d.name}
                    >
                      {d.primaryDriveLetter ? `${d.primaryDriveLetter}:` : d.name}
                    </button>
                  )
                })}
                {otherLocalDrives.map(drv => (
                  <button
                    key={`src-drv-${drv.letter}`}
                    type="button"
                    onClick={() => setSourcePath(drv.path)}
                    className="px-1.5 py-0.5 rounded bg-zinc-100 dark:bg-zinc-800/70 hover:bg-zinc-200 dark:hover:bg-zinc-700 font-mono text-zinc-500 dark:text-zinc-400 transition"
                  >
                    {drv.letter}:
                  </button>
                ))}
              </div>
              <div className="flex items-center gap-1 flex-wrap">
                <span className="text-zinc-400 mr-1">{tr('quickPickDrives')} →</span>
                {mountedDisks.map(d => {
                  const root = getDiskRoot(d)
                  return (
                    <button
                      key={`dst-${d.id}`}
                      type="button"
                      onClick={() => setDestinationPath(root)}
                      className="px-1.5 py-0.5 rounded bg-white dark:bg-zinc-800 border border-zinc-200 dark:border-zinc-700 hover:border-emerald-500 font-mono transition"
                      title={d.name}
                    >
                      {d.primaryDriveLetter ? `${d.primaryDriveLetter}:` : d.name}
                    </button>
                  )
                })}
                {otherLocalDrives.map(drv => (
                  <button
                    key={`dst-drv-${drv.letter}`}
                    type="button"
                    onClick={() => setDestinationPath(drv.path)}
                    className="px-1.5 py-0.5 rounded bg-zinc-100 dark:bg-zinc-800/70 hover:bg-zinc-200 dark:hover:bg-zinc-700 font-mono text-zinc-500 dark:text-zinc-400 transition"
                  >
                    {drv.letter}:
                  </button>
                ))}
              </div>
            </div>

            {/* Include Source Folder toggle + Crystal-clear effective target preview */}
            {!isSrcRoot && srcClean && (
              <div className="pt-2 border-t border-zinc-200/70 dark:border-zinc-800 space-y-1.5">
                <label className="inline-flex items-center gap-2 text-[11px] text-zinc-700 dark:text-zinc-200 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={includeSourceFolder}
                    onChange={e => setIncludeSourceFolder(e.target.checked)}
                    className="accent-[#0067C0] dark:accent-[#60CDFF]"
                  />
                  <span>{tr('includeSourceFolderLabel')}</span>
                </label>
                {effectiveDestination && (
                  <div className="rounded-lg bg-white dark:bg-zinc-900/80 border border-zinc-200/80 dark:border-zinc-800 px-2.5 py-1.5 text-[11px] font-mono text-zinc-600 dark:text-zinc-300 truncate">
                    <span className="font-sans text-zinc-400">{tr('effectiveTargetLabel')}</span>
                    <span className="text-[#0067C0] dark:text-[#60CDFF] font-semibold">
                      {includeSourceFolder ? `${srcClean}  →  ${effectiveDestination}` : `${srcClean}\\*  →  ${effectiveDestination}`}
                    </span>
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Scenario Acceleration Presets */}
          <div className="space-y-1.5">
            <label className="block font-medium text-zinc-700 dark:text-zinc-200">{tr('transferPresetLabel')}</label>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
              {(
                [
                  { id: 'small-files', icon: Zap, title: tr('presetSmall'), desc: tr('presetSmallDesc'), badge: true },
                  { id: 'smb-nas', icon: Network, title: tr('presetSmb'), desc: tr('presetSmbDesc'), badge: false },
                  { id: 'large-hdd', icon: HardDrive, title: tr('presetHdd'), desc: tr('presetHddDesc'), badge: false },
                ] as const
              ).map(item => {
                const Icon = item.icon
                const active = preset === item.id
                return (
                  <label
                    key={item.id}
                    className={`flex items-start gap-2 p-2.5 rounded-xl border cursor-pointer transition ${
                      active
                        ? 'border-[#0067C0] bg-[#0067C0]/5 dark:border-[#60CDFF] dark:bg-[#60CDFF]/10'
                        : 'border-zinc-200 dark:border-zinc-700 hover:bg-zinc-50 dark:hover:bg-zinc-800/40'
                    }`}
                  >
                    <input
                      type="radio"
                      name="transferPreset"
                      checked={active}
                      onChange={() => applyPreset(item.id)}
                      className="mt-0.5 accent-[#0067C0] dark:accent-[#60CDFF]"
                    />
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5 font-semibold text-zinc-800 dark:text-zinc-100">
                        <Icon className="w-3.5 h-3.5 text-[#0067C0] dark:text-[#60CDFF] shrink-0" />
                        <span className="truncate">{item.title}</span>
                        {item.badge && (
                          <span className="px-1.5 py-0.5 rounded-full text-[9px] bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300">
                            {tr('recommendedBadge')}
                          </span>
                        )}
                      </div>
                      <p className="text-[11px] text-zinc-500 dark:text-zinc-400 mt-0.5 leading-snug">{item.desc}</p>
                    </div>
                  </label>
                )
              })}
            </div>
          </div>

          {/* 4 Operation Modes */}
          <div className="space-y-1.5">
            <label className="block font-medium text-zinc-700 dark:text-zinc-200">{tr('transferModeLabel')}</label>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
              {(
                [
                  { id: 'diff', title: tr('modeDiff'), desc: tr('modeDiffDesc'), danger: false },
                  { id: 'copy', title: tr('modeCopy'), desc: tr('modeCopyDesc'), danger: false },
                  { id: 'move', title: tr('modeMove'), desc: tr('modeMoveDesc'), danger: false },
                  { id: 'mirror', title: tr('modeMirror'), desc: tr('modeMirrorDesc'), danger: true },
                ] as const
              ).map(m => {
                const active = mode === m.id
                return (
                  <label
                    key={m.id}
                    className={`flex items-start gap-2 p-2.5 rounded-xl border cursor-pointer transition ${
                      active
                        ? m.danger
                          ? 'border-red-500 bg-red-50/70 dark:bg-red-950/35'
                          : 'border-[#0067C0] bg-[#0067C0]/5 dark:border-[#60CDFF] dark:bg-[#60CDFF]/10'
                        : 'border-zinc-200 dark:border-zinc-700 hover:bg-zinc-50 dark:hover:bg-zinc-800/40'
                    }`}
                  >
                    <input
                      type="radio"
                      name="transferMode"
                      checked={active}
                      onChange={() => setMode(m.id)}
                      className="mt-0.5 accent-[#0067C0] dark:accent-[#60CDFF]"
                    />
                    <div className="min-w-0">
                      <div className={`font-semibold ${m.danger ? 'text-red-600 dark:text-red-400' : 'text-zinc-800 dark:text-zinc-100'}`}>
                        {m.title}
                      </div>
                      <p className="text-[10px] text-zinc-500 dark:text-zinc-400 mt-0.5 leading-snug">{m.desc}</p>
                    </div>
                  </label>
                )
              })}
            </div>
            {mode === 'mirror' && (
              <div className="flex items-center gap-2 rounded-lg bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-900 px-3 py-2 text-[11px] text-red-700 dark:text-red-300">
                <AlertTriangle className="w-4 h-4 shrink-0" />
                <span>{tr('mirrorDangerHint')}</span>
              </div>
            )}
          </div>

          {/* Cardified Advanced Engine Parameters */}
          <div className="rounded-xl border border-zinc-200/90 dark:border-zinc-700/80 overflow-hidden">
            <button
              type="button"
              onClick={() => setShowAdvanced(v => !v)}
              className="w-full flex items-center justify-between px-3.5 py-2.5 bg-zinc-50/90 dark:bg-zinc-800/50 hover:bg-zinc-100/80 dark:hover:bg-zinc-800 transition"
            >
              <span className="flex items-center gap-1.5 font-medium text-zinc-700 dark:text-zinc-200">
                {showAdvanced ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
                {tr('transferAdvTitle')}
              </span>
              <span className="font-mono text-[11px] text-zinc-400">
                /MT:{threads}
                {unbufferedIo ? ' /J' : ''}
                {smbCompress ? ' /COMPRESS' : ''}
                {fatTimeTolerance ? ' /FFT' : ''}
                {skipAcl ? ' /COPY:DAT' : ''}
                {quietFileLog ? ' /NFL' : ''}
              </span>
            </button>

            {showAdvanced && (
              <div className="p-3.5 space-y-3 bg-white dark:bg-[#1E1E23] border-t border-zinc-200/70 dark:border-zinc-800">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div className="rounded-xl border border-zinc-200/80 dark:border-zinc-800 p-2.5">
                    <div className="flex items-center justify-between mb-1">
                      <label className="text-[11px] text-zinc-500">{tr('threadsLabel')}</label>
                      <span className="font-mono font-semibold text-[#0067C0] dark:text-[#60CDFF]">{threads}</span>
                    </div>
                    <input
                      type="range"
                      min={1}
                      max={128}
                      value={threads}
                      onChange={e => setThreads(Number(e.target.value))}
                      className="w-full accent-[#0067C0] dark:accent-[#60CDFF]"
                    />
                  </div>
                  <div className="rounded-xl border border-zinc-200/80 dark:border-zinc-800 p-2.5">
                    <label className="block text-[11px] text-zinc-500 mb-1">{tr('retryLabel')}</label>
                    <div className="flex items-center gap-2">
                      <input
                        type="number"
                        min={0}
                        max={20}
                        className="fluent-input w-20 font-mono"
                        value={retryCount}
                        onChange={e => setRetryCount(Number(e.target.value))}
                      />
                      <span className="text-zinc-400">/</span>
                      <input
                        type="number"
                        min={0}
                        max={30}
                        className="fluent-input w-20 font-mono"
                        value={retryWaitSec}
                        onChange={e => setRetryWaitSec(Number(e.target.value))}
                      />
                      <span className="text-zinc-400">s</span>
                    </div>
                  </div>
                </div>

                {/* Cardified toggle switches */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-[11px]">
                  {[
                    { checked: skipAcl, set: setSkipAcl, label: tr('optSkipAcl') },
                    { checked: fatTimeTolerance, set: setFatTimeTolerance, label: tr('optFft') },
                    { checked: smbCompress, set: setSmbCompress, label: tr('optSmbCompress') },
                    { checked: unbufferedIo, set: setUnbufferedIo, label: tr('optUnbuffered') },
                    { checked: restartable, set: setRestartable, label: tr('optRestartable') },
                    { checked: quietFileLog, set: setQuietFileLog, label: tr('optQuietLog') },
                  ].map((opt, idx) => (
                    <label
                      key={idx}
                      className={`flex items-start gap-2 p-2.5 rounded-xl border cursor-pointer transition ${
                        opt.checked
                          ? 'border-[#0067C0]/60 bg-[#0067C0]/5 dark:border-[#60CDFF]/60 dark:bg-[#60CDFF]/10'
                          : 'border-zinc-200 dark:border-zinc-700 hover:bg-zinc-50 dark:hover:bg-zinc-800/40'
                      }`}
                    >
                      <input
                        type="checkbox"
                        checked={opt.checked}
                        onChange={e => opt.set(e.target.checked)}
                        className="mt-0.5 accent-[#0067C0] dark:accent-[#60CDFF]"
                      />
                      <span className="leading-snug">{opt.label}</span>
                    </label>
                  ))}
                </div>

                <div>
                  <label className="block text-[11px] text-zinc-500 mb-1">{tr('excludeDirsLabel')}</label>
                  <input
                    type="text"
                    className="fluent-input w-full font-mono"
                    value={excludeText}
                    onChange={e => setExcludeText(e.target.value)}
                  />
                </div>
              </div>
            )}
          </div>

          {error && (
            <div className="rounded-lg bg-red-50 dark:bg-red-950/60 border border-red-200 dark:border-red-900 px-3 py-2 text-red-700 dark:text-red-300">
              {error}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-5 py-3 border-t border-zinc-200/80 dark:border-zinc-800 flex items-center justify-end gap-2 shrink-0 bg-zinc-50/60 dark:bg-zinc-900/30">
          <button type="button" onClick={onClose} className="fluent-btn-secondary">
            {tr('cancel')}
          </button>
          <button
            type="button"
            disabled={!sourcePath.trim() || !destinationPath.trim()}
            onClick={handleStart}
            className="fluent-btn-primary"
          >
            <Play className="w-3.5 h-3.5" /> {tr('startTransferBtn')}
          </button>
        </div>
      </div>
    </div>
  )
}
