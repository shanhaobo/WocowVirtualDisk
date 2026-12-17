import React, { useState } from 'react'
import {
  ChevronDown,
  ChevronRight,
  Copy,
  Expand,
  FolderPlus,
  Minimize2,
  Wrench,
  Zap,
} from 'lucide-react'
import { formatBytes } from '../shared/format'
import { t } from '../shared/i18n'
import type { DiskEntry, Locale } from '../shared/types'

interface Props {
  locale: Locale
  disk: DiskEntry
  busy: boolean
  onOptimize: (mode: 'Full' | 'Quick') => Promise<void>
  onResize: (newSizeGB: number, extendPartition: boolean) => Promise<void>
  onMountFolder: (mountPath: string, keepDriveLetter: boolean) => Promise<void>
  onConvert: (destPath: string, targetFormat: 'vhdx' | 'vhd', targetType: 'Dynamic' | 'Fixed') => Promise<void>
  onOpenTransfer: () => void
}

export const AdvancedToolsDrawer: React.FC<Props> = ({
  locale,
  disk,
  busy,
  onOptimize,
  onResize,
  onMountFolder,
  onConvert,
  onOpenTransfer,
}) => {
  const tr = (k: string, v?: Record<string, string | number>) => t(locale, k, v)
  const [open, setOpen] = useState(false)
  const [activeTool, setActiveTool] = useState<'none' | 'resize' | 'folder' | 'convert'>('none')

  const currentGB = Math.max(1, Math.round((disk.logicalSizeBytes || 0) / 1024 ** 3))
  const [newSizeGB, setNewSizeGB] = useState(currentGB + 100)
  const [extendPartition, setExtendPartition] = useState(true)
  const [mountFolder, setMountFolder] = useState(disk.preferredMountPath || '')
  const [keepDriveLetter, setKeepDriveLetter] = useState(false)
  const [convertFormat, setConvertFormat] = useState<'vhdx' | 'vhd'>('vhdx')
  const [convertType, setConvertType] = useState<'Dynamic' | 'Fixed'>('Dynamic')
  const [convertDest, setConvertDest] = useState('')

  const isIso = disk.format === 'iso'

  const handlePickMountFolder = async () => {
    const picked = await window.wvd.pickDirectory(tr('toolFolderMount'))
    if (picked) setMountFolder(picked)
  }

  const handlePickConvertDest = async () => {
    const base = disk.name.replace(/\.(vhdx|vhd)$/i, '')
    const picked = await window.wvd.pickSaveDiskPath(`${base}_clone.${convertFormat}`, convertFormat)
    if (picked) setConvertDest(picked)
  }

  return (
    <div className="fluent-card overflow-hidden">
      <button
        type="button"
        onClick={() => setOpen(v => !v)}
        className="w-full flex items-center justify-between px-4 py-2.5 hover:bg-zinc-50 dark:hover:bg-zinc-800/50 transition text-left"
      >
        <div className="flex items-center gap-2 min-w-0">
          {open ? (
            <ChevronDown className="w-4 h-4 text-zinc-500 shrink-0" />
          ) : (
            <ChevronRight className="w-4 h-4 text-zinc-500 shrink-0" />
          )}
          <Wrench className="w-3.5 h-3.5 text-[#0067C0] dark:text-[#60CDFF] shrink-0" />
          <span className="text-xs font-semibold text-zinc-800 dark:text-zinc-200 shrink-0">{tr('advTitle')}</span>
          <span className="text-[11px] text-zinc-400 truncate">
            {isIso ? tr('advIsoHint') : tr('advToolsSummary')}
          </span>
        </div>
        <span className="text-[11px] text-[#0067C0] dark:text-[#60CDFF] shrink-0 ml-2">
          {open ? tr('collapse') : tr('expandTools')}
        </span>
      </button>

      {open && (
        <div className="px-4 pb-4 pt-2 border-t border-zinc-200/70 dark:border-zinc-800 space-y-3">
          {isIso ? (
            <div className="text-xs text-zinc-500 py-1">{tr('advIsoBody')}</div>
          ) : (
            <>
              <div className="grid grid-cols-2 lg:grid-cols-4 gap-2">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => onOptimize('Full')}
                  className="flex flex-col items-start gap-1 p-2.5 rounded-xl border border-zinc-200/90 dark:border-zinc-700/80 hover:border-[#0067C0] dark:hover:border-[#60CDFF] bg-zinc-50/50 dark:bg-zinc-900/40 text-left transition disabled:opacity-50"
                >
                  <div className="flex items-center gap-1.5 text-xs font-medium">
                    <Minimize2 className="w-3.5 h-3.5 text-[#0067C0] dark:text-[#60CDFF]" />
                    {tr('toolCompact')}
                  </div>
                  <span className="text-[11px] text-zinc-500">{tr('toolCompactDesc')}</span>
                </button>

                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    setNewSizeGB(currentGB + 100)
                    setActiveTool(tVal => (tVal === 'resize' ? 'none' : 'resize'))
                  }}
                  className={`flex flex-col items-start gap-1 p-2.5 rounded-xl border text-left transition ${
                    activeTool === 'resize'
                      ? 'border-[#0067C0] dark:border-[#60CDFF] bg-[#0067C0]/5 dark:bg-[#60CDFF]/10'
                      : 'border-zinc-200/90 dark:border-zinc-700/80 hover:border-[#0067C0] dark:hover:border-[#60CDFF] bg-zinc-50/50 dark:bg-zinc-900/40'
                  }`}
                >
                  <div className="flex items-center gap-1.5 text-xs font-medium">
                    <Expand className="w-3.5 h-3.5 text-[#0067C0] dark:text-[#60CDFF]" />
                    {tr('toolResize')}
                  </div>
                  <span className="text-[11px] text-zinc-500">{tr('toolResizeDesc')}</span>
                </button>

                <button
                  type="button"
                  disabled={busy}
                  onClick={onOpenTransfer}
                  className="flex flex-col items-start gap-1 p-2.5 rounded-xl border border-zinc-200/90 dark:border-zinc-700/80 hover:border-emerald-500 bg-zinc-50/50 dark:bg-zinc-900/40 text-left transition disabled:opacity-50"
                >
                  <div className="flex items-center gap-1.5 text-xs font-medium">
                    <Zap className="w-3.5 h-3.5 text-emerald-500" />
                    {tr('transferBtn')}
                  </div>
                  <span className="text-[11px] text-zinc-500">{tr('transferCardDesc')}</span>
                </button>

                <button
                  type="button"
                  disabled={busy}
                  onClick={() => setActiveTool(tVal => (tVal === 'convert' ? 'none' : 'convert'))}
                  className={`flex flex-col items-start gap-1 p-2.5 rounded-xl border text-left transition ${
                    activeTool === 'convert'
                      ? 'border-[#0067C0] dark:border-[#60CDFF] bg-[#0067C0]/5 dark:bg-[#60CDFF]/10'
                      : 'border-zinc-200/90 dark:border-zinc-700/80 hover:border-[#0067C0] dark:hover:border-[#60CDFF] bg-zinc-50/50 dark:bg-zinc-900/40'
                  }`}
                >
                  <div className="flex items-center gap-1.5 text-xs font-medium">
                    <Copy className="w-3.5 h-3.5 text-[#0067C0] dark:text-[#60CDFF]" />
                    {tr('toolConvert')}
                  </div>
                  <span className="text-[11px] text-zinc-500">{tr('toolConvertDesc')}</span>
                </button>
              </div>

              {activeTool === 'resize' && (
                <div className="rounded-xl bg-zinc-50 dark:bg-zinc-900/60 border border-zinc-200/80 dark:border-zinc-800 p-3 flex flex-wrap items-center gap-3 text-xs">
                  <span className="text-zinc-500">{tr('currentLogical', { size: formatBytes(disk.logicalSizeBytes) })}</span>
                  <div className="flex items-center gap-1.5">
                    <span>{tr('targetSizeGB')}</span>
                    <input
                      type="number"
                      min={currentGB + 1}
                      className="fluent-input w-28 font-mono"
                      value={newSizeGB}
                      onChange={e => setNewSizeGB(Number(e.target.value))}
                    />
                  </div>
                  <label className="flex items-center gap-1.5 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={extendPartition}
                      onChange={e => setExtendPartition(e.target.checked)}
                    />
                    {tr('autoExtendPart')}
                  </label>
                  <button
                    disabled={busy || newSizeGB <= currentGB}
                    onClick={() => onResize(newSizeGB, extendPartition).then(() => setActiveTool('none'))}
                    className="fluent-btn-primary ml-auto"
                  >
                    {tr('runResize')}
                  </button>
                </div>
              )}

              {activeTool === 'folder' && (
                <div className="rounded-xl bg-zinc-50 dark:bg-zinc-900/60 border border-zinc-200/80 dark:border-zinc-800 p-3 space-y-2 text-xs">
                  <div className="text-[11px] text-zinc-500">{tr('folderMountExplain')}</div>
                  <div className="flex items-center gap-2">
                    <input
                      type="text"
                      className="fluent-input flex-1 font-mono"
                      placeholder={tr('folderMountPlaceholder')}
                      value={mountFolder}
                      onChange={e => setMountFolder(e.target.value)}
                    />
                    <button type="button" onClick={handlePickMountFolder} className="fluent-btn-secondary">
                      {tr('chooseFolder')}
                    </button>
                    <button
                      type="button"
                      disabled={busy || !mountFolder.trim()}
                      onClick={() => onMountFolder(mountFolder.trim(), keepDriveLetter).then(() => setActiveTool('none'))}
                      className="fluent-btn-primary"
                    >
                      {tr('mountToFolderBtn')}
                    </button>
                  </div>
                  <label className="inline-flex items-center gap-1.5 text-[11px] text-zinc-500 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={keepDriveLetter}
                      onChange={e => setKeepDriveLetter(e.target.checked)}
                    />
                    {tr('keepDriveLetterLabel')}
                  </label>
                </div>
              )}

              {activeTool === 'convert' && (
                <div className="rounded-xl bg-zinc-50 dark:bg-zinc-900/60 border border-zinc-200/80 dark:border-zinc-800 p-3 space-y-2.5 text-xs">
                  {disk.attached && (
                    <div className="text-amber-600 dark:text-amber-400">{tr('convertUnmountHint')}</div>
                  )}
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div className="space-y-1">
                      <label className="block text-[11px] text-zinc-500">{tr('targetFormat')}</label>
                      <div className="grid grid-cols-2 gap-1.5">
                        {(['vhdx', 'vhd'] as const).map(fmt => (
                          <label
                            key={fmt}
                            className={`flex items-center gap-2 px-2.5 py-2 rounded-xl border cursor-pointer transition ${
                              convertFormat === fmt
                                ? 'border-[#0067C0] bg-[#0067C0]/5 dark:border-[#60CDFF] dark:bg-[#60CDFF]/10'
                                : 'border-zinc-200 dark:border-zinc-700 hover:bg-zinc-100/50 dark:hover:bg-zinc-800/40'
                            }`}
                          >
                            <input
                              type="radio"
                              name="convertFormat"
                              checked={convertFormat === fmt}
                              onChange={() => setConvertFormat(fmt)}
                              className="accent-[#0067C0] dark:accent-[#60CDFF]"
                            />
                            <span className="font-semibold uppercase">{fmt}</span>
                          </label>
                        ))}
                      </div>
                    </div>
                    <div className="space-y-1">
                      <label className="block text-[11px] text-zinc-500">{tr('targetType')}</label>
                      <div className="grid grid-cols-2 gap-1.5">
                        {(
                          [
                            { id: 'Dynamic', label: tr('typeDynamicShort') },
                            { id: 'Fixed', label: tr('typeFixedShort') },
                          ] as const
                        ).map(tp => (
                          <label
                            key={tp.id}
                            className={`flex items-center gap-2 px-2.5 py-2 rounded-xl border cursor-pointer transition ${
                              convertType === tp.id
                                ? 'border-[#0067C0] bg-[#0067C0]/5 dark:border-[#60CDFF] dark:bg-[#60CDFF]/10'
                                : 'border-zinc-200 dark:border-zinc-700 hover:bg-zinc-100/50 dark:hover:bg-zinc-800/40'
                            }`}
                          >
                            <input
                              type="radio"
                              name="convertType"
                              checked={convertType === tp.id}
                              onChange={() => setConvertType(tp.id)}
                              className="accent-[#0067C0] dark:accent-[#60CDFF]"
                            />
                            <span className="font-semibold">{tp.label}</span>
                          </label>
                        ))}
                      </div>
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <input
                      type="text"
                      className="fluent-input flex-1 font-mono"
                      placeholder={tr('convertDestPlaceholder')}
                      value={convertDest}
                      onChange={e => setConvertDest(e.target.value)}
                    />
                    <button type="button" onClick={handlePickConvertDest} className="fluent-btn-secondary">
                      {tr('browseSavePath')}
                    </button>
                    <button
                      type="button"
                      disabled={busy || disk.attached || !convertDest.trim()}
                      onClick={() =>
                        onConvert(convertDest.trim(), convertFormat, convertType).then(() => setActiveTool('none'))
                      }
                      className="fluent-btn-primary"
                    >
                      {tr('startConvert')}
                    </button>
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  )
}
