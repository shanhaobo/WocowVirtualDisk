import React, { useEffect, useMemo, useState } from 'react'
import { ChevronDown, ChevronRight, Clock, FolderOpen, HardDrive, X } from 'lucide-react'
import { formatDuration } from '../shared/format'
import { t } from '../shared/i18n'
import type { CreateDiskOptions, CreateDiskProgress, Locale } from '../shared/types'
import { OperationProgressModal } from './OperationProgressModal'

interface Props {
  locale: Locale
  defaultDir: string
  availableDriveLetters: string[]
  onClose: () => void
  onCreate: (options: CreateDiskOptions) => Promise<void>
}

const SIZE_PRESETS = [
  { label: '100 GB', gb: 100 },
  { label: '200 GB', gb: 200 },
  { label: '500 GB', gb: 500 },
  { label: '1 TB', gb: 1024 },
  { label: '2 TB', gb: 2048 },
  { label: '5 TB', gb: 5120 },
]

export const CreateDiskModal: React.FC<Props> = ({
  locale,
  defaultDir,
  availableDriveLetters,
  onClose,
  onCreate,
}) => {
  const tr = (k: string, v?: Record<string, string | number>) => t(locale, k, v)
  const [name, setName] = useState('')
  const [directory, setDirectory] = useState(defaultDir)
  const [sizeGB, setSizeGB] = useState(500)
  const [volumeLabel, setVolumeLabel] = useState('')
  const [driveLetter, setDriveLetter] = useState(availableDriveLetters[0] || '')
  const [mountAfterCreate, setMountAfterCreate] = useState(true)
  const [mountMode, setMountMode] = useState<'drive' | 'folder'>('drive')
  const [mountPath, setMountPath] = useState('')

  const [showAdvanced, setShowAdvanced] = useState(false)
  const [format, setFormat] = useState<'vhdx' | 'vhd'>('vhdx')
  const [vhdType, setVhdType] = useState<'Dynamic' | 'Fixed'>('Dynamic')
  const [partitionStyle, setPartitionStyle] = useState<'GPT' | 'MBR'>('GPT')
  const [fileSystem, setFileSystem] = useState<'NTFS' | 'ReFS' | 'exFAT'>('NTFS')

  // Foreground progress popup state
  const [showProgressModal, setShowProgressModal] = useState(false)
  const [createStatus, setCreateStatus] = useState<'running' | 'completed' | 'error'>('running')
  const [cancelling, setCancelling] = useState(false)
  const [progress, setProgress] = useState<CreateDiskProgress | null>(null)
  const [createTargetLabel, setCreateTargetLabel] = useState('')
  const [formError, setFormError] = useState('')
  const [progressError, setProgressError] = useState('')

  useEffect(() => {
    const off = window.wvd.onCreateProgress(p => {
      setProgress(p)
    })
    return () => off()
  }, [])

  const estimatedTimeText = useMemo(() => {
    if (vhdType === 'Dynamic') return tr('estDynamic')
    const totalMB = Math.max(1, Number(sizeGB) || 1) * 1024
    const nvmeSec = Math.max(3, totalMB / 1400)
    const sataSec = Math.max(5, totalMB / 400)
    const hddSec = Math.max(8, totalMB / 140)
    return tr('estFixedRange', {
      nvme: formatDuration(nvmeSec, locale),
      sata: formatDuration(sataSec, locale),
      hdd: formatDuration(hddSec, locale),
    })
  }, [vhdType, sizeGB, locale])

  const handlePickDir = async () => {
    const picked = await window.wvd.pickDirectory(tr('saveDirectory'), directory)
    if (picked) setDirectory(picked)
  }

  const handlePickMountPath = async () => {
    const picked = await window.wvd.pickDirectory(tr('mountFolderTargetLabel'), mountPath)
    if (picked) setMountPath(picked)
  }

  const handleCancelCreate = async () => {
    setCancelling(true)
    try {
      await window.wvd.cancelCreateDisk()
    } catch {
      // ignore
    }
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!name.trim()) {
      setFormError(tr('errNameRequired'))
      return
    }
    if (!directory.trim()) {
      setFormError(tr('errDirRequired'))
      return
    }
    if (mountAfterCreate && mountMode === 'folder' && !mountPath.trim()) {
      setFormError(tr('errMountPathRequired'))
      return
    }

    const cleanFileName = name.trim().toLowerCase().endsWith(`.${format}`)
      ? name.trim()
      : `${name.trim()}.${format}`
    setCreateTargetLabel(`${directory.trim().replace(/\\+$/, '')}\\${cleanFileName}`)
    setFormError('')
    setProgressError('')
    setCancelling(false)
    setCreateStatus('running')
    setProgress({
      phase: 'allocating',
      percent: 0,
      writtenBytes: 0,
      totalBytes: Math.round((Number(sizeGB) || 100) * 1024 ** 3),
      speedBytesPerSec: 0,
      elapsedSeconds: 0,
      etaSeconds: null,
    })
    setShowProgressModal(true)

    try {
      const noDriveLetter = mountMode === 'folder'
      await onCreate({
        name: name.trim(),
        directory: directory.trim(),
        sizeGB: Number(sizeGB) || 100,
        format,
        vhdType,
        partitionStyle,
        fileSystem,
        volumeLabel: volumeLabel.trim() || name.trim().replace(/\.(vhdx|vhd)$/i, ''),
        driveLetter: noDriveLetter ? undefined : (driveLetter || undefined),
        mountPath: mountMode === 'folder' ? mountPath.trim() : undefined,
        noDriveLetter,
        mountAfterCreate,
      })
      setCreateStatus('completed')
      setProgress(prev =>
        prev
          ? { ...prev, phase: 'done', percent: 100, writtenBytes: prev.totalBytes, etaSeconds: 0 }
          : null,
      )
    } catch (err) {
      const raw = (err as Error).message || 'Create failed'
      setProgressError(raw.replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/i, ''))
      setCreateStatus('error')
    } finally {
      setCancelling(false)
    }
  }

  // Dedicated foreground progress popup (same unified style as Copy/Move!)
  if (showProgressModal) {
    return (
      <OperationProgressModal
        locale={locale}
        kind="create"
        subtitle={createTargetLabel}
        createProgress={progress}
        createStatus={createStatus}
        createError={progressError}
        cancelling={cancelling}
        onCancel={handleCancelCreate}
        onClose={() => {
          setShowProgressModal(false)
          if (createStatus === 'completed') onClose()
        }}
      />
    )
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 backdrop-blur-[2px] p-4">
      <div className="w-full max-w-2xl rounded-2xl bg-white dark:bg-[#222227] border border-zinc-200 dark:border-zinc-800 shadow-2xl overflow-hidden flex flex-col max-h-[88vh]">
        <div className="flex items-center justify-between px-5 py-3.5 border-b border-zinc-200/80 dark:border-zinc-800 shrink-0">
          <div className="flex items-center gap-2">
            <HardDrive className="w-4 h-4 text-[#0067C0] dark:text-[#60CDFF]" />
            <h2 className="text-sm font-semibold">{tr('createTitle')}</h2>
          </div>
          <button onClick={onClose} className="p-1 rounded-lg hover:bg-zinc-100 dark:hover:bg-zinc-800 text-zinc-500">
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-5 space-y-4 overflow-y-auto">
          <div className="grid grid-cols-2 gap-3">
            {/* Disk Name */}
            <div className="col-span-2">
              <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-300 mb-1">{tr('diskName')}</label>
              <input
                type="text"
                className="fluent-input w-full"
                placeholder={tr('diskNamePlaceholder')}
                value={name}
                onChange={e => setName(e.target.value)}
                autoFocus
              />
              <p className="text-[11px] text-zinc-400 mt-1">
                {tr('diskNamePreview')}
                <span className="font-mono">{(name.trim() || 'disk')}.{format}</span>
              </p>
            </div>

            {/* Save Directory */}
            <div className="col-span-2">
              <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-300 mb-1">{tr('saveDirectory')}</label>
              <div className="flex gap-2">
                <input
                  type="text"
                  className="fluent-input flex-1 font-mono"
                  value={directory}
                  onChange={e => setDirectory(e.target.value)}
                />
                <button type="button" onClick={handlePickDir} className="fluent-btn-secondary shrink-0">
                  <FolderOpen className="w-3.5 h-3.5" /> {tr('choose')}
                </button>
              </div>
            </div>

            {/* Capacity */}
            <div className="col-span-2">
              <div className="flex items-center justify-between mb-1">
                <label className="text-xs font-medium text-zinc-600 dark:text-zinc-300">{tr('capacityGB')}</label>
                {sizeGB >= 1024 && (
                  <span className="text-[11px] font-mono text-zinc-400">≈ {(sizeGB / 1024).toFixed(2)} TB</span>
                )}
              </div>
              <div className="flex items-center gap-2 flex-wrap">
                <input
                  type="number"
                  min={1}
                  max={format === 'vhd' ? 2040 : 65536}
                  step="any"
                  className="fluent-input w-24 font-mono"
                  value={sizeGB}
                  onChange={e => setSizeGB(Number(e.target.value))}
                />
                <div className="flex flex-wrap gap-1">
                  {SIZE_PRESETS.map(p => (
                    <button
                      key={p.gb}
                      type="button"
                      onClick={() => setSizeGB(p.gb)}
                      className={`px-2.5 py-1 rounded-md text-[11px] border transition ${
                        sizeGB === p.gb
                          ? 'bg-[#0067C0]/10 border-[#0067C0] text-[#0067C0] dark:bg-[#60CDFF]/15 dark:border-[#60CDFF] dark:text-[#60CDFF]'
                          : 'border-zinc-200 dark:border-zinc-700 text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800'
                      }`}
                    >
                      {p.label}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            {/* Card Group 1: Dynamic vs Fixed Allocation */}
            <div className="col-span-2">
              <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-300 mb-1.5">
                {tr('allocationMode')}
              </label>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                <label
                  className={`flex items-start gap-2.5 p-3 rounded-xl border cursor-pointer transition ${
                    vhdType === 'Dynamic'
                      ? 'border-[#0067C0] bg-[#0067C0]/5 dark:border-[#60CDFF] dark:bg-[#60CDFF]/10'
                      : 'border-zinc-200 dark:border-zinc-700 hover:bg-zinc-50 dark:hover:bg-zinc-800/50'
                  }`}
                >
                  <input
                    type="radio"
                    name="vhdType"
                    value="Dynamic"
                    checked={vhdType === 'Dynamic'}
                    onChange={() => setVhdType('Dynamic')}
                    className="mt-0.5 accent-[#0067C0] dark:accent-[#60CDFF]"
                  />
                  <div className="min-w-0 space-y-1">
                    <div className="flex items-center gap-1.5 text-xs font-semibold text-zinc-800 dark:text-zinc-100">
                      <span>{tr('typeDynamicShort')}</span>
                      <span className="px-1.5 py-0.5 rounded-full text-[10px] font-medium bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300">
                        {tr('recommendedBadge')}
                      </span>
                    </div>
                    <p className="text-[11px] leading-snug text-emerald-700 dark:text-emerald-400">{tr('dynPro')}</p>
                    <p className="text-[11px] leading-snug text-zinc-500 dark:text-zinc-400">{tr('dynCon')}</p>
                  </div>
                </label>

                <label
                  className={`flex items-start gap-2.5 p-3 rounded-xl border cursor-pointer transition ${
                    vhdType === 'Fixed'
                      ? 'border-[#0067C0] bg-[#0067C0]/5 dark:border-[#60CDFF] dark:bg-[#60CDFF]/10'
                      : 'border-zinc-200 dark:border-zinc-700 hover:bg-zinc-50 dark:hover:bg-zinc-800/50'
                  }`}
                >
                  <input
                    type="radio"
                    name="vhdType"
                    value="Fixed"
                    checked={vhdType === 'Fixed'}
                    onChange={() => setVhdType('Fixed')}
                    className="mt-0.5 accent-[#0067C0] dark:accent-[#60CDFF]"
                  />
                  <div className="min-w-0 space-y-1">
                    <div className="text-xs font-semibold text-zinc-800 dark:text-zinc-100">{tr('typeFixedShort')}</div>
                    <p className="text-[11px] leading-snug text-emerald-700 dark:text-emerald-400">{tr('fixPro')}</p>
                    <p className="text-[11px] leading-snug text-amber-600 dark:text-amber-400">{tr('fixCon')}</p>
                  </div>
                </label>
              </div>

              <div
                className={`mt-2 flex items-start gap-2 rounded-lg px-3 py-2 text-[11px] border ${
                  vhdType === 'Fixed' && sizeGB >= 200
                    ? 'bg-amber-50/80 dark:bg-amber-950/35 border-amber-200/80 dark:border-amber-900/70 text-amber-800 dark:text-amber-200'
                    : 'bg-zinc-50 dark:bg-zinc-900/50 border-zinc-200/70 dark:border-zinc-800 text-zinc-600 dark:text-zinc-300'
                }`}
              >
                <Clock className="w-3.5 h-3.5 shrink-0 mt-0.5 opacity-80" />
                <div>
                  <span className="font-semibold">{tr('estTimeTitle')}：</span>
                  <span>{estimatedTimeText}</span>
                </div>
              </div>
            </div>

            {/* Card Group 2: Unified Mount Method (Drive Letter [default] vs Folder Mount) right below Allocation */}
            <div className="col-span-2 space-y-2">
              <div className="flex items-center justify-between">
                <label className="text-xs font-medium text-zinc-600 dark:text-zinc-300">{tr('mountModeLabel')}</label>
                <label className="flex items-center gap-1.5 text-[11px] text-zinc-600 dark:text-zinc-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={mountAfterCreate}
                    onChange={e => setMountAfterCreate(e.target.checked)}
                    className="rounded border-zinc-300"
                  />
                  {tr('mountAfterCreate')}
                </label>
              </div>

              {mountAfterCreate && (
                <>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    <label
                      className={`flex items-start gap-2.5 p-3 rounded-xl border cursor-pointer transition ${
                        mountMode === 'drive'
                          ? 'border-[#0067C0] bg-[#0067C0]/5 dark:border-[#60CDFF] dark:bg-[#60CDFF]/10'
                          : 'border-zinc-200 dark:border-zinc-700 hover:bg-zinc-50 dark:hover:bg-zinc-800/50'
                      }`}
                    >
                      <input
                        type="radio"
                        name="createMountMode"
                        value="drive"
                        checked={mountMode === 'drive'}
                        onChange={() => setMountMode('drive')}
                        className="mt-0.5 accent-[#0067C0] dark:accent-[#60CDFF]"
                      />
                      <div className="min-w-0 space-y-1">
                        <div className="flex items-center gap-1.5 text-xs font-semibold text-zinc-800 dark:text-zinc-100">
                          <span>{tr('mountToDriveTitle')}</span>
                          <span className="px-1.5 py-0.5 rounded-full text-[10px] font-medium bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300">
                            {tr('recommendedBadge')}
                          </span>
                        </div>
                        <p className="text-[11px] leading-snug text-emerald-700 dark:text-emerald-400">{tr('mountToDrivePro')}</p>
                        <p className="text-[11px] leading-snug text-zinc-500 dark:text-zinc-400">{tr('mountToDriveCon')}</p>
                      </div>
                    </label>

                    <label
                      className={`flex items-start gap-2.5 p-3 rounded-xl border cursor-pointer transition ${
                        mountMode === 'folder'
                          ? 'border-[#0067C0] bg-[#0067C0]/5 dark:border-[#60CDFF] dark:bg-[#60CDFF]/10'
                          : 'border-zinc-200 dark:border-zinc-700 hover:bg-zinc-50 dark:hover:bg-zinc-800/50'
                      }`}
                    >
                      <input
                        type="radio"
                        name="createMountMode"
                        value="folder"
                        checked={mountMode === 'folder'}
                        onChange={() => setMountMode('folder')}
                        className="mt-0.5 accent-[#0067C0] dark:accent-[#60CDFF]"
                      />
                      <div className="min-w-0 space-y-1">
                        <div className="text-xs font-semibold text-zinc-800 dark:text-zinc-100">{tr('mountToFolderTitle')}</div>
                        <p className="text-[11px] leading-snug text-emerald-700 dark:text-emerald-400">{tr('mountToFolderPro')}</p>
                        <p className="text-[11px] leading-snug text-zinc-500 dark:text-zinc-400">{tr('mountToFolderCon')}</p>
                      </div>
                    </label>
                  </div>

                  {mountMode === 'drive' ? (
                    <div className="grid grid-cols-2 gap-3 pt-1">
                      <div>
                        <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-300 mb-1">{tr('preferredLetter')}</label>
                        <select
                          className="fluent-input w-full"
                          value={driveLetter}
                          onChange={e => setDriveLetter(e.target.value)}
                        >
                          <option value="">{tr('autoAssignLetter')}</option>
                          {availableDriveLetters.map(l => (
                            <option key={l} value={l}>{l}:</option>
                          ))}
                        </select>
                      </div>
                      <div>
                        <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-300 mb-1">{tr('volumeLabel')}</label>
                        <input
                          type="text"
                          className="fluent-input w-full"
                          placeholder={tr('volumeLabelPlaceholder')}
                          value={volumeLabel}
                          onChange={e => setVolumeLabel(e.target.value)}
                        />
                      </div>
                    </div>
                  ) : (
                    <div className="grid grid-cols-2 gap-3 pt-1">
                      <div className="col-span-2">
                        <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-300 mb-1">{tr('mountFolderTargetLabel')}</label>
                        <div className="flex gap-2">
                          <input
                            type="text"
                            className="fluent-input flex-1 font-mono"
                            placeholder={tr('mountFolderOptPlaceholder')}
                            value={mountPath}
                            onChange={e => setMountPath(e.target.value)}
                          />
                          <button type="button" onClick={handlePickMountPath} className="fluent-btn-secondary shrink-0">
                            <FolderOpen className="w-3.5 h-3.5" /> {tr('choose')}
                          </button>
                        </div>
                      </div>
                      <div className="col-span-2">
                        <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-300 mb-1">{tr('volumeLabel')}</label>
                        <input
                          type="text"
                          className="fluent-input w-full"
                          placeholder={tr('volumeLabelPlaceholder')}
                          value={volumeLabel}
                          onChange={e => setVolumeLabel(e.target.value)}
                        />
                      </div>
                    </div>
                  )}
                </>
              )}
            </div>
          </div>

          {/* Cardified Advanced Options (Zero cramped dropdowns!) */}
          <div className="rounded-xl border border-zinc-200/90 dark:border-zinc-700/80 overflow-hidden">
            <button
              type="button"
              onClick={() => setShowAdvanced(v => !v)}
              className="w-full flex items-center justify-between px-3.5 py-2.5 bg-zinc-50/90 dark:bg-zinc-800/50 hover:bg-zinc-100/80 dark:hover:bg-zinc-800 text-xs transition"
            >
              <span className="flex items-center gap-1.5 font-medium text-zinc-700 dark:text-zinc-200">
                {showAdvanced ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
                {tr('advancedOptions')}
              </span>
              <span className="text-[11px] font-mono text-zinc-400">
                {format.toUpperCase()} · {partitionStyle} · {fileSystem}
              </span>
            </button>

            {showAdvanced && (
              <div className="p-3.5 space-y-3.5 bg-white dark:bg-[#1E1E23] border-t border-zinc-200/70 dark:border-zinc-800">
                {/* Image Format Cards */}
                <div className="space-y-1.5">
                  <label className="block text-[11px] font-medium text-zinc-500">{tr('imageFormat')}</label>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    {(
                      [
                        { id: 'vhdx', title: 'VHDX', badge: true, desc: tr('vhdxCardDesc') },
                        { id: 'vhd', title: 'VHD', badge: false, desc: tr('vhdCardDesc') },
                      ] as const
                    ).map(item => (
                      <label
                        key={item.id}
                        className={`flex items-start gap-2 p-2.5 rounded-xl border cursor-pointer transition ${
                          format === item.id
                            ? 'border-[#0067C0] bg-[#0067C0]/5 dark:border-[#60CDFF] dark:bg-[#60CDFF]/10'
                            : 'border-zinc-200 dark:border-zinc-700 hover:bg-zinc-50 dark:hover:bg-zinc-800/40'
                        }`}
                      >
                        <input
                          type="radio"
                          name="diskFormat"
                          checked={format === item.id}
                          onChange={() => setFormat(item.id)}
                          className="mt-0.5 accent-[#0067C0] dark:accent-[#60CDFF]"
                        />
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5 text-xs font-semibold">
                            <span>{item.title}</span>
                            {item.badge && (
                              <span className="px-1.5 py-0.5 rounded-full text-[9px] font-medium bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300">
                                {tr('recommendedBadge')}
                              </span>
                            )}
                          </div>
                          <p className="text-[11px] text-zinc-500 dark:text-zinc-400 mt-0.5 leading-snug">{item.desc}</p>
                        </div>
                      </label>
                    ))}
                  </div>
                </div>

                {/* Partition Style Cards */}
                <div className="space-y-1.5">
                  <label className="block text-[11px] font-medium text-zinc-500">{tr('partitionStyle')}</label>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    {(
                      [
                        { id: 'GPT', title: 'GPT', badge: true, desc: tr('gptCardDesc') },
                        { id: 'MBR', title: 'MBR', badge: false, desc: tr('mbrCardDesc') },
                      ] as const
                    ).map(item => (
                      <label
                        key={item.id}
                        className={`flex items-start gap-2 p-2.5 rounded-xl border cursor-pointer transition ${
                          partitionStyle === item.id
                            ? 'border-[#0067C0] bg-[#0067C0]/5 dark:border-[#60CDFF] dark:bg-[#60CDFF]/10'
                            : 'border-zinc-200 dark:border-zinc-700 hover:bg-zinc-50 dark:hover:bg-zinc-800/40'
                        }`}
                      >
                        <input
                          type="radio"
                          name="partStyle"
                          checked={partitionStyle === item.id}
                          onChange={() => setPartitionStyle(item.id)}
                          className="mt-0.5 accent-[#0067C0] dark:accent-[#60CDFF]"
                        />
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5 text-xs font-semibold">
                            <span>{item.title}</span>
                            {item.badge && (
                              <span className="px-1.5 py-0.5 rounded-full text-[9px] font-medium bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300">
                                {tr('recommendedBadge')}
                              </span>
                            )}
                          </div>
                          <p className="text-[11px] text-zinc-500 dark:text-zinc-400 mt-0.5 leading-snug">{item.desc}</p>
                        </div>
                      </label>
                    ))}
                  </div>
                </div>

                {/* File System Cards */}
                <div className="space-y-1.5">
                  <label className="block text-[11px] font-medium text-zinc-500">{tr('fileSystem')}</label>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                    {(
                      [
                        { id: 'NTFS', title: 'NTFS', badge: true, desc: tr('ntfsCardDesc') },
                        { id: 'ReFS', title: 'ReFS', badge: false, desc: tr('refsCardDesc') },
                        { id: 'exFAT', title: 'exFAT', badge: false, desc: tr('exfatCardDesc') },
                      ] as const
                    ).map(item => (
                      <label
                        key={item.id}
                        className={`flex items-start gap-2 p-2.5 rounded-xl border cursor-pointer transition ${
                          fileSystem === item.id
                            ? 'border-[#0067C0] bg-[#0067C0]/5 dark:border-[#60CDFF] dark:bg-[#60CDFF]/10'
                            : 'border-zinc-200 dark:border-zinc-700 hover:bg-zinc-50 dark:hover:bg-zinc-800/40'
                        }`}
                      >
                        <input
                          type="radio"
                          name="fileSystem"
                          checked={fileSystem === item.id}
                          onChange={() => setFileSystem(item.id)}
                          className="mt-0.5 accent-[#0067C0] dark:accent-[#60CDFF]"
                        />
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5 text-xs font-semibold">
                            <span>{item.title}</span>
                            {item.badge && (
                              <span className="px-1.5 py-0.5 rounded-full text-[9px] font-medium bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300">
                                {tr('recommendedBadge')}
                              </span>
                            )}
                          </div>
                          <p className="text-[11px] text-zinc-500 dark:text-zinc-400 mt-0.5 leading-snug">{item.desc}</p>
                        </div>
                      </label>
                    ))}
                  </div>
                </div>
              </div>
            )}
          </div>

          {formError && (
            <div className="rounded-lg bg-red-50 dark:bg-red-950/60 border border-red-200 dark:border-red-900 px-3 py-2 text-xs text-red-700 dark:text-red-300">
              {formError}
            </div>
          )}

          <div className="flex items-center justify-end gap-2 pt-2 border-t border-zinc-200/70 dark:border-zinc-800">
            <button type="button" onClick={onClose} className="fluent-btn-secondary">
              {tr('cancel')}
            </button>
            <button type="submit" className="fluent-btn-primary">
              {tr('createBtn')}
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}
