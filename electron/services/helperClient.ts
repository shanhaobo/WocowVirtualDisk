import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { HelperStatus } from '../../src/shared/types'

const execFileAsync = promisify(execFile)

const PIPE_NAME = 'WocowVirtualDiskHelper'
const PIPE_PATH = `\\\\.\\pipe\\${PIPE_NAME}`
const TASK_NAME = 'WocowVirtualDiskHelper'
const HELPER_EXE_NAME = 'WocowDiskHelper.exe'
const EXPECTED_HELPER_VERSION = '1.2.2'

export class HelperClient {
  private lastError?: string

  constructor(
    private readonly bundledHelperExe: string,
    private readonly helperDir: string,
    private readonly configPath: string,
  ) {}

  private getDeployedHelperExe(): string {
    return join(this.helperDir, HELPER_EXE_NAME)
  }

  syncHelperBinary(): string {
    mkdirSync(this.helperDir, { recursive: true })
    const dst = this.getDeployedHelperExe()
    if (existsSync(this.bundledHelperExe)) {
      let needCopy = !existsSync(dst)
      if (!needCopy) {
        try {
          const srcStat = statSync(this.bundledHelperExe)
          const dstStat = statSync(dst)
          needCopy = srcStat.size !== dstStat.size || srcStat.mtimeMs > dstStat.mtimeMs
        } catch {
          needCopy = true
        }
      }
      if (needCopy) {
        try {
          copyFileSync(this.bundledHelperExe, dst)
        } catch {
          // If locked because daemon is running, keep existing until repair/restart
        }
      }
    }
    return existsSync(dst) ? dst : this.bundledHelperExe
  }

  private async getCurrentUserSid(): Promise<string> {
    try {
      const { stdout } = await execFileAsync('whoami', ['/user', '/fo', 'csv', '/nh'], {
        windowsHide: true,
        encoding: 'utf8',
        timeout: 5000,
      })
      const m = stdout.match(/(S-1-5-[0-9-]+)/)
      return m ? m[1] : ''
    } catch {
      return ''
    }
  }

