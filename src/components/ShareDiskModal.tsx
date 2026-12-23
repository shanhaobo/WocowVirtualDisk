import React, { useEffect, useMemo, useState } from 'react'
import {
  Check,
  Copy,
  Disc,
  ExternalLink,
  Eye,
  EyeOff,
  FolderOpen,
  HardDrive,
  KeyRound,
  Lock,
  Play,
  Power,
  RefreshCw,
  Share2,
  ShieldCheck,
  Trash2,
  Wifi,
  X,
} from 'lucide-react'
import { t } from '../shared/i18n'
import {
  normalizeDiskId,
  shareLabel,
  type ShareProtocols,
  type ActiveShareInfo,
  type DiskEntry,
  type Locale,
  type SavedPathShare,
} from '../shared/types'

interface Props {
  initialDisk?: DiskEntry | null
  allDisks: DiskEntry[]
  activeShares: ActiveShareInfo[]
  savedShares: SavedPathShare[]
  locale: Locale
  onClose: () => void
  onToast: (msg: string, isError?: boolean) => void
}

function generateRandomPassword(length = 8): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789'
  let out = ''
  for (let i = 0; i < length; i++) {
    out += chars[Math.floor(Math.random() * chars.length)]
  }
  return out
}

function suggestNextPort(activeShares: ActiveShareInfo[], preferred?: number): number {
  const used = new Set(activeShares.filter(s => s.webdav !== false).map(s => s.port))
  if (preferred && preferred > 0 && !used.has(preferred)) return preferred
  let candidate = 18080
  while (used.has(candidate) && candidate < 65500) {
    candidate++
  }
  return candidate
}

function resolveDiskRoot(disk: DiskEntry): string {
  if (disk.primaryDriveLetter) return `${disk.primaryDriveLetter}:\\`
  return disk.mountPaths[0] || ''
}

