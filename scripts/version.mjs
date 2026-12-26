import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const pkgPath = path.join(rootDir, 'package.json')
const lockPath = path.join(rootDir, 'package-lock.json')
const tauriConfPath = path.join(rootDir, 'src-tauri', 'tauri.conf.json')
const cargoTomlPath = path.join(rootDir, 'src-tauri', 'Cargo.toml')
const readmePath = path.join(rootDir, 'README.md')

function parseVersion(ver) {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(ver).trim())
  if (!m) {
    throw new Error(`Invalid Major.Minor.Build version: "${ver}"`)
  }
  return [Number(m[1]), Number(m[2]), Number(m[3])]
}

function readCurrentVersion() {
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
  parseVersion(pkg.version)
  return pkg.version
}

function applyVersion(nextVersion) {
  parseVersion(nextVersion)

  // 1. package.json
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
  pkg.version = nextVersion
  fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8')

  // 2. package-lock.json
  if (fs.existsSync(lockPath)) {
    const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'))
    lock.version = nextVersion
    if (lock.packages && lock.packages['']) {
      lock.packages[''].version = nextVersion
    }
    fs.writeFileSync(lockPath, JSON.stringify(lock, null, 2) + '\n', 'utf8')
  }

  // 3. src-tauri/tauri.conf.json
  const tauriConf = JSON.parse(fs.readFileSync(tauriConfPath, 'utf8'))
  tauriConf.version = nextVersion
  fs.writeFileSync(tauriConfPath, JSON.stringify(tauriConf, null, 2) + '\n', 'utf8')

  // 4. src-tauri/Cargo.toml ([package] version)
  const cargoRaw = fs.readFileSync(cargoTomlPath, 'utf8')
  const cargoUpdated = cargoRaw.replace(
    /(\[package\][\s\S]*?\nversion\s*=\s*")(\d+\.\d+\.\d+)(")/,
    `$1${nextVersion}$3`,
  )
  fs.writeFileSync(cargoTomlPath, cargoUpdated, 'utf8')

  // 5. README.md release filename example
  if (fs.existsSync(readmePath)) {
    const readmeRaw = fs.readFileSync(readmePath, 'utf8')
    const readmeUpdated = readmeRaw.replace(
      /WocowVirtualDisk-\d+\.\d+\.\d+-x64\.exe/g,
      `WocowVirtualDisk-${nextVersion}-x64.exe`,
    )
    if (readmeUpdated !== readmeRaw) {
      fs.writeFileSync(readmePath, readmeUpdated, 'utf8')
    }
  }
}

const args = process.argv.slice(2)
const cmd = args[0] || 'get'
const ifLocal = args.includes('--if-local')

if (cmd === 'get') {
  console.log(readCurrentVersion())
  process.exit(0)
}

if (
  ifLocal &&
  (process.env.CI === 'true' ||
    process.env.GITHUB_ACTIONS === 'true' ||
    process.env.WVD_NO_BUMP === '1')
) {
  console.log(`[version] CI / no-bump mode detected, keeping v${readCurrentVersion()}`)
  process.exit(0)
}

const current = readCurrentVersion()
const [major, minor, build] = parseVersion(current)
let target

switch (cmd) {
  case 'build':
  case 'patch':
  case 'fix': {
    target = `${major}.${minor}.${build + 1}`
    break
  }
  case 'minor':
  case 'feature': {
    target = `${major}.${minor + 1}.0`
    break
  }
  case 'major': {
    const explicitMajor = args[1]
    if (!explicitMajor || !/^\d+$/.test(explicitMajor)) {
      throw new Error('Major version is user-controlled: pass explicit major number, e.g. `node scripts/version.mjs major 3`')
    }
    target = `${Number(explicitMajor)}.0.0`
    break
  }
  case 'set': {
    if (!args[1]) {
      throw new Error('Usage: node scripts/version.mjs set <Major.Minor.Build>')
    }
    parseVersion(args[1])
    target = args[1].trim()
    break
  }
  default:
    throw new Error(`Unknown version command: ${cmd}`)
}

applyVersion(target)
console.log(`[version] ${current} -> ${target}`)
