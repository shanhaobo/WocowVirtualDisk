import React, { useState } from 'react'
import {
  AlertTriangle,
  CheckCircle2,
  ExternalLink,
  HardDrive,
  Loader2,
  Square,
  Terminal,
  XCircle,
  Zap,
} from 'lucide-react'
import { formatBytes, formatDuration } from '../shared/format'
import { t } from '../shared/i18n'
import type { CreateDiskProgress, Locale, TransferProgress } from '../shared/types'

export interface OperationProgressModalProps {
  locale: Locale
  kind: 'create' | 'transfer'
  title?: string
  subtitle?: string
  // Create mode props
  createProgress?: CreateDiskProgress | null
  createStatus?: 'running' | 'completed' | 'error'
  createError?: string
  cancelling?: boolean
  // Transfer mode props
  transferProgress?: TransferProgress | null
  transferDestPath?: string
  quietFileLog?: boolean
  // Actions
  onCancel?: () => void
  onClose: () => void
  onOpenDestination?: () => void
}

export const OperationProgressModal: React.FC<OperationProgressModalProps> = ({
  locale,
  kind,
  title,
  subtitle,
  createProgress,
  createStatus = 'running',
  createError,
  cancelling,
  transferProgress,
  quietFileLog,
  onCancel,
  onClose,
  onOpenDestination,
}) => {
  const tr = (k: string, v?: Record<string, string | number>) => t(locale, k, v)
  const [showCmd, setShowCmd] = useState(false)
  const [showErrors, setShowErrors] = useState(false)

  const isCreate = kind === 'create'
  const isRunning = isCreate ? createStatus === 'running' : transferProgress?.status === 'running'
  const isSuccess = isCreate
    ? createStatus === 'completed'
    : transferProgress?.status === 'completed'
  const isWarning = !isCreate && transferProgress?.status === 'completed-with-errors'
  const isFailed = isCreate
    ? createStatus === 'error'
    : transferProgress?.status === 'error' || transferProgress?.status === 'cancelled'

  const percent = isCreate
    ? createStatus === 'completed'
      ? 100
      : Math.min(100, Math.max(0, createProgress?.percent ?? 0))
    : transferProgress?.percent ?? null

  const createPhaseText = () => {
    const p = createProgress?.phase
    if (createStatus === 'completed' || p === 'done') return tr('phaseDone')
    if (p === 'initializing') return tr('phaseInitializing')
    if (p === 'formatting') return tr('phaseFormatting')
    if (p === 'mounting') return tr('phaseMounting')
    return tr('phaseAllocating')
  }

  const headerTitle = () => {
    if (title) return title
    if (isCreate) {
      if (isSuccess) return tr('progressModalCreatingDone')
      if (isFailed) return tr('progressModalCreatingFail')
      return tr('progressModalCreateTitle')
    }
    if (transferProgress?.status === 'completed') return tr('transferDone')
    if (transferProgress?.status === 'completed-with-errors') return tr('transferDoneWarn')
    if (transferProgress?.status === 'cancelled') return tr('transferCancelled')
    if (transferProgress?.status === 'error') return tr('transferFailed')
    return tr('progressModalTransferTitle')
  }

  const elapsedSec = isCreate
    ? createProgress?.elapsedSeconds ?? 0
    : transferProgress?.elapsedSeconds ?? 0

  const etaSec = isCreate
    ? createProgress?.etaSeconds ?? null
    : transferProgress?.etaSeconds ?? null

  return (
    <div className="fixed inset-0 z-[70] flex items-center justify-center bg-black/55 backdrop-blur-[3px] p-4">
      <div className="w-full max-w-xl rounded-2xl bg-white dark:bg-[#202026] border border-zinc-200 dark:border-zinc-700/80 shadow-2xl overflow-hidden">
        {/* Top Accent Strip */}
        <div
          className={`h-1.5 w-full ${
            isSuccess
              ? 'bg-emerald-500'
              : isWarning
                ? 'bg-amber-500'
                : isFailed
                  ? 'bg-red-500'
                  : isCreate
                    ? 'bg-gradient-to-r from-[#0067C0] via-[#0099FF] to-[#60CDFF]'
                    : 'bg-gradient-to-r from-emerald-500 via-teal-500 to-sky-500'
          }`}
        />

        {/* Header */}
        <div className="px-6 pt-5 pb-3 flex items-start justify-between gap-4">
          <div className="flex items-start gap-3 min-w-0">
            <div
              className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 ${
                isSuccess
                  ? 'bg-emerald-100 text-emerald-600 dark:bg-emerald-950/70 dark:text-emerald-400'
                  : isWarning
                    ? 'bg-amber-100 text-amber-600 dark:bg-amber-950/70 dark:text-amber-400'
                    : isFailed
                      ? 'bg-red-100 text-red-600 dark:bg-red-950/70 dark:text-red-400'
                      : isCreate
                        ? 'bg-[#0067C0]/10 text-[#0067C0] dark:bg-[#60CDFF]/15 dark:text-[#60CDFF]'
                        : 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400'
              }`}
            >
              {isRunning ? (
                <Loader2 className="w-5 h-5 animate-spin" />
              ) : isSuccess ? (
                <CheckCircle2 className="w-5 h-5" />
              ) : isWarning ? (
                <AlertTriangle className="w-5 h-5" />
              ) : isFailed ? (
                <XCircle className="w-5 h-5" />
              ) : isCreate ? (
                <HardDrive className="w-5 h-5" />
              ) : (
                <Zap className="w-5 h-5" />
              )}
            </div>

            <div className="min-w-0">
              <h2 className="text-base font-bold text-zinc-900 dark:text-zinc-100">{headerTitle()}</h2>
              {subtitle && (
                <p className="text-xs font-mono text-zinc-500 dark:text-zinc-400 truncate mt-0.5" title={subtitle}>
                  {subtitle}
                </p>
              )}
              {isRunning && (
                <p className="text-[11px] text-zinc-400 mt-0.5">{tr('progressModalKeepOpenHint')}</p>
              )}
            </div>
          </div>

          <div className="text-right shrink-0">
            <div className="text-2xl font-bold font-mono tracking-tight text-[#0067C0] dark:text-[#60CDFF]">
              {percent !== null ? `${percent.toFixed(1)}%` : isRunning ? '...' : '—'}
            </div>
          </div>
        </div>

        {/* Main Progress Bar */}
        <div className="px-6 py-3 space-y-4">
          <div className="space-y-1.5">
            <div className="h-3.5 rounded-full bg-zinc-200/90 dark:bg-zinc-800 overflow-hidden shadow-inner">
              <div
                className={`h-full rounded-full transition-all duration-300 ${
                  isSuccess
                    ? 'bg-emerald-500'
                    : isWarning
                      ? 'bg-amber-500'
                      : isFailed
                        ? 'bg-red-500'
                        : percent === null
                          ? 'bg-[#0067C0] dark:bg-[#60CDFF] animate-pulse w-1/2'
                          : isCreate
                            ? 'bg-gradient-to-r from-[#0067C0] to-[#0099FF] dark:from-[#38BDF8] dark:to-[#60CDFF]'
                            : 'bg-gradient-to-r from-emerald-500 to-teal-400'
                }`}
                style={percent !== null ? { width: `${Math.max(isRunning ? 2 : 0, percent)}%` } : undefined}
              />
            </div>

            <div className="flex items-center justify-between text-[11px] text-zinc-500 dark:text-zinc-400">
              <span>
                {isCreate
                  ? createPhaseText()
                  : transferProgress?.scanningTotal && isRunning
                    ? tr('scanningTotalHint')
                    : ''}
              </span>
              <span className="font-mono">
                {tr('progressElapsed', { time: formatDuration(elapsedSec, locale) })}
                {isRunning && (
                  <>
                    {' · '}
                    <span className="font-semibold text-[#0067C0] dark:text-[#60CDFF]">
                      {etaSec !== null
                        ? tr('progressEta', { time: formatDuration(etaSec, locale) })
                        : tr('progressEtaCalc')}
                    </span>
                  </>
                )}
              </span>
            </div>
          </div>

          {/* 4 Unified KPI Cards */}
          {isCreate ? (
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 text-xs">
              <div className="rounded-xl bg-zinc-50 dark:bg-zinc-900/60 border border-zinc-200/80 dark:border-zinc-800 p-3">
                <div className="text-[10px] text-zinc-400">{tr('progressModalWritten')}</div>
                <div className="font-mono font-semibold mt-1 text-zinc-800 dark:text-zinc-100">
                  {formatBytes(createProgress?.writtenBytes ?? 0)}
                </div>
                <div className="text-[10px] font-mono text-zinc-400">
                  / {formatBytes(createProgress?.totalBytes ?? 0)}
                </div>
              </div>
              <div className="rounded-xl bg-zinc-50 dark:bg-zinc-900/60 border border-zinc-200/80 dark:border-zinc-800 p-3">
                <div className="text-[10px] text-zinc-400">{tr('progressModalSpeed')}</div>
                <div className="font-mono font-semibold mt-1 text-emerald-600 dark:text-emerald-400">
                  {createProgress?.speedBytesPerSec
                    ? `${formatBytes(createProgress.speedBytesPerSec)}/s`
                    : '—'}
                </div>
              </div>
              <div className="rounded-xl bg-zinc-50 dark:bg-zinc-900/60 border border-zinc-200/80 dark:border-zinc-800 p-3">
                <div className="text-[10px] text-zinc-400">{tr('progressModalStage')}</div>
                <div className="font-semibold mt-1 truncate text-zinc-800 dark:text-zinc-100" title={createPhaseText()}>
                  {createProgress?.phase === 'allocating'
                    ? '1 / 4'
                    : createProgress?.phase === 'initializing'
                      ? '2 / 4'
                      : createProgress?.phase === 'formatting'
                        ? '3 / 4'
                        : '4 / 4'}
                </div>
              </div>
              <div className="rounded-xl bg-zinc-50 dark:bg-zinc-900/60 border border-zinc-200/80 dark:border-zinc-800 p-3">
                <div className="text-[10px] text-zinc-400">{tr('progressModalEta')}</div>
                <div className="font-mono font-semibold mt-1 text-[#0067C0] dark:text-[#60CDFF]">
                  {isSuccess ? '0s' : etaSec !== null ? formatDuration(etaSec, locale) : '—'}
                </div>
              </div>
            </div>
          ) : (
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 text-xs">
              <div className="rounded-xl bg-zinc-50 dark:bg-zinc-900/60 border border-zinc-200/80 dark:border-zinc-800 p-3">
                <div className="text-[10px] text-zinc-400">{tr('statFiles')}</div>
                <div className="font-mono font-semibold mt-1 text-zinc-800 dark:text-zinc-100">
                  {(transferProgress?.copiedFiles ?? 0).toLocaleString()}
                </div>
                {transferProgress && transferProgress.totalFiles > 0 && (
                  <div className="text-[10px] font-mono text-zinc-400">
                    / {transferProgress.totalFiles.toLocaleString()}
                  </div>
                )}
              </div>
              <div className="rounded-xl bg-zinc-50 dark:bg-zinc-900/60 border border-zinc-200/80 dark:border-zinc-800 p-3">
                <div className="text-[10px] text-zinc-400">{tr('statBytes')}</div>
                <div className="font-mono font-semibold mt-1 text-zinc-800 dark:text-zinc-100">
                  {formatBytes(transferProgress?.copiedBytes ?? 0)}
                </div>
                {transferProgress && transferProgress.totalBytes > 0 && (
                  <div className="text-[10px] font-mono text-zinc-400">
                    / {formatBytes(transferProgress.totalBytes)}
                  </div>
                )}
              </div>
              <div className="rounded-xl bg-zinc-50 dark:bg-zinc-900/60 border border-zinc-200/80 dark:border-zinc-800 p-3">
                <div className="text-[10px] text-zinc-400">{tr('statSpeed')}</div>
                <div className="font-mono font-semibold mt-1 text-emerald-600 dark:text-emerald-400">
                  {formatBytes(transferProgress?.speedBytesPerSec ?? 0)}/s
                </div>
              </div>
              <div className="rounded-xl bg-zinc-50 dark:bg-zinc-900/60 border border-zinc-200/80 dark:border-zinc-800 p-3">
                <div className="text-[10px] text-zinc-400">{tr('statIops')}</div>
                <div className="font-mono font-semibold mt-1 text-[#0067C0] dark:text-[#60CDFF]">
                  {(transferProgress?.filesPerSec ?? 0).toLocaleString()} {tr('filesPerSecUnit')}
                </div>
              </div>
            </div>
          )}

          {/* Current File / Error Detail */}
          {!isCreate && (
            <div className="space-y-2">
              {quietFileLog && isRunning ? (
                <div className="rounded-lg bg-zinc-50 dark:bg-zinc-900/50 border border-zinc-200/70 dark:border-zinc-800 px-3 py-2 text-[11px] text-zinc-500">
                  {tr('quietModeNotice')}
                </div>
              ) : transferProgress?.currentFile ? (
                <div
                  className="rounded-lg bg-zinc-50 dark:bg-zinc-900/50 border border-zinc-200/70 dark:border-zinc-800 px-3 py-2 text-[11px] font-mono text-zinc-600 dark:text-zinc-300 truncate"
                  title={transferProgress.currentFile}
                >
                  {transferProgress.currentFile}
                </div>
              ) : null}

              <div className="flex items-center justify-between gap-2 text-[11px]">
                <div className="flex items-center gap-3">
                  {transferProgress?.commandPreview && (
                    <button
                      type="button"
                      onClick={() => setShowCmd(v => !v)}
                      className="inline-flex items-center gap-1 text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200"
                    >
                      <Terminal className="w-3 h-3" /> {tr('viewCommand')}
                    </button>
                  )}
                  {transferProgress && transferProgress.errors.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setShowErrors(v => !v)}
                      className="text-red-500 hover:underline font-medium"
                    >
                      {tr('errorLogTitle', { n: transferProgress.errors.length })}
                    </button>
                  )}
                </div>
                {transferProgress && transferProgress.failedFiles > 0 && (
                  <span className="font-mono text-red-500 font-semibold">
                    {tr('failedCountLabel', { n: transferProgress.failedFiles })}
                  </span>
                )}
              </div>

              {showCmd && transferProgress?.commandPreview && (
                <pre className="p-2.5 rounded-lg bg-zinc-900 text-zinc-200 font-mono text-[10px] overflow-x-auto select-text">
                  {transferProgress.commandPreview}
                </pre>
              )}

              {showErrors && transferProgress && transferProgress.errors.length > 0 && (
                <pre className="p-2.5 max-h-36 overflow-y-auto rounded-lg bg-red-950/90 text-red-200 font-mono text-[10px] whitespace-pre-wrap select-text">
                  {transferProgress.errors.join('\n')}
                </pre>
              )}
            </div>
          )}

          {isCreate && createError && (
            <div className="rounded-xl bg-red-50 dark:bg-red-950/60 border border-red-200 dark:border-red-900 px-3.5 py-2.5 text-xs text-red-700 dark:text-red-300">
              {createError}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-6 py-3.5 border-t border-zinc-200/80 dark:border-zinc-800 bg-zinc-50/70 dark:bg-zinc-900/40 flex items-center justify-end gap-2">
          {isRunning ? (
            <button
              type="button"
              disabled={cancelling || (isCreate && createProgress?.phase !== 'allocating')}
              onClick={onCancel}
              className="fluent-btn-danger"
            >
              <Square className="w-3.5 h-3.5" />
              {cancelling
                ? tr('cancellingCreateBtn')
                : isCreate
                  ? tr('cancelCreateBtn')
                  : tr('stopTransferBtn')}
            </button>
          ) : (
            <>
              {!isCreate && onOpenDestination && (isSuccess || isWarning) && (
                <button type="button" onClick={onOpenDestination} className="fluent-btn-secondary">
                  <ExternalLink className="w-3.5 h-3.5" /> {tr('progressModalOpenDest')}
                </button>
              )}
              <button type="button" onClick={onClose} className="fluent-btn-primary">
                {isSuccess ? tr('progressModalDoneBtn') : tr('progressModalCloseBtn')}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