export const ShareDiskModal: React.FC<Props> = ({
  initialDisk,
  allDisks,
  activeShares,
  savedShares,
  locale,
  onClose,
  onToast,
}) => {
  const tr = (k: string, v?: Record<string, string | number>) => t(locale, k, v)

  const mountedDisks = useMemo(
    () =>
      allDisks.filter(
        d => d.attached && !d.silentPreviewActive && (d.primaryDriveLetter || d.mountPaths.length > 0),
      ),
    [allDisks],
  )

  const scopedDisk = initialDisk ?? null
  const isSingleDisk = Boolean(scopedDisk)

  const [localDrives, setLocalDrives] = useState<Array<{ letter: string; path: string }>>([])
  const [selectedDiskId, setSelectedDiskId] = useState<string | null>(scopedDisk?.id ?? null)
  const [rootPath, setRootPath] = useState<string>(scopedDisk ? resolveDiskRoot(scopedDisk) : '')
  const [displayName, setDisplayName] = useState<string>(scopedDisk?.activeShare?.name ?? scopedDisk?.name ?? '')

  const effectiveRootPath = scopedDisk ? resolveDiskRoot(scopedDisk) : rootPath

  const linkedDisk = useMemo(() => {
    if (scopedDisk) {
      return mountedDisks.find(d => d.id === scopedDisk.id) ?? null
    }
    if (selectedDiskId) {
      return mountedDisks.find(d => d.id === selectedDiskId) ?? null
    }
    if (!rootPath.trim()) return null
    const norm = normalizeDiskId(rootPath)
    return (
      mountedDisks.find(d => {
        const r = resolveDiskRoot(d)
        return r && normalizeDiskId(r) === norm
      }) ?? null
    )
  }, [scopedDisk, selectedDiskId, rootPath, mountedDisks])

  const forcedReadOnly = Boolean(
    (scopedDisk && (scopedDisk.readOnly || scopedDisk.format === 'iso')) ||
      (linkedDisk && (linkedDisk.readOnly || linkedDisk.format === 'iso')),
  )

  const currentShareId = useMemo(() => {
    if (scopedDisk) return scopedDisk.id
    if (linkedDisk) return linkedDisk.id
    if (!rootPath.trim()) return ''
    return normalizeDiskId(rootPath)
  }, [scopedDisk, linkedDisk, rootPath])

  const activeForTarget = useMemo(
    () =>
      activeShares.find(
        s =>
          s.id === currentShareId ||
          (scopedDisk && s.diskId === scopedDisk.id) ||
          (linkedDisk && s.diskId === linkedDisk.id) ||
          (effectiveRootPath.trim() && normalizeDiskId(s.rootPath) === normalizeDiskId(effectiveRootPath)),
      ) ?? null,
    [activeShares, currentShareId, scopedDisk, linkedDisk, effectiveRootPath],
  )

  const savedForTarget = useMemo(
    () => savedShares.find(s => s.id === currentShareId) ?? null,
    [savedShares, currentShareId],
  )

  const [port, setPort] = useState<string>(() => {
    const p = initialDisk?.activeShare?.port ?? initialDisk?.shareConfig?.port
    return String(initialDisk?.activeShare?.port ?? suggestNextPort(activeShares, p))
  })
  const initialProtocols = initialDisk?.activeShare ?? initialDisk?.shareConfig
  const [webdav, setWebdav] = useState(initialProtocols?.webdav !== false)
  const [smb, setSmb] = useState(Boolean(initialProtocols?.smbName))
  const [smbName, setSmbName] = useState(initialProtocols?.smbName ?? '')
  const suggestedSmbName = (effectiveRootPath.trim().replace(/[\\/]+$/, '').split(/[\\/]/).pop() || 'Wocow')
    .replace(/:$/, '').replace(/[\\/:*?"<>|,;+=\[\]\x00-\x1f]/g, '_').slice(0, 80).replace(/[.$ ]+$/, '') || 'Wocow'
  const loadProtocols = (config?: ShareProtocols) => {
    setWebdav(config?.webdav !== false)
    setSmb(Boolean(config?.smbName))
    setSmbName(config?.smbName ?? '')
  }
  const [readOnly, setReadOnly] = useState<boolean>(
    forcedReadOnly ? true : (initialDisk?.activeShare?.readOnly ?? initialDisk?.shareConfig?.readOnly ?? true),
  )
  const [username, setUsername] = useState<string>(
    initialDisk?.activeShare?.username ?? initialDisk?.shareConfig?.username ?? 'wocow',
  )
  const [password, setPassword] = useState<string>(initialDisk?.shareConfig?.password ?? '')
  const [showPwd, setShowPwd] = useState(false)
  const [autoStart, setAutoStart] = useState<boolean>(initialDisk?.shareConfig?.autoShareOnMount ?? false)
  const [busy, setBusy] = useState(false)
  const [copiedUrl, setCopiedUrl] = useState<string | null>(null)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)

  useEffect(() => {
    if (isSingleDisk) return
    void window.wvd.listLocalDrives().then(setLocalDrives)
  }, [isSingleDisk])

  useEffect(() => {
    if (forcedReadOnly) setReadOnly(true)
  }, [forcedReadOnly])

  const selectVirtualDisk = (disk: DiskEntry) => {
    setSelectedDiskId(disk.id)
    setRootPath(resolveDiskRoot(disk))
    setDisplayName(disk.activeShare?.name ?? disk.name)
    const active = disk.activeShare
    const saved = disk.shareConfig
    loadProtocols(active ?? saved)
    setPort(String(active?.port ?? suggestNextPort(activeShares, saved?.port)))
    setReadOnly(disk.readOnly || disk.format === 'iso' ? true : (active?.readOnly ?? saved?.readOnly ?? true))
    setUsername(active?.username ?? saved?.username ?? 'wocow')
    setPassword(saved?.password ?? '')
    setAutoStart(saved?.autoShareOnMount ?? false)
    setErrorMsg(null)
  }

  const selectLocalPath = (path: string, name?: string) => {
    const norm = normalizeDiskId(path)
    const matchedDisk = mountedDisks.find(d => {
      const r = resolveDiskRoot(d)
      return r && normalizeDiskId(r) === norm
    })
    if (matchedDisk) {
      selectVirtualDisk(matchedDisk)
      return
    }
    setSelectedDiskId(null)
    setRootPath(path)
    const existingActive = activeShares.find(s => s.id === norm)
    const existingSaved = savedShares.find(s => s.id === norm)
    loadProtocols(existingActive ?? existingSaved)
    setDisplayName(existingActive?.name ?? existingSaved?.name ?? name ?? '')
    setPort(String(existingActive?.port ?? suggestNextPort(activeShares, existingSaved?.port)))
    setReadOnly(existingActive?.readOnly ?? existingSaved?.readOnly ?? true)
    setUsername(existingActive?.username ?? existingSaved?.username ?? 'wocow')
    setPassword(existingSaved?.password ?? '')
    setAutoStart(existingSaved?.autoStart ?? false)
    setErrorMsg(null)
  }

  const selectActive = (share: ActiveShareInfo) => {
    const disk = mountedDisks.find(d => d.id === share.diskId)
    if (disk) selectVirtualDisk(disk)
    else selectLocalPath(share.rootPath, share.name)
  }

  const handlePickFolder = async () => {
    const picked = await window.wvd.pickDirectory(tr('shareTargetLabel'), rootPath || undefined)
    if (picked) {
      selectLocalPath(picked)
    }
  }

  const handleStartOrApply = async () => {
    setErrorMsg(null)
    if (isSingleDisk ? !linkedDisk : !linkedDisk && !rootPath.trim()) {
      setErrorMsg(tr('sharePathPlaceholder'))
      return
    }
    const parsedPort = webdav ? Number(port.trim() || '0') : (activeForTarget?.port ?? savedForTarget?.port ?? linkedDisk?.shareConfig?.port ?? 18080)
    if (!Number.isInteger(parsedPort) || parsedPort < 0 || parsedPort > 65535) {
      setErrorMsg('Port must be between 0 and 65535')
      return
    }
    setBusy(true)
    try {
      const info = await window.wvd.startShare({
        diskId: linkedDisk?.id,
        rootPath: linkedDisk ? undefined : rootPath.trim(),
        name: displayName.trim() || undefined,
        webdav,
        smbName: smb ? smbName.trim() || suggestedSmbName : undefined,
        port: parsedPort,
        readOnly: forcedReadOnly ? true : readOnly,
        username: username.trim() || 'wocow',
        password,
        autoShareOnMount: autoStart,
      })
      setPort(String(info.port))
      loadProtocols(info)
      onToast(tr('toastShareStarted', { url: info.urls[0] ?? `http://127.0.0.1:${info.port}/` }))
    } catch (err) {
      const msg = (err as Error).message || 'Failed to start share'
      setErrorMsg(msg)
      onToast(msg, true)
    } finally {
      setBusy(false)
    }
  }

  const handleStop = async (shareId: string) => {
    setErrorMsg(null)
    setBusy(true)
    try {
      await window.wvd.stopShare(shareId)
      onToast(tr('toastShareStopped'))
    } catch (err) {
      const msg = (err as Error).message || 'Failed to stop share'
      setErrorMsg(msg)
      onToast(msg, true)
    } finally {
      setBusy(false)
    }
  }

  const handleQuickStartSaved = async (item: SavedPathShare) => {
    setErrorMsg(null)
    setBusy(true)
    try {
      const info = await window.wvd.startShare({
        rootPath: item.rootPath,
        name: item.name,
        webdav: item.webdav !== false,
        smbName: item.smbName,
        port: item.port,
        readOnly: item.readOnly,
        username: item.username,
        password: item.password,
        autoShareOnMount: item.autoStart,
      })
      onToast(tr('toastShareStarted', { url: info.urls[0] ?? `http://127.0.0.1:${info.port}/` }))
    } catch (err) {
      const msg = (err as Error).message || 'Failed to start share'
      setErrorMsg(msg)
      onToast(msg, true)
    } finally {
      setBusy(false)
    }
  }

  const handleRemoveSaved = async (shareId: string) => {
    setBusy(true)
    try {
      await window.wvd.removeSavedShare(shareId)
    } catch (err) {
      onToast((err as Error).message || 'Failed to remove', true)
    } finally {
      setBusy(false)
    }
  }

  const handleCopy = async (url: string) => {
    try {
      await navigator.clipboard.writeText(url)
      setCopiedUrl(url)
      onToast(tr('shareCopied'))
      setTimeout(() => setCopiedUrl(prev => (prev === url ? null : prev)), 1800)
    } catch {
      onToast(url)
    }
  }

  const visibleActiveShares = useMemo(
    () => (isSingleDisk ? (activeForTarget ? [activeForTarget] : []) : activeShares),
    [isSingleDisk, activeForTarget, activeShares],
  )

  const inactiveSavedShares = useMemo(
    () => (isSingleDisk ? [] : savedShares.filter(s => !activeShares.some(a => a.id === s.id))),
    [isSingleDisk, savedShares, activeShares],
  )

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 backdrop-blur-[2px] p-4">
      <div className="w-full max-w-2xl rounded-2xl bg-white dark:bg-[#222227] border border-zinc-200 dark:border-zinc-800 shadow-2xl overflow-hidden flex flex-col max-h-[90vh]">
        {/* Header */}
        <div className="px-5 py-4 border-b border-zinc-200/80 dark:border-zinc-800 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-8 h-8 rounded-xl bg-sky-100 dark:bg-sky-950/70 text-[#0067C0] dark:text-[#60CDFF] flex items-center justify-center shrink-0">
              <Share2 className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <h3 className="text-sm font-semibold truncate">
                {scopedDisk ? `${tr('shareTitle')} · ${scopedDisk.name}` : tr('shareTitle')}
              </h3>
              <p className="text-[11px] text-zinc-500 dark:text-zinc-400 truncate">{tr('shareSubtitle')}</p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg hover:bg-zinc-100 dark:hover:bg-zinc-800 text-zinc-500"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <div className="p-5 space-y-4 overflow-y-auto text-xs">
          {/* Active Shares List */}
          {visibleActiveShares.length > 0 && (
            <div className="space-y-2">
              <div className="flex items-center gap-1.5 text-[11px] font-semibold text-emerald-700 dark:text-emerald-400">
                <Wifi className="w-3.5 h-3.5" />
                <span>
                  {isSingleDisk
                    ? tr('shareCurrentDiskActive')
                    : tr('shareActiveListTitle', { n: visibleActiveShares.length })}
                </span>
              </div>
              <div className="space-y-2">
                {visibleActiveShares.map(share => (
                  <div
                    key={share.id}
                    className="rounded-xl p-3 bg-emerald-50/70 dark:bg-emerald-950/25 border border-emerald-200/80 dark:border-emerald-900/60 space-y-2"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          {isSingleDisk ? (
                            <span className="font-semibold text-xs truncate">{share.name}</span>
                          ) : (
                            <button
                              type="button"
                              className="font-semibold text-xs truncate hover:underline"
                              onClick={() => selectActive(share)}
                            >
                              {share.name}
                            </button>
                          )}
                          <span className="text-[10px] font-medium">{shareLabel(share)}</span>
                          <span className="font-mono text-[10px] text-zinc-500 dark:text-zinc-400 truncate">
                            {share.rootPath}
                          </span>
                          <span
                            className={`px-1.5 py-0.5 rounded-full text-[10px] font-semibold ${
                              share.readOnly
                                ? 'bg-zinc-200/80 text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300'
                                : 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/60 dark:text-emerald-300'
                            }`}
                          >
                            {share.readOnly ? tr('shareReadOnlyTitle') : tr('shareReadWriteTitle')}
                            {share.authEnabled ? ' · 🔒' : ''}
                          </span>
                        </div>
                      </div>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleStop(share.id)}
                        className="fluent-btn-danger py-1 px-2 text-[11px] shrink-0"
                      >
                        <Power className="w-3 h-3" />
                        {tr('shareStopBtn')}
                      </button>
                    </div>

                    <div className="space-y-1">
                      {share.smbAccount && <div className="text-[11px] select-text">SMB · {share.smbAccount}</div>}
                      {share.urls.map(url => (
                        <div
                          key={url}
                          className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg bg-white/80 dark:bg-zinc-900/70 border border-zinc-200/70 dark:border-zinc-800"
                        >
                          <code className="font-mono text-[11px] text-[#0067C0] dark:text-[#60CDFF] truncate select-all">
                            {url}
                          </code>
                          <div className="flex items-center gap-1 shrink-0">
                            <button
                              type="button"
                              onClick={() => void handleCopy(url)}
                              className="fluent-btn-secondary py-0.5 px-2 text-[11px]"
                            >
                              {copiedUrl === url ? (
                                <Check className="w-3 h-3 text-emerald-500" />
                              ) : (
                                <Copy className="w-3 h-3" />
                              )}
                              {tr('shareCopyUrl')}
                            </button>
                            <button
                              type="button"
                              onClick={() => void window.wvd.openPath(url)}
                              className="fluent-btn-secondary py-0.5 px-2 text-[11px]"
                            >
                              <ExternalLink className="w-3 h-3" />
                              {tr(url.startsWith('http://') ? 'shareOpenBrowser' : 'shareOpenExplorer')}
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Target Drive / Folder Picker or Scoped Disk Summary */}
          <div className="rounded-xl p-3.5 bg-zinc-50/70 dark:bg-zinc-900/40 border border-zinc-200/80 dark:border-zinc-800 space-y-3">
            {scopedDisk ? (
              <div className="flex items-center justify-between gap-2 px-3 py-2 rounded-xl bg-white dark:bg-zinc-900/60 border border-zinc-200/80 dark:border-zinc-800">
                <div className="flex items-center gap-2 min-w-0">
                  {scopedDisk.format === 'iso' ? (
                    <Disc className="w-4 h-4 text-violet-500 shrink-0" />
                  ) : (
                    <HardDrive className="w-4 h-4 text-[#0067C0] dark:text-[#60CDFF] shrink-0" />
                  )}
                  <span className="font-semibold text-xs truncate">{scopedDisk.name}</span>
                  {effectiveRootPath && (
                    <span className="px-1.5 py-0.5 rounded bg-zinc-100 dark:bg-zinc-800 font-mono text-[11px] text-zinc-600 dark:text-zinc-300 truncate">
                      {effectiveRootPath}
                    </span>
                  )}
                </div>
                <span
                  className={`px-2 py-0.5 rounded-full text-[10px] font-semibold shrink-0 ${
                    activeForTarget
                      ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300'
                      : 'bg-zinc-200/70 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-400'
                  }`}
                >
                  {activeForTarget ? shareLabel(activeForTarget) : tr('shareStatusStopped')}
                </span>
              </div>
            ) : (
              <div className="space-y-1.5">
                <div className="text-[11px] font-semibold text-zinc-600 dark:text-zinc-300">
                  {tr('shareTargetLabel')}
                </div>

                {/* Quick Local Drives + Mounted Virtual Disks chips */}
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-[10px] text-zinc-400 mr-0.5">{tr('shareQuickDrives')}:</span>
                  {localDrives.map(d => {
                    const isSel = normalizeDiskId(rootPath) === normalizeDiskId(d.path)
                    const isSharing = activeShares.some(s => normalizeDiskId(s.rootPath) === normalizeDiskId(d.path))
                    return (
                      <button
                        key={d.path}
                        type="button"
                        onClick={() => selectLocalPath(d.path, `${d.letter}:`)}
                        className={`inline-flex items-center gap-1 px-2 py-1 rounded-lg font-mono text-[11px] border transition ${
                          isSel
                            ? 'bg-[#0067C0] text-white border-[#0067C0] dark:bg-[#60CDFF] dark:text-zinc-950 dark:border-[#60CDFF]'
                            : 'bg-white dark:bg-zinc-800/80 border-zinc-200 dark:border-zinc-700 hover:border-[#0067C0]'
                        }`}
                      >
                        <HardDrive className="w-3 h-3" />
                        {d.letter}:
                        {isSharing && <span className="w-1.5 h-1.5 rounded-full bg-emerald-400" />}
                      </button>
                    )
                  })}
                  {mountedDisks
                    .filter(d => !d.primaryDriveLetter && d.mountPaths.length > 0)
                    .map(d => {
                      const isSel = linkedDisk?.id === d.id
                      return (
                        <button
                          key={d.id}
                          type="button"
                          onClick={() => selectVirtualDisk(d)}
                          className={`inline-flex items-center gap-1 px-2 py-1 rounded-lg text-[11px] border transition ${
                            isSel
                              ? 'bg-[#0067C0] text-white border-[#0067C0] dark:bg-[#60CDFF] dark:text-zinc-950 dark:border-[#60CDFF]'
                              : 'bg-white dark:bg-zinc-800/80 border-zinc-200 dark:border-zinc-700 hover:border-[#0067C0]'
                          }`}
                        >
                          <FolderOpen className="w-3 h-3" />
                          {d.name}
                        </button>
                      )
                    })}
                </div>

                {/* Manual path input + folder browser */}
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    className="fluent-input flex-1 font-mono"
                    placeholder={tr('sharePathPlaceholder')}
                    value={rootPath}
                    onBlur={() => {
                      if (!selectedDiskId && (activeForTarget || savedForTarget)) selectLocalPath(rootPath)
                    }}
                    onChange={e => {
                      setSelectedDiskId(null)
                      setRootPath(e.target.value)
                    }}
                  />
                  <button
                    type="button"
                    onClick={() => void handlePickFolder()}
                    className="fluent-btn-secondary shrink-0"
                  >
                    <FolderOpen className="w-3.5 h-3.5" />
                    {tr('shareBrowseBtn')}
                  </button>
                </div>
              </div>
            )}

            <fieldset className="space-y-2">
              <legend className="text-[11px] font-semibold text-zinc-600 dark:text-zinc-300">
                {tr('shareProtocols')}
              </legend>
              <div className="flex flex-wrap gap-2">
                {(['smb', 'webdav'] as const).map(protocol => {
                  const enabled = protocol === 'smb' ? smb : webdav
                  return (
                    <label key={protocol} className={'flex flex-1 items-center gap-2 rounded-xl border px-3 py-2 cursor-pointer ' +
                      (enabled ? 'border-sky-500 bg-sky-500/5' : 'border-zinc-200 dark:border-zinc-700')}>
                      <input type="checkbox" checked={enabled} className="accent-sky-600"
                        onChange={e => protocol === 'smb' ? setSmb(e.target.checked) : setWebdav(e.target.checked)} />
                      <strong>{protocol === 'smb' ? 'SMB' : 'WebDAV / HTTP'}</strong>
                      <span className="ml-auto text-[10px] text-zinc-500">{protocol === 'smb' ? 'TCP 445' : ''}</span>
                    </label>
                  )
                })}
              </div>
              {smb && (
                <div className="space-y-1.5">
                  <label className="block text-[11px] text-zinc-500 dark:text-zinc-400">
                    {tr('shareSmbName')}
                    <input type="text" maxLength={80} className="fluent-input w-full mt-1 font-mono"
                      value={smbName} placeholder={suggestedSmbName}
                      onChange={e => setSmbName(e.target.value)} />
                  </label>
                  <p className="text-[11px] leading-relaxed text-zinc-500 dark:text-zinc-400">{tr('shareSmbHint')}</p>
                </div>
              )}
            </fieldset>

            {/* Display Name */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-[11px] font-medium text-zinc-500 dark:text-zinc-400 mb-1">
                  {tr('shareNameLabel')}
                </label>
                <input
                  type="text"
                  className="fluent-input w-full"
                  placeholder={tr('shareNamePlaceholder')}
                  value={displayName}
                  onChange={e => setDisplayName(e.target.value)}
                />
              </div>
              {webdav && <div>
                <label className="block text-[11px] font-medium text-zinc-500 dark:text-zinc-400 mb-1">
                  WebDAV · {tr('sharePortLabel')}
                </label>
                <input
                  type="number"
                  min={0}
                  max={65535}
                  className="fluent-input w-full font-mono"
                  value={port}
                  onChange={e => setPort(e.target.value)}
                />
              </div>}
            </div>

            {/* Permission Mode */}
            <div className="space-y-1.5">
              <div className="text-[11px] font-medium text-zinc-500 dark:text-zinc-400">
                {tr('sharePermLabel')}
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                <label
                  className={`flex items-start gap-2.5 p-2.5 rounded-xl border cursor-pointer transition ${
                    readOnly
                      ? 'border-[#0067C0] bg-[#0067C0]/5 dark:border-[#60CDFF] dark:bg-[#60CDFF]/10'
                      : 'border-zinc-200 dark:border-zinc-700/80 bg-white dark:bg-zinc-900/40 hover:bg-zinc-50 dark:hover:bg-zinc-800/40'
                  }`}
                >
                  <input
                    type="radio"
                    name="sharePerm"
                    checked={readOnly}
                    onChange={() => setReadOnly(true)}
                    className="mt-0.5 accent-[#0067C0] dark:accent-[#60CDFF]"
                  />
                  <div className="min-w-0">
                    <div className="font-semibold flex items-center gap-1">
                      <ShieldCheck className="w-3.5 h-3.5 text-emerald-500" />
                      {tr('shareReadOnlyTitle')}
                    </div>
                    <p className="text-[10px] text-zinc-500 dark:text-zinc-400 mt-0.5 leading-snug">
                      {tr('shareReadOnlyDesc')}
                    </p>
                  </div>
                </label>

                <label
                  className={`flex items-start gap-2.5 p-2.5 rounded-xl border transition ${
                    forcedReadOnly
                      ? 'opacity-50 cursor-not-allowed border-zinc-200 dark:border-zinc-800'
                      : !readOnly
                        ? 'border-[#0067C0] bg-[#0067C0]/5 dark:border-[#60CDFF] dark:bg-[#60CDFF]/10 cursor-pointer'
                        : 'border-zinc-200 dark:border-zinc-700/80 bg-white dark:bg-zinc-900/40 hover:bg-zinc-50 dark:hover:bg-zinc-800/40 cursor-pointer'
                  }`}
                >
                  <input
                    type="radio"
                    name="sharePerm"
                    disabled={forcedReadOnly}
                    checked={!readOnly}
                    onChange={() => setReadOnly(false)}
                    className="mt-0.5 accent-[#0067C0] dark:accent-[#60CDFF]"
                  />
                  <div className="min-w-0">
                    <div className="font-semibold flex items-center gap-1">
                      <Share2 className="w-3.5 h-3.5 text-amber-500" />
                      {tr('shareReadWriteTitle')}
                    </div>
                    <p className="text-[10px] text-zinc-500 dark:text-zinc-400 mt-0.5 leading-snug">
                      {tr('shareReadWriteDesc')}
                    </p>
                  </div>
                </label>
              </div>
              {forcedReadOnly && (
                <p className="text-[11px] text-amber-600 dark:text-amber-400 flex items-center gap-1">
                  <Lock className="w-3 h-3" /> {tr('shareReadOnlyForced')}
                </p>
              )}
            </div>

            {/* Credentials */}
            {webdav && <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-[11px] font-medium text-zinc-500 dark:text-zinc-400 mb-1">
                  WebDAV · {tr('shareUsernameLabel')}
                </label>
                <input
                  type="text"
                  className="fluent-input w-full"
                  value={username}
                  onChange={e => setUsername(e.target.value)}
                  placeholder="wocow"
                />
              </div>

              <div>
                <label className="block text-[11px] font-medium text-zinc-500 dark:text-zinc-400 mb-1">
                  WebDAV · {tr('sharePasswordLabel')}
                </label>
                <div className="flex items-center gap-1">
                  <div className="relative flex-1">
                    <input
                      type={showPwd ? 'text' : 'password'}
                      className="fluent-input w-full pr-7"
                      value={password}
                      onChange={e => setPassword(e.target.value)}
                      placeholder={tr('sharePasswordPlaceholder')}
                    />
                    <button
                      type="button"
                      onClick={() => setShowPwd(v => !v)}
                      className="absolute right-2 top-1/2 -translate-y-1/2 text-zinc-400 hover:text-zinc-600 dark:hover:text-zinc-200"
                    >
                      {showPwd ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                    </button>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setPassword(generateRandomPassword(8))
                      setShowPwd(true)
                    }}
                    className="fluent-btn-secondary px-2 py-1.5 shrink-0"
                    title={tr('shareGenPassword')}
                  >
                    <KeyRound className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            </div>}

            {webdav && !password && (
              <p className="text-[11px] text-amber-700 dark:text-amber-400">{tr('shareDavOpen')}</p>
            )}

            {/* Auto-start checkbox */}
            <label className="flex items-center gap-2 text-xs text-zinc-600 dark:text-zinc-300 cursor-pointer">
              <input
                type="checkbox"
                checked={autoStart}
                onChange={e => setAutoStart(e.target.checked)}
              />
              <span>
                {isSingleDisk || linkedDisk ? tr('shareAutoOnMountLabel') : tr('shareAutoOnStartupLabel')}
              </span>
            </label>

            {errorMsg && (
              <div className="rounded-xl px-3 py-2 bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 text-red-600 dark:text-red-400 text-[11px]">
                {errorMsg}
              </div>
            )}
          </div>

          {/* Saved Inactive Local/Custom Shares */}
          {inactiveSavedShares.length > 0 && (
            <div className="space-y-1.5">
              <div className="text-[11px] font-semibold text-zinc-500 dark:text-zinc-400">
                {tr('shareSavedListTitle')}
              </div>
              <div className="space-y-1.5">
                {inactiveSavedShares.map(item => (
                  <div
                    key={item.id}
                    className="flex items-center justify-between gap-2 px-3 py-2 rounded-xl bg-zinc-50 dark:bg-zinc-900/50 border border-zinc-200/80 dark:border-zinc-800"
                  >
                    <div
                      className="min-w-0 flex-1 cursor-pointer"
                      onClick={() => selectLocalPath(item.rootPath, item.name)}
                    >
                      <div className="flex items-center gap-2">
                        <span className="font-semibold truncate">{item.name}</span>
                        <span className="font-mono text-[10px] text-zinc-400">{[item.smbName && 'SMB ' + item.smbName, item.webdav !== false && 'WebDAV :' + item.port].filter(Boolean).join(' + ')}</span>
                        <span className="text-[10px] text-zinc-400">
                          {item.readOnly ? tr('shareReadOnlyTitle') : tr('shareReadWriteTitle')}
                        </span>
                      </div>
                      <div className="font-mono text-[10px] text-zinc-400 truncate">{item.rootPath}</div>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleQuickStartSaved(item)}
                        className="fluent-btn-secondary py-1 px-2 text-[11px]"
                      >
                        <Play className="w-3 h-3 text-emerald-500" />
                        {tr('shareQuickStart')}
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleRemoveSaved(item.id)}
                        className="fluent-btn-secondary py-1 px-1.5 text-zinc-400 hover:text-red-500"
                        title={tr('shareRemoveSaved')}
                      >
                        <Trash2 className="w-3 h-3" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* WebDAV connection tips */}
          {webdav && <div className="rounded-xl p-3 bg-zinc-50/80 dark:bg-zinc-900/50 border border-zinc-200/70 dark:border-zinc-800 text-[11px] text-zinc-500 dark:text-zinc-400 leading-relaxed">
            {tr('shareWebdavHint')}
          </div>}
        </div>

        {/* Footer */}
        <div className="px-5 py-3.5 border-t border-zinc-200/80 dark:border-zinc-800 flex items-center justify-between gap-2 bg-zinc-50/50 dark:bg-zinc-900/30">
          <div>
            {activeForTarget && (
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleStop(activeForTarget.id)}
                className="fluent-btn-danger"
              >
                <Power className="w-3.5 h-3.5" />
                {tr('shareStopBtn')}
              </button>
            )}
          </div>
          <div className="flex items-center gap-2">
            <button type="button" onClick={onClose} className="fluent-btn-secondary">
              {tr('shareCloseBtn')}
            </button>
            <button
              type="button"
              disabled={busy || (!smb && !webdav) || (isSingleDisk ? !linkedDisk : !linkedDisk && !rootPath.trim())}
              onClick={() => void handleStartOrApply()}
              className="fluent-btn-primary"
            >
              {busy ? (
                <RefreshCw className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Share2 className="w-3.5 h-3.5" />
              )}
              {busy
                ? tr('shareStarting')
                : activeForTarget
                  ? tr('shareApplyBtn')
                  : savedForTarget
                    ? tr('shareStartBtn')
                    : tr('shareStartBtn')}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
