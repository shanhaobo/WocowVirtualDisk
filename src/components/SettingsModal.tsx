import React, { useState } from 'react'
import { FolderOpen, Plus, RefreshCw, ShieldAlert, ShieldCheck, Trash2, X } from 'lucide-react'
import { LANGUAGE_LIST, t } from '../shared/i18n'
import type { AppConfig, CloseBehavior, HelperStatus, LanguageSetting, Locale, ThemeMode } from '../shared/types'

interface Props {
  locale: Locale
  config: AppConfig
  helper: HelperStatus
  dataDir: string
  onClose: () => void
  onPatchConfig: (patch: Partial<AppConfig>) => Promise<void>
  onAddWatchDir: () => Promise<void>
  onRemoveWatchDir: (dir: string) => Promise<void>
  onInstallHelper: () => Promise<void>
  onUninstallHelper: () => Promise<void>
}

export const SettingsModal: React.FC<Props> = ({
  locale,
  config,
  helper,
  dataDir,
  onClose,
  onPatchConfig,
  onAddWatchDir,
  onRemoveWatchDir,
  onInstallHelper,
  onUninstallHelper,
}) => {
  const tr = (k: string, v?: Record<string, string | number>) => t(locale, k, v)
  const [ignoreText, setIgnoreText] = useState(config.indexIgnorePatterns.join('\n'))
  const [helperBusy, setHelperBusy] = useState(false)
  const [msg, setMsg] = useState('')

  const handleSaveIgnore = async () => {
    const patterns = ignoreText
      .split(/\r?\n/)
      .map(s => s.trim())
      .filter(Boolean)
    await onPatchConfig({ indexIgnorePatterns: patterns })
    setMsg(tr('savedIgnoreMsg'))
    setTimeout(() => setMsg(''), 2500)
  }

  const runHelperAction = async (fn: () => Promise<void>, okText: string) => {
    setHelperBusy(true)
    setMsg('')
    try {
      await fn()
      setMsg(okText)
    } catch (err) {
      const clean = ((err as Error).message || '').replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/i, '')
      setMsg(clean)
    } finally {
      setHelperBusy(false)
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 backdrop-blur-[2px] p-4">
      <div className="w-full max-w-2xl rounded-2xl bg-white dark:bg-[#222227] border border-zinc-200 dark:border-zinc-800 shadow-2xl overflow-hidden">
        <div className="flex items-center justify-between px-5 py-3.5 border-b border-zinc-200/80 dark:border-zinc-800">
          <h2 className="text-sm font-semibold">{tr('settingsTitle')}</h2>
          <button onClick={onClose} className="p-1 rounded-lg hover:bg-zinc-100 dark:hover:bg-zinc-800 text-zinc-500">
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 space-y-5 max-h-[80vh] overflow-y-auto text-xs">
          {/* Privileged Helper Service */}
          <section className="rounded-xl border border-zinc-200 dark:border-zinc-800 p-4 space-y-3 bg-zinc-50/70 dark:bg-zinc-900/40">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-start gap-2.5">
                {helper.running ? (
                  <ShieldCheck className="w-5 h-5 text-emerald-500 shrink-0 mt-0.5" />
                ) : (
                  <ShieldAlert className="w-5 h-5 text-amber-500 shrink-0 mt-0.5" />
                )}
                <div>
                  <div className="font-semibold text-sm flex items-center gap-2 flex-wrap">
                    {tr('helperCardTitle')}
                    <span
                      className={`px-2 py-0.5 rounded-full text-[10px] font-medium ${
                        helper.running
                          ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300'
                          : 'bg-amber-100 text-amber-700 dark:bg-amber-950 dark:text-amber-300'
                      }`}
                    >
                      {helper.running
                        ? tr('helperBadgeRunning')
                        : helper.installed
                          ? tr('helperBadgeInstalled')
                          : tr('helperBadgeOff')}
                    </span>
                  </div>
                  <p className="text-zinc-500 dark:text-zinc-400 mt-1">{tr('helperCardDesc')}</p>
                  {helper.pathMismatch && (
                    <p className="text-amber-600 dark:text-amber-400 mt-1">
                      {tr('helperPathChanged', { dir: helper.helperDir })}
                    </p>
                  )}
                </div>
              </div>
              <div className="flex flex-col gap-1.5 shrink-0">
                <button
                  type="button"
                  disabled={helperBusy}
                  onClick={() =>
                    runHelperAction(
                      onInstallHelper,
                      helper.installed ? tr('helperUpdatedMsg') : tr('helperInstalledMsg'),
                    )
                  }
                  className="fluent-btn-primary"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${helperBusy ? 'animate-spin' : ''}`} />
                  {helper.running && !helper.pathMismatch
                    ? tr('helperRestartBtn')
                    : helper.pathMismatch
                      ? tr('helperRelocateBtn')
                      : tr('helperInstallBtn')}
                </button>
                {helper.installed && (
                  <button
                    type="button"
                    disabled={helperBusy}
                    onClick={() => runHelperAction(onUninstallHelper, tr('helperUninstalledMsg'))}
                    className="fluent-btn-danger"
                  >
                    {tr('helperUninstallBtn')}
                  </button>
                )}
              </div>
            </div>
            <div className="text-[11px] font-mono text-zinc-400 truncate">
              {tr('helperBinaryPath', { dir: helper.helperDir })}
            </div>
          </section>

          {/* Monitored Directories */}
          <section className="space-y-2">
            <div className="flex items-center justify-between">
              <h3 className="font-semibold text-zinc-800 dark:text-zinc-200">{tr('watchDirsTitle')}</h3>
              <button onClick={onAddWatchDir} className="fluent-btn-secondary">
                <Plus className="w-3.5 h-3.5" /> {tr('addDir')}
              </button>
            </div>
            <div className="space-y-1.5">
              {config.watchDirs.map(dir => (
                <div
                  key={dir}
                  className="flex items-center justify-between px-3 py-2 rounded-lg border border-zinc-200/80 dark:border-zinc-800 bg-white dark:bg-zinc-900/60"
                >
                  <span className="font-mono text-zinc-700 dark:text-zinc-200 truncate">{dir}</span>
                  <button
                    onClick={() => onRemoveWatchDir(dir)}
                    className="p-1 text-zinc-400 hover:text-red-500 rounded"
                    title={tr('removeWatchDirTip')}
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              ))}
              {config.watchDirs.length === 0 && (
                <div className="text-zinc-400 py-2">{tr('noWatchDirsYet')}</div>
              )}
            </div>
          </section>

          {/* Preferences */}
          <section className="grid grid-cols-2 gap-4">
            <div className="space-y-2.5">
              <h3 className="font-semibold text-zinc-800 dark:text-zinc-200">{tr('generalTray')}</h3>
              <div>
                <label className="block text-zinc-500 mb-1">{tr('closeBehaviorLabel')}</label>
                <select
                  className="fluent-input w-full"
                  value={config.closeBehavior ?? 'ask'}
                  onChange={e => {
                    const val = e.target.value as CloseBehavior
                    void onPatchConfig({ closeBehavior: val, minimizeToTray: val === 'tray' })
                  }}
                >
                  <option value="ask">{tr('closeBehaviorAsk')}</option>
                  <option value="tray">{tr('closeBehaviorTray')}</option>
                  <option value="exit">{tr('closeBehaviorExit')}</option>
                </select>
              </div>
              <label className="flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={config.autoIndexOnMount}
                  onChange={e => onPatchConfig({ autoIndexOnMount: e.target.checked })}
                />
                <span>{tr('autoIndexLabel')}</span>
              </label>
              <label className="flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={config.startWithWindows}
                  onChange={e => onPatchConfig({ startWithWindows: e.target.checked })}
                />
                <span>{tr('startWithWinLabel')}</span>
              </label>
            </div>

            <div className="space-y-2.5">
              <h3 className="font-semibold text-zinc-800 dark:text-zinc-200">{tr('appearanceData')}</h3>
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="block text-zinc-500 mb-1">{tr('themeLabel')}</label>
                  <select
                    className="fluent-input w-full"
                    value={config.theme}
                    onChange={e => onPatchConfig({ theme: e.target.value as ThemeMode })}
                  >
                    <option value="system">{tr('themeSystem')}</option>
                    <option value="light">{tr('themeLight')}</option>
                    <option value="dark">{tr('themeDark')}</option>
                  </select>
                </div>
                <div>
                  <label className="block text-zinc-500 mb-1">{tr('languageLabel')}</label>
                  <select
                    className="fluent-input w-full"
                    value={config.language}
                    onChange={e => onPatchConfig({ language: e.target.value as LanguageSetting })}
                  >
                    {LANGUAGE_LIST.map(lang => (
                      <option key={lang.value} value={lang.value}>
                        {lang.value === 'auto' ? tr('languageAuto') : lang.label}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
              <div>
                <label className="block text-zinc-500 mb-1">{tr('portableDataLabel')}</label>
                <div className="flex items-center gap-2">
                  <div className="fluent-input flex-1 font-mono truncate text-[11px] text-zinc-500">{dataDir}</div>
                  <button onClick={() => window.wvd.openDataDir()} className="fluent-btn-secondary shrink-0">
                    <FolderOpen className="w-3.5 h-3.5" /> {tr('openBtn')}
                  </button>
                </div>
              </div>
            </div>
          </section>

          {/* Index Ignore Rules */}
          <section className="space-y-2">
            <div className="flex items-center justify-between">
              <div>
                <h3 className="font-semibold text-zinc-800 dark:text-zinc-200">{tr('ignoreRulesTitle')}</h3>
                <p className="text-[11px] text-zinc-400">{tr('ignoreRulesDesc')}</p>
              </div>
              <button onClick={handleSaveIgnore} className="fluent-btn-secondary">
                {tr('saveRulesBtn')}
              </button>
            </div>
            <textarea
              rows={4}
              className="fluent-input w-full font-mono text-[11px]"
              value={ignoreText}
              onChange={e => setIgnoreText(e.target.value)}
            />
          </section>

          {msg && (
            <div className="rounded-lg bg-blue-50 dark:bg-blue-950/60 border border-blue-200 dark:border-blue-900 px-3 py-2 text-blue-700 dark:text-blue-300">
              {msg}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
