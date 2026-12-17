import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync } from 'node:fs'
import { lstat, readdir } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import type { TransferOptions, TransferProgress } from '../../src/shared/types'

function cleanWinPath(p: string): string {
  const trimmed = p.trim().replace(/\//g, '\\')
  // Preserve drive root "O:\" and UNC share roots "\\server\share"
  if (/^[A-Za-z]:\\?$/.test(trimmed)) {
    return `${trimmed[0].toUpperCase()}:\\`
  }
  return trimmed.replace(/\\+$/, '')
}

export function isDriveOrShareRoot(p: string): boolean {
  const c = cleanWinPath(p)
  if (/^[A-Za-z]:\\$/.test(c)) return true
  // UNC share root like \\server\share (only 2 parts after \\)
  if (/^\\\\[^\\]+\\[^\\]+$/.test(c)) return true
  return false
}

export function resolveEffectiveDestination(srcPath: string, dstPath: string, includeSourceFolder: boolean): string {
  const src = cleanWinPath(srcPath)
  const dst = cleanWinPath(dstPath)
  if (!includeSourceFolder || !src || !dst || isDriveOrShareRoot(src)) {
    return dst
  }
  const srcName = basename(src)
  if (!srcName) return dst
  // Avoid double-nesting if destination already ends with the same folder name
  if (!isDriveOrShareRoot(dst) && basename(dst).toLowerCase() === srcName.toLowerCase()) {
    return dst
  }
  return dst.endsWith('\\') ? `${dst}${srcName}` : `${dst}\\${srcName}`
}

function isSameOrSubPath(parent: string, candidate: string): boolean {
  const a = cleanWinPath(parent).toLowerCase()
  const b = cleanWinPath(candidate).toLowerCase()
  if (a === b) return true
  const aPrefix = a.endsWith('\\') ? a : `${a}\\`
  return b.startsWith(aPrefix)
}

export function buildRobocopyArgs(options: TransferOptions): string[] {
  const src = cleanWinPath(options.sourcePath)
  const dst = cleanWinPath(options.destinationPath)
  const threads = Math.min(128, Math.max(1, Math.round(options.threads || 32)))
  const retries = Math.min(20, Math.max(0, Math.round(options.retryCount ?? 2)))
  const waitSec = Math.min(30, Math.max(0, Math.round(options.retryWaitSec ?? 1)))

  const args: string[] = [src, dst]

  switch (options.mode) {
    case 'mirror':
      args.push('/MIR')
      break
    case 'move':
      args.push('/E', '/MOVE')
      break
    case 'diff':
      args.push('/E', '/XO')
      break
    case 'copy':
    default:
      args.push('/E')
      break
  }

  args.push(`/MT:${threads}`)
  args.push(`/R:${retries}`, `/W:${waitSec}`)
  args.push('/XJ') // Never follow junctions to avoid infinite recursion

  if (options.skipAcl) {
    args.push('/COPY:DAT', '/DCOPY:DAT')
  } else {
    args.push('/COPY:DATS', '/DCOPY:DAT')
  }

  if (options.fatTimeTolerance) args.push('/FFT')
  if (options.unbufferedIo) args.push('/J')
  if (options.restartable) args.push('/Z')
  if (options.smbCompress) args.push('/COMPRESS')

  if (options.excludeDirs && options.excludeDirs.length > 0) {
    const cleanExcludes = options.excludeDirs.map(d => d.trim()).filter(Boolean)
    if (cleanExcludes.length > 0) {
      args.push('/XD', ...cleanExcludes)
    }
  }

  // Output formatting: exact bytes + UTF-8/Unicode + no header/footer/dir/percent noise
  args.push('/BYTES', '/NP', '/NJH', '/NJS', '/NDL', '/UNICODE')
  if (options.quietFileLog) {
    args.push('/NFL')
  }

  return args
}

export class TransferService {
  private currentProc: ChildProcess | null = null
  private currentProgress: TransferProgress | null = null
  private scanCancelled = false
  private userCancelled = false

  constructor(
    private readonly onProgress: (progress: TransferProgress) => void,
    private readonly onFinished?: (options: TransferOptions, progress: TransferProgress) => void,
  ) {}

  getProgress(): TransferProgress | null {
    return this.currentProgress ? { ...this.currentProgress, errors: [...this.currentProgress.errors] } : null
  }

  isRunning(): boolean {
    return this.currentProc !== null
  }

  cancel(): void {
    this.scanCancelled = true
    this.userCancelled = true
    if (this.currentProc?.pid) {
      try {
        spawn('taskkill', ['/PID', String(this.currentProc.pid), '/T', '/F'], {
          windowsHide: true,
          stdio: 'ignore',
        })
      } catch {
        try { this.currentProc.kill() } catch { /* ignore */ }
      }
    }
  }

  async start(options: TransferOptions): Promise<string> {
    if (this.currentProc) {
      throw new Error('A transfer job is already running. Please wait or cancel it first.')
    }

    const src = cleanWinPath(options.sourcePath)
    const dst = resolveEffectiveDestination(
      options.sourcePath,
      options.destinationPath,
      Boolean(options.includeSourceFolder),
    )
    if (!src || !dst) throw new Error('Source and destination paths are required.')
    if (!existsSync(src)) throw new Error(`Source directory does not exist: ${src}`)
    if (isSameOrSubPath(src, dst)) {
      throw new Error('Destination path cannot be the same as or inside the source directory.')
    }

    // Ensure destination exists (for local paths; UNC shares may already exist)
    if (!dst.startsWith('\\\\') && !existsSync(dst)) {
      mkdirSync(dst, { recursive: true })
    }

    const jobId = randomUUID()
    const args = buildRobocopyArgs({ ...options, sourcePath: src, destinationPath: dst })
    const cmdPreview = `robocopy "${src}" "${dst}" ${args.slice(2).join(' ')}`

    this.scanCancelled = false
    this.userCancelled = false

    const startTime = Date.now()
    const progress: TransferProgress = {
      jobId,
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
      commandPreview: cmdPreview,
    }
    this.currentProgress = progress
    this.emit()

    // 1. Launch async non-blocking source pre-scan concurrently (FastCopy-style: zero startup stall!)
    void this.scanSourceTotals(src, options.excludeDirs || [], progress)

    // 2. Immediately spawn Windows native robocopy.exe under the interactive user's session
    //    (preserves user's LAN SMB / NAS credentials & mapped drives, zero UAC required!)
    const proc = spawn('robocopy.exe', args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    this.currentProc = proc

    // Track rolling window for responsive live speed calculation
    let lastTickBytes = 0
    let lastTickFiles = 0
    let lastTickTime = startTime
    let smoothSpeed = 0
    let smoothFps = 0

    let stdoutRemainder = ''
    let firstChunk = true

    const handleLine = (rawLine: string) => {
      const line = rawLine.replace(/\uFEFF|\uFFFD/g, '').trimEnd()
      if (!line.trim()) return

      // Error detection (Robocopy writes "ERROR <num> (0x...)" lines)
      if (/\bERROR\s+\d+\s*\(0x/i.test(line)) {
        progress.failedFiles++
        if (progress.errors.length < 100) {
          progress.errors.push(line.trim())
        }
        return
      }

      // Tab-delimited completed file line: "\t  New File \t\t 4096\tC:\path\to\file"
      const m = line.match(/^\s*([^\t]+?)\s*\t+\s*(\d+)\t(.+)$/)
      if (m) {
        const bytes = Number(m[2])
        const filePath = m[3].trim()
        progress.copiedFiles++
        if (Number.isFinite(bytes) && bytes >= 0) {
          progress.copiedBytes += bytes
        }
        progress.currentFile = filePath
      }
    }

    proc.stdout?.on('data', (chunk: Buffer) => {
      // Robocopy /UNICODE prepends a 2-byte FF FE header before UTF-8 lines on Windows 11
      let buf = chunk
      if (firstChunk) {
        firstChunk = false
        if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
          buf = buf.subarray(2)
        } else if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
          buf = buf.subarray(3)
        }
      }
      const text = stdoutRemainder + buf.toString('utf8')
      const lines = text.split(/\r?\n/)
      stdoutRemainder = lines.pop() ?? ''
      for (const l of lines) handleLine(l)
    })

    proc.stderr?.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8').trim()
      if (text && progress.errors.length < 100) {
        progress.errors.push(text)
      }
    })

    const uiTimer = setInterval(() => {
      const now = Date.now()
      const dt = Math.max(0.1, (now - lastTickTime) / 1000)
      const instSpeed = (progress.copiedBytes - lastTickBytes) / dt
      const instFps = (progress.copiedFiles - lastTickFiles) / dt
      smoothSpeed = smoothSpeed === 0 ? instSpeed : smoothSpeed * 0.65 + instSpeed * 0.35
      smoothFps = smoothFps === 0 ? instFps : smoothFps * 0.65 + instFps * 0.35
      lastTickBytes = progress.copiedBytes
      lastTickFiles = progress.copiedFiles
      lastTickTime = now

      progress.elapsedSeconds = (now - startTime) / 1000
      progress.speedBytesPerSec = Math.max(0, Math.round(smoothSpeed))
      progress.filesPerSec = Math.max(0, Math.round(smoothFps))

      if (!progress.scanningTotal && !options.quietFileLog) {
        if (progress.totalBytes > 0) {
          progress.percent = Math.min(99.9, Number(((progress.copiedBytes / progress.totalBytes) * 100).toFixed(1)))
          if (smoothSpeed > 1024 && progress.totalBytes > progress.copiedBytes) {
            progress.etaSeconds = Math.round((progress.totalBytes - progress.copiedBytes) / smoothSpeed)
          } else {
            progress.etaSeconds = null
          }
        } else if (progress.totalFiles > 0) {
          progress.percent = Math.min(99.9, Number(((progress.copiedFiles / progress.totalFiles) * 100).toFixed(1)))
        }
      }

      this.emit()
    }, 250)

    proc.on('close', code => {
      clearInterval(uiTimer)
      if (stdoutRemainder.trim()) handleLine(stdoutRemainder)
      this.scanCancelled = true
      this.currentProc = null

      const elapsed = Math.max(0.1, (Date.now() - startTime) / 1000)
      progress.elapsedSeconds = elapsed
      progress.exitCode = code ?? 0
      progress.etaSeconds = 0

      if (this.userCancelled) {
        progress.status = 'cancelled'
      } else if (code !== null && code < 8) {
        // Robocopy exit codes 0-7 indicate success (bitflags for copied/extra/mismatched)
        progress.status = progress.failedFiles > 0 ? 'completed-with-errors' : 'completed'
        progress.percent = 100
        if (progress.copiedBytes > 0) {
          progress.speedBytesPerSec = Math.round(progress.copiedBytes / elapsed)
        }
        if (progress.copiedFiles > 0) {
          progress.filesPerSec = Math.round(progress.copiedFiles / elapsed)
        }
      } else {
        progress.status = progress.copiedFiles > 0 ? 'completed-with-errors' : 'error'
        if (progress.errors.length === 0) {
          progress.errors.push(`Robocopy exited with code ${code}`)
        }
      }

      this.emit()
      this.onFinished?.(options, this.getProgress()!)
    })

    proc.on('error', err => {
      clearInterval(uiTimer)
      this.scanCancelled = true
      this.currentProc = null
      progress.status = 'error'
      progress.errors.push(err.message)
      this.emit()
    })

    return jobId
  }

  private async scanSourceTotals(srcDir: string, excludeDirs: string[], progress: TransferProgress): Promise<void> {
    const ignoreSet = new Set(excludeDirs.map(d => d.trim().toLowerCase()).filter(Boolean))
    const stack: string[] = [resolve(srcDir)]
    let visitedDirs = 0

    try {
      while (stack.length > 0) {
        if (this.scanCancelled) return
        const dir = stack.pop()!
        visitedDirs++
        if (visitedDirs % 100 === 0) {
          await new Promise<void>(r => setImmediate(r))
        }
        let entries
        try {
          entries = await readdir(dir, { withFileTypes: true })
        } catch {
          continue
        }
        for (const e of entries) {
          if (this.scanCancelled) return
          if (e.isSymbolicLink()) continue
          if (e.isDirectory()) {
            if (ignoreSet.has(e.name.toLowerCase())) continue
            stack.push(join(dir, e.name))
          } else if (e.isFile()) {
            progress.totalFiles++
            try {
              const st = await lstat(join(dir, e.name))
              progress.totalBytes += st.size
            } catch {
              // ignore stat error
            }
          }
        }
      }
    } finally {
      progress.scanningTotal = false
    }
  }

  private emit(): void {
    if (this.currentProgress) {
      this.onProgress({ ...this.currentProgress, errors: [...this.currentProgress.errors] })
    }
  }
}
