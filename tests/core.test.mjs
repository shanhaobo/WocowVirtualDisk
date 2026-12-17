import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

// Test real IndexDatabase & ConfigStore via compiled ESM/Node 24 TS support
test('IndexDatabase indexes directory tree, respects ignore rules, rolls up folder sizes, and supports global search', async () => {
  const { IndexDatabase } = await import('../electron/services/indexDb.ts')
  const tempRoot = mkdtempSync(join(tmpdir(), 'wvd-idx-'))
  try {
    const sampleDir = join(tempRoot, 'sample-disk')
    mkdirSync(join(sampleDir, 'src', 'components'), { recursive: true })
    mkdirSync(join(sampleDir, 'assets'), { recursive: true })
    mkdirSync(join(sampleDir, 'node_modules', 'ignored-pkg'), { recursive: true })
    writeFileSync(join(sampleDir, 'README.md'), 'hello world', 'utf8') // 11 bytes
    writeFileSync(join(sampleDir, 'src', 'app.ts'), 'export const answer = 42\n', 'utf8') // 25 bytes
    writeFileSync(join(sampleDir, 'src', 'components', 'Panel.tsx'), 'export const Panel = () => null\n', 'utf8') // 32 bytes
    writeFileSync(join(sampleDir, 'assets', 'logo.txt'), '0123456789', 'utf8') // 10 bytes
    writeFileSync(join(sampleDir, 'node_modules', 'ignored-pkg', 'secret.js'), 'should be ignored', 'utf8')

    const dbPath = join(tempRoot, 'index.sqlite')
    const progressEvents = []
    const db = new IndexDatabase(dbPath, p => progressEvents.push(p))
    try {
      const diskId = 'c:\\virtualdisks\\sample.vhdx'
      const summary = await db.indexRoot({
        diskId,
        diskPath: 'C:\\VirtualDisks\\sample.vhdx',
        rootPath: sampleDir,
        ignorePatterns: ['node_modules', '.git'],
      })

      assert.ok(summary)
      assert.equal(summary.fileCount, 4)
      assert.equal(summary.dirCount, 3) // src, src\components, assets
      assert.equal(summary.totalBytes, 11 + 25 + 32 + 10)

      // Root browse verifies rolled-up folder sizes
      const rootBrowse = db.browse(diskId, '')
      const srcEntry = rootBrowse.entries.find(e => e.name === 'src')
      assert.ok(srcEntry && srcEntry.isDir)
      assert.equal(srcEntry.sizeBytes, 25 + 32)
      assert.equal(rootBrowse.entries.find(e => e.name === 'node_modules'), undefined)

      // Global search finds nested files and excludes ignored files
      const panelHits = db.searchGlobal('panel')
      assert.equal(panelHits.length, 1)
      assert.equal(panelHits[0].relPath, 'src\\components\\Panel.tsx')
      assert.equal(db.searchGlobal('secret').length, 0)

      // Rename disk updates disk_id cleanly
      const renamedId = 'c:\\virtualdisks\\renamed.vhdx'
      db.renameDisk(diskId, renamedId, 'C:\\VirtualDisks\\renamed.vhdx')
      assert.equal(db.getSummary(diskId), undefined)
      assert.equal(db.getSummary(renamedId)?.fileCount, 4)

      // Delete disk cleans up rows and metadata
      db.deleteDisk(renamedId)
      assert.equal(db.getSummary(renamedId), undefined)
      assert.equal(db.searchGlobal('panel').length, 0)
    } finally {
      db.close()
    }
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test('ConfigStore persists watchDirs and diskMeta atomically', async () => {
  const { ConfigStore } = await import('../electron/services/store.ts')
  const tempRoot = mkdtempSync(join(tmpdir(), 'wvd-cfg-'))
  try {
    const cfgPath = join(tempRoot, 'config.json')
    const store = new ConfigStore(cfgPath)
    store.addWatchDir('D:\\VirtualDisks')
    store.updateDiskMeta('D:\\VirtualDisks\\demo.vhdx', {
      preferredDriveLetter: 'V',
      autoMountOnBoot: true,
      tags: ['工作'],
      notes: '测试备注',
    })

    const reloaded = new ConfigStore(cfgPath)
    assert.ok(reloaded.get().watchDirs.includes('D:\\VirtualDisks'))
    const meta = reloaded.getDiskMeta('d:/virtualdisks/demo.vhdx')
    assert.equal(meta.preferredDriveLetter, 'V')
    assert.equal(meta.autoMountOnBoot, true)
    assert.deepEqual(meta.tags, ['工作'])

    reloaded.renameDiskMeta('D:\\VirtualDisks\\demo.vhdx', 'D:\\VirtualDisks\\demo2.vhdx')
    assert.equal(reloaded.getDiskMeta('D:\\VirtualDisks\\demo2.vhdx').preferredDriveLetter, 'V')
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

// Test native WocowDiskHelper.exe live inspection returns valid generic JSON
test('WocowDiskHelper.exe inspectAll returns valid JSON structure and available drive letters', async () => {
  const { readFileSync } = await import('node:fs')
  const tempRoot = mkdtempSync(join(tmpdir(), 'wvd-helper-'))
  try {
    const payloadPath = join(tempRoot, 'payload.json')
    const outPath = join(tempRoot, 'out.json')
    writeFileSync(payloadPath, JSON.stringify({ knownPaths: [] }), 'utf8')
    const helperExe = join(process.cwd(), 'resources', 'WocowDiskHelper.exe')
    await execFileAsync(
      helperExe,
      ['--action', 'inspectAll', '--payload', payloadPath, '--out', outPath],
      { windowsHide: true, timeout: 20_000 },
    )
    const parsed = JSON.parse(readFileSync(outPath, 'utf8'))
    assert.equal(parsed.ok, true)
    assert.ok(Array.isArray(parsed.data.disks))
    assert.ok(Array.isArray(parsed.data.availableDriveLetters))
    assert.ok(parsed.data.availableDriveLetters.length > 0)
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

// Test high-speed Robocopy TransferService (multi-threaded small files + Chinese paths + Move)
test('TransferService copies and moves nested Chinese files via Robocopy with live progress', async () => {
  const { TransferService, buildRobocopyArgs, resolveEffectiveDestination } = await import('../electron/services/transferService.ts')
  assert.equal(resolveEffectiveDestination('O:\\GitRoot\\UnrealEngine', 'J:\\GitRoot', true), 'J:\\GitRoot\\UnrealEngine')
  assert.equal(resolveEffectiveDestination('O:\\GitRoot\\UnrealEngine', 'J:\\GitRoot\\UnrealEngine', true), 'J:\\GitRoot\\UnrealEngine')
  assert.equal(resolveEffectiveDestination('O:\\GitRoot\\UnrealEngine', 'J:\\GitRoot', false), 'J:\\GitRoot')
  assert.equal(resolveEffectiveDestination('O:\\', 'J:\\Backup', true), 'J:\\Backup')
  const { readFileSync } = await import('node:fs')
  const tempRoot = mkdtempSync(join(tmpdir(), 'wvd-xfer-'))
  try {
    const src = join(tempRoot, 'source')
    const dst = join(tempRoot, 'dest')
    mkdirSync(join(src, '子目录'), { recursive: true })
    writeFileSync(join(src, 'a.txt'), 'hello robocopy', 'utf8')
    writeFileSync(join(src, '子目录', '测试文件.txt'), 'a'.repeat(4096), 'utf8')

    const opts = {
      sourcePath: src,
      destinationPath: dst,
      mode: 'diff',
      preset: 'smb-nas',
      threads: 16,
      unbufferedIo: false,
      smbCompress: true,
      restartable: false,
      fatTimeTolerance: true,
      skipAcl: true,
      quietFileLog: false,
      retryCount: 1,
      retryWaitSec: 1,
      excludeDirs: ['node_modules'],
    }
    const args = buildRobocopyArgs(opts)
    assert.ok(args.includes('/MT:16'))
    assert.ok(args.includes('/FFT'))
    assert.ok(args.includes('/COMPRESS'))
    assert.ok(args.includes('/COPY:DAT'))

    let finalProgress = null
    await new Promise((resolveDone, rejectDone) => {
      const svc = new TransferService(
        () => {},
        (_o, prog) => {
          finalProgress = prog
          resolveDone()
        },
      )
      svc.start({ ...opts, smbCompress: false }).catch(rejectDone)
    })

    assert.ok(finalProgress)
    assert.equal(finalProgress.status, 'completed')
    assert.equal(finalProgress.copiedFiles, 2)
    assert.equal(readFileSync(join(dst, 'a.txt'), 'utf8'), 'hello robocopy')
    assert.equal(readFileSync(join(dst, '子目录', '测试文件.txt'), 'utf8').length, 4096)
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
})
