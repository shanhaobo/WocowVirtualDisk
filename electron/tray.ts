import { Menu, Tray, nativeImage, type MenuItemConstructorOptions } from 'electron'
import { t } from '../src/shared/i18n'
import type { DiskEntry, Locale } from '../src/shared/types'

export interface TrayCallbacks {
  onShowWindow: () => void
  onRefresh: () => void
  onMount: (disk: DiskEntry, readOnly: boolean) => void
  onDismount: (disk: DiskEntry) => void
  onOpenExplorer: (disk: DiskEntry) => void
  onQuit: () => void
}

export class AppTray {
  private tray: Tray

  constructor(
    iconPath: string,
    private readonly callbacks: TrayCallbacks,
  ) {
    const img = nativeImage.createFromPath(iconPath).resize({ width: 16, height: 16 })
    this.tray = new Tray(img)
    this.tray.setToolTip('WocowVirtualDisk')
    this.tray.on('click', () => this.callbacks.onShowWindow())
    this.tray.on('double-click', () => this.callbacks.onShowWindow())
    this.updateMenu([], 'en')
  }

  updateMenu(disks: DiskEntry[], locale: Locale): void {
    const mountedCount = disks.filter(d => d.attached && !d.silentPreviewActive).length
    this.tray.setToolTip(t(locale, 'trayTooltip', { total: disks.length, mounted: mountedCount }))

    const diskItems: MenuItemConstructorOptions[] = disks.slice(0, 18).map(disk => {
      const isUserMounted = disk.attached && !disk.silentPreviewActive
      const letterLabel = disk.primaryDriveLetter
        ? `${disk.primaryDriveLetter}:`
        : disk.preferredDriveLetter
          ? t(locale, 'trayPreferred', { l: disk.preferredDriveLetter })
          : disk.format.toUpperCase()
      const prefix = isUserMounted ? '● ' : '○ '

      const targetPath = disk.primaryDriveLetter ? `${disk.primaryDriveLetter}:\\` : disk.mountPaths[0] || ''
      const submenu: MenuItemConstructorOptions[] = isUserMounted
        ? [
            {
              label: t(locale, 'trayOpenExplorer', { target: targetPath }),
              enabled: Boolean(targetPath),
              click: () => this.callbacks.onOpenExplorer(disk),
            },
            {
              label: t(locale, 'trayUnmount'),
              click: () => this.callbacks.onDismount(disk),
            },
          ]
        : [
            {
              label: disk.preferredDriveLetter
                ? t(locale, 'trayMountTo', { l: disk.preferredDriveLetter })
                : t(locale, 'trayQuickMount'),
              click: () => this.callbacks.onMount(disk, false),
            },
            {
              label: t(locale, 'trayMountReadOnly'),
              click: () => this.callbacks.onMount(disk, true),
            },
          ]

      return {
        label: `${prefix}${disk.name}  [${letterLabel}]`,
        submenu,
      }
    })

    const template: MenuItemConstructorOptions[] = [
      { label: t(locale, 'trayShowWindow'), click: () => this.callbacks.onShowWindow() },
      { label: t(locale, 'trayRefresh'), click: () => this.callbacks.onRefresh() },
      { type: 'separator' },
      ...(diskItems.length > 0 ? diskItems : [{ label: t(locale, 'trayNoDisks'), enabled: false }]),
      { type: 'separator' },
      { label: t(locale, 'trayQuit'), click: () => this.callbacks.onQuit() },
    ]

    this.tray.setContextMenu(Menu.buildFromTemplate(template))
  }

  destroy(): void {
    this.tray.destroy()
  }
}
