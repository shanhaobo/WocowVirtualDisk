import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { app } from 'electron'

export function getPortableBaseDir(): string {
  if (app.isPackaged) {
    return process.env.PORTABLE_EXECUTABLE_DIR || dirname(process.execPath)
  }
  return process.cwd()
}

export function getDataDir(): string {
  const dir = join(getPortableBaseDir(), 'data')
  mkdirSync(dir, { recursive: true })
  return dir
}

export function getHelperDir(): string {
  const dir = join(getDataDir(), 'helper')
  mkdirSync(dir, { recursive: true })
  return dir
}

export function getConfigPath(): string {
  return join(getDataDir(), 'config.json')
}

export function getIndexDbPath(): string {
  return join(getDataDir(), 'index.sqlite')
}

export function getResourcePath(...segments: string[]): string {
  return join(app.isPackaged ? process.resourcesPath : app.getAppPath(), ...segments)
}
