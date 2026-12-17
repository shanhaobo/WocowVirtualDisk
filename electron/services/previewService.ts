import { cp, lstat, open, readdir } from 'node:fs/promises'
import { basename, extname, join } from 'node:path'
import type {
  BrowseEntry,
  BrowseResult,
  DiskEntry,
  FilePreviewContent,
  PreviewSourceMode,
} from '../../src/shared/types'
import type { HelperClient } from './helperClient'
import type { IndexDatabase } from './indexDb'

const TEXT_EXTENSIONS = new Set([
  '.txt', '.md', '.markdown', '.json', '.jsonc', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx',
  '.py', '.ps1', '.psm1', '.psd1', '.bat', '.cmd', '.sh', '.bash', '.zsh',
  '.yml', '.yaml', '.toml', '.ini', '.cfg', '.conf', '.env', '.properties',
  '.xml', '.html', '.htm', '.css', '.scss', '.less', '.svg', '.csv', '.tsv', '.log',
  '.c', '.cc', '.cpp', '.cxx', '.h', '.hh', '.hpp', '.cs', '.java', '.kt', '.go', '.rs',
  '.rb', '.php', '.lua', '.sql', '.gradle', '.cmake', '.dockerfile', '.gitignore',
  '.uproject', '.uplugin', '.uprojectdirs', '.usf', '.ush', '.hlsl', '.glsl',
])

const IMAGE_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml',
}

const MAX_TEXT_PREVIEW_BYTES = 512 * 1024
const MAX_IMAGE_PREVIEW_BYTES = 15 * 1024 * 1024

export function resolveLiveRoot(disk: DiskEntry): string | null {
  if (disk.primaryDriveLetter) {
    return `${disk.primaryDriveLetter}:\\`
  }
  if (disk.mountPaths.length > 0) {
    const p = disk.mountPaths[0]
    return p.endsWith('\\') ? p : `${p}\\`
  }
  if (disk.silentPreviewActive && disk.silentPreviewRoot) {
    const p = disk.silentPreviewRoot
    return p.endsWith('\\') ? p : `${p}\\`
  }
  if (disk.attached && disk.volumes.length > 0 && disk.volumes[0].guidPath) {
    const p = disk.volumes[0].guidPath
    return p.endsWith('\\') ? p : `${p}\\`
  }
  return null
}