  private callPipe<T = unknown>(action: string, payload: unknown = {}, timeoutMs = 120_000): Promise<T> {
    return new Promise((resolve, reject) => {
      const reqId = randomUUID()
      const socket = createConnection(PIPE_PATH)
      let buffer = ''
      let settled = false

      const finish = (err: Error | null, val?: T) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        socket.destroy()
        if (err) reject(err)
        else resolve(val as T)
      }

      const timer = setTimeout(() => {
        finish(new Error(`Helper service timed out (${action})`))
      }, timeoutMs)

      socket.on('connect', () => {
        const line = JSON.stringify({ id: reqId, action, payload }) + '\n'
        socket.write(line, 'utf8')
      })

      socket.on('data', chunk => {
        buffer += chunk.toString('utf8')
        const nl = buffer.indexOf('\n')
        if (nl !== -1) {
          const raw = buffer.slice(0, nl).trim()
          try {
            const parsed = JSON.parse(raw) as { ok: boolean; data?: T; error?: string }
            if (!parsed.ok) {
              finish(new Error(parsed.error || 'Helper service operation failed'))
            } else {
              finish(null, parsed.data as T)
            }
          } catch (e) {
            finish(new Error(`Invalid helper response: ${(e as Error).message}`))
          }
        }
      })

      socket.on('error', err => {
        finish(err)
      })

      socket.on('end', () => {
        if (!settled) {
          const raw = buffer.trim()
          if (raw) {
            try {
              const parsed = JSON.parse(raw) as { ok: boolean; data?: T; error?: string }
              if (!parsed.ok) finish(new Error(parsed.error || 'Helper service operation failed'))
              else finish(null, parsed.data as T)
              return
            } catch {
              // fall through
            }
          }
          finish(new Error('Helper pipe connection closed unexpectedly'))
        }
      })
    })
  }

  private async runHelperBinary<T>(
    args: string[],
    opts: { elevated?: boolean; timeoutMs?: number } = {},
  ): Promise<T> {
    const exe = existsSync(this.bundledHelperExe) ? this.bundledHelperExe : this.getDeployedHelperExe()
    const outFile = join(tmpdir(), `wvd-out-${randomUUID()}.json`)
    const fullArgs = opts.elevated ? ['--elevate', ...args, '--out', outFile] : [...args, '--out', outFile]

    try {
      await execFileAsync(exe, fullArgs, {
        windowsHide: true,
        timeout: opts.timeoutMs ?? 180_000,
      }).catch(err => {
        // Non-zero exit may still have written a structured JSON error into outFile
        if (!existsSync(outFile)) throw err
      })

      if (!existsSync(outFile)) {
        throw new Error('Operation was cancelled or did not return a result (UAC cancelled).')
      }
      const raw = readFileSync(outFile, 'utf8').replace(/^\uFEFF/, '')
      const parsed = JSON.parse(raw) as { ok: boolean; data?: T; error?: string }
      if (!parsed.ok) {
        throw new Error(parsed.error || 'Disk operation failed')
      }
      return parsed.data as T
    } finally {
      rmSync(outFile, { force: true })
    }
  }

  async ping(): Promise<{ ok: boolean; version?: string; isAdmin?: boolean }> {
    try {
      return await this.callPipe<{ ok: boolean; version?: string; isAdmin?: boolean }>('ping', {}, 1500)
    } catch {
      return { ok: false }
    }
  }

  async getStatus(): Promise<HelperStatus> {
    const pingRes = await this.ping()
    let installed = false
    let registeredHelperDir: string | undefined

    try {
      const data = await this.runHelperBinary<{ installed?: boolean; registeredHelperDir?: string | null }>(
        ['--service-status', '--task', TASK_NAME],
        { elevated: false, timeoutMs: 8000 },
      )
      installed = Boolean(data?.installed)
      registeredHelperDir = data?.registeredHelperDir || undefined
    } catch {
      // ignore
    }

    const normExpected = this.helperDir.replace(/\\+$/, '').toLowerCase()
    const normRegistered = (registeredHelperDir || '').replace(/\\+$/, '').toLowerCase()
    const pathMismatch = installed && Boolean(normRegistered) && normRegistered !== normExpected
    const versionMismatch = pingRes.ok && pingRes.version !== EXPECTED_HELPER_VERSION

    return {
      installed,
      running: pingRes.ok,
      mode: pingRes.ok ? 'service' : 'uac-fallback',
      taskName: TASK_NAME,
      helperDir: this.helperDir,
      registeredHelperDir,
      pathMismatch: pathMismatch || versionMismatch,
      pipeName: PIPE_NAME,
      version: pingRes.version,
      lastError: this.lastError,
    }
  }

  async installOrRepairHelper(): Promise<HelperStatus> {
    try {
      await this.callPipe('shutdown', {}, 1500)
      await new Promise(r => setTimeout(r, 300))
    } catch {
      // not running
    }

    const deployedExe = this.syncHelperBinary()
    const sid = await this.getCurrentUserSid()
    const args = [
      '--service-install',
      '--task', TASK_NAME,
      '--helper-exe', deployedExe,
      '--config', this.configPath,
      '--pipe', PIPE_NAME,
    ]
    if (sid) args.push('--allowed-sid', sid)

    try {
      await this.runHelperBinary(args, { elevated: true, timeoutMs: 60_000 })
      this.lastError = undefined
    } catch (err) {
      this.lastError = (err as Error).message
      throw err
    }

    for (let i = 0; i < 16; i++) {
      const p = await this.ping()
      if (p.ok) break
      await new Promise(r => setTimeout(r, 250))
    }
    return this.getStatus()
  }

  async uninstallHelper(): Promise<HelperStatus> {
    try {
      await this.callPipe('shutdown', {}, 1500)
      await new Promise(r => setTimeout(r, 200))
    } catch {
      // ignore
    }
    await this.runHelperBinary(['--service-uninstall', '--task', TASK_NAME], {
      elevated: true,
      timeoutMs: 30_000,
    })
    return this.getStatus()
  }

  async invoke<T = unknown>(
    action: string,
    payload: unknown = {},
    opts: { requiresElevation?: boolean; timeoutMs?: number } = {},
  ): Promise<T> {
    const timeoutMs = opts.timeoutMs ?? 180_000
    try {
      return await this.callPipe<T>(action, payload, timeoutMs)
    } catch (pipeErr) {
      const code = (pipeErr as NodeJS.ErrnoException).code
      if (code !== 'ENOENT' && code !== 'EPIPE' && code !== 'ECONNREFUSED' && !String((pipeErr as Error).message).includes('ENOENT')) {
        throw pipeErr
      }
      const payloadFile = join(tmpdir(), `wvd-payload-${randomUUID()}.json`)
      writeFileSync(payloadFile, JSON.stringify(payload ?? {}), { encoding: 'utf8' })
      try {
        return await this.runHelperBinary<T>(
          ['--action', action, '--payload', payloadFile],
          { elevated: Boolean(opts.requiresElevation), timeoutMs },
        )
      } finally {
        rmSync(payloadFile, { force: true })
      }
    }
  }
}