function normalizeRel(relPath: string): string {
  return relPath.trim().replace(/\//g, '\\').replace(/^\\+/, '').replace(/\\+$/, '')
}

function assertSafeRelPath(relPath: string): string {
  const clean = normalizeRel(relPath)
  const parts = clean.split('\\').filter(Boolean)
  if (parts.some(p => p === '..')) {
    throw new Error('非法的相对路径')
  }
  return parts.join('\\')
}

export class PreviewService {
  constructor(
    private readonly indexDb: IndexDatabase,
    private readonly helperClient: HelperClient,
  ) {}

  async browse(disk: DiskEntry, relPath: string, mode: PreviewSourceMode): Promise<BrowseResult> {
    const cleanRel = assertSafeRelPath(relPath)

    if (mode === 'indexed') {
      const res = this.indexDb.browse(disk.id, cleanRel)
      return {
        diskId: disk.id,
        mode: 'indexed',
        currentPath: cleanRel,
        parentTotalBytes: res.parentTotalBytes,
        entries: res.entries,
        lastIndexedAt: res.lastIndexedAt,
      }
    }

    const root = resolveLiveRoot(disk)
    if (!root) {
      throw new Error('磁盘当前未挂载，无法实时浏览；可切换到「离线索引」或开启「静默只读预览」')
    }

    const entries = await this.listDirLive(root, cleanRel)
    // Enrich directory sizes from SQLite index when available
    const cachedDirSizes = this.indexDb.getFolderSizeMap(disk.id, cleanRel)
    let parentTotalBytes = 0
    for (const e of entries) {
      if (e.isDir && e.sizeBytes === 0) {
        const cached = cachedDirSizes.get(e.name.toLowerCase())
        if (cached) e.sizeBytes = cached
      }
      parentTotalBytes += e.sizeBytes
    }

    entries.sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1
      if (b.sizeBytes !== a.sizeBytes) return b.sizeBytes - a.sizeBytes
      return a.name.localeCompare(b.name, 'zh-CN')
    })

    return {
      diskId: disk.id,
      mode: 'live',
      currentPath: cleanRel,
      parentTotalBytes,
      entries,
      rootPath: root,
    }
  }

  private async listDirLive(rootPath: string, relPath: string): Promise<BrowseEntry[]> {
    const targetDir = relPath ? join(rootPath, relPath) : rootPath
    try {
      const dirents = await readdir(targetDir, { withFileTypes: true })
      const out: BrowseEntry[] = []
      for (const d of dirents) {
        const full = join(targetDir, d.name)
        const childRel = relPath ? `${relPath}\\${d.name}` : d.name
        const isDir = d.isDirectory()
        let sizeBytes = 0
        let mtimeMs = 0
        try {
          const st = await lstat(full)
          sizeBytes = isDir ? 0 : st.size
          mtimeMs = Math.round(st.mtimeMs)
        } catch {
          // ignore inaccessible metadata
        }
        out.push({
          relPath: childRel,
          parentPath: relPath,
          name: d.name,
          isDir,
          sizeBytes,
          mtimeMs,
          ext: isDir ? '' : extname(d.name).toLowerCase(),
        })
      }
      return out
    } catch {
      // Fallback via elevated helper (needed when normal user cannot read \\?\Volume{GUID}\ directly)
      const res = await this.helperClient.invoke<{ entries: BrowseEntry[] }>(
        'fsListDir',
        { rootPath, relPath },
        { requiresElevation: false, timeoutMs: 30_000 },
      )
      return res.entries ?? []
    }
  }

  async readFilePreview(disk: DiskEntry, relPath: string): Promise<FilePreviewContent> {
    const cleanRel = assertSafeRelPath(relPath)
    const name = basename(cleanRel)
    const ext = extname(name).toLowerCase()
    const root = resolveLiveRoot(disk)
    const canOpenNative = Boolean(disk.primaryDriveLetter || disk.mountPaths.length > 0)

    if (!root) {
      return {
        kind: 'unavailable',
        name,
        relPath: cleanRel,
        sizeBytes: 0,
        mtimeMs: 0,
        ext,
        message: '磁盘当前处于离线索引模式。点击上方「静默只读预览」或挂载磁盘后，即可内嵌查看内容或拷出文件。',
        canOpenNative: false,
        canCopyOut: false,
      }
    }

    const mime = IMAGE_MIME[ext]
    const isTextLike = TEXT_EXTENSIONS.has(ext) || !ext || name.toLowerCase() === 'dockerfile' || name.toLowerCase() === 'makefile'
    const maxBytes = mime ? MAX_IMAGE_PREVIEW_BYTES : MAX_TEXT_PREVIEW_BYTES

    const raw = await this.readBytesLive(root, cleanRel, maxBytes)
    if (mime) {
      if (raw.sizeBytes > MAX_IMAGE_PREVIEW_BYTES) {
        return {
          kind: 'too-large',
          name,
          relPath: cleanRel,
          sizeBytes: raw.sizeBytes,
          mtimeMs: raw.mtimeMs,
          ext,
          mimeType: mime,
          message: '图片超过 15 MB 预览上限，请使用「一键拷出」或系统程序查看。',
          canOpenNative,
          canCopyOut: true,
        }
      }
      return {
        kind: 'image',
        name,
        relPath: cleanRel,
        sizeBytes: raw.sizeBytes,
        mtimeMs: raw.mtimeMs,
        ext,
        mimeType: mime,
        dataUrl: `data:${mime};base64,${raw.buffer.toString('base64')}`,
        canOpenNative,
        canCopyOut: true,
      }
    }

    const looksBinary = detectBinary(raw.buffer)
    if (!isTextLike && looksBinary) {
      return {
        kind: 'binary',
        name,
        relPath: cleanRel,
        sizeBytes: raw.sizeBytes,
        mtimeMs: raw.mtimeMs,
        ext,
        message: '二进制文件不支持直接文本预览，你可以一键拷出到本地目录或使用系统程序打开。',
        canOpenNative,
        canCopyOut: true,
      }
    }

    if (looksBinary) {
      return {
        kind: 'binary',
        name,
        relPath: cleanRel,
        sizeBytes: raw.sizeBytes,
        mtimeMs: raw.mtimeMs,
        ext,
        message: '文件内容包含二进制数据，建议使用「一键拷出」或系统程序查看。',
        canOpenNative,
        canCopyOut: true,
      }
    }

    return {
      kind: 'text',
      name,
      relPath: cleanRel,
      sizeBytes: raw.sizeBytes,
      mtimeMs: raw.mtimeMs,
      ext,
      text: raw.buffer.toString('utf8').replace(/^\uFEFF/, ''),
      truncated: raw.truncated,
      canOpenNative,
      canCopyOut: true,
    }
  }

  private async readBytesLive(
    rootPath: string,
    relPath: string,
    maxBytes: number,
  ): Promise<{ buffer: Buffer; sizeBytes: number; mtimeMs: number; truncated: boolean }> {
    const full = join(rootPath, relPath)
    try {
      const st = await lstat(full)
      const toRead = Math.min(st.size, maxBytes)
      const buf = Buffer.alloc(toRead)
      const fh = await open(full, 'r')
      try {
        const { bytesRead } = await fh.read(buf, 0, toRead, 0)
        return {
          buffer: bytesRead < toRead ? buf.subarray(0, bytesRead) : buf,
          sizeBytes: st.size,
          mtimeMs: Math.round(st.mtimeMs),
          truncated: st.size > maxBytes,
        }
      } finally {
        await fh.close()
      }
    } catch {
      const res = await this.helperClient.invoke<{
        base64: string
        sizeBytes: number
        truncated: boolean
        mtimeMs: number
      }>('fsReadFile', { rootPath, relPath, maxBytes }, { requiresElevation: false, timeoutMs: 30_000 })
      return {
        buffer: Buffer.from(res.base64 || '', 'base64'),
        sizeBytes: res.sizeBytes,
        mtimeMs: res.mtimeMs,
        truncated: res.truncated,
      }
    }
  }

  async copyOut(disk: DiskEntry, relPath: string, destPath: string): Promise<string> {
    const cleanRel = assertSafeRelPath(relPath)
    const root = resolveLiveRoot(disk)
    if (!root) {
      throw new Error('请先挂载磁盘或开启「静默只读预览」再拷出文件')
    }
    const src = join(root, cleanRel)
    try {
      await cp(src, destPath, { recursive: true, force: true })
      return destPath
    } catch {
      await this.helperClient.invoke(
        'fsCopyOut',
        { rootPath: root, relPath: cleanRel, destPath },
        { requiresElevation: false, timeoutMs: 300_000 },
      )
      return destPath
    }
  }
}

function detectBinary(buf: Buffer): boolean {
  const len = Math.min(buf.length, 4096)
  let suspicious = 0
  for (let i = 0; i < len; i++) {
    const b = buf[i]
    if (b === 0) return true
    if (b < 7 || (b > 14 && b < 32)) suspicious++
  }
  return len > 0 && suspicious / len > 0.2
}
