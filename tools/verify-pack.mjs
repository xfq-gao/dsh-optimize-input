// Verify the npm pack tarball before publishing.
// Usage: node tools/verify-pack.mjs [path/to.tgz] [--write-sums]
// Checks: required files present, no dev files leaked, package.json entry points
// resolve, host half imports cleanly, client half stays a classic-script bundle,
// every lib/*.js parses. Prints the sha256 and optionally writes SHA256SUMS.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
const argv = process.argv.slice(2)
const writeSums = argv.includes('--write-sums')
const tgzArg = argv.find((arg) => !arg.startsWith('--'))
const defaultName = `${pkg.name.replace(/^@/, '').replace(/\//g, '-')}-${pkg.version}.tgz`
const tgz = path.resolve(root, tgzArg ?? defaultName)

if (!fs.existsSync(tgz)) {
  console.error(`verify-pack: tarball not found: ${tgz}\nRun "npm pack" first or pass the tgz path.`)
  process.exit(1)
}

const required = [
  'package.json',
  'README.md',
  'LICENSE',
  'cordis.patch.yml',
  'icon.svg',
  'docs/DETAIL.md',
  'locale/zh.json',
  'locale/en.json',
  'lib/index.js',
  'lib/client.js',
  'lib/diff.js',
  'lib/store.js',
  'lib/strategies.js',
]
const forbiddenPrefixes = ['src/', 'test/', 'tools/', 'node_modules/', '.github/', '.test-host-tmp/', '.git/', '.vscode/']
const forbiddenSuffixes = ['.ts', '.tgz', '.map']
const forbiddenNames = ['tsconfig.json', 'package-lock.json', '.gitignore', '.gitattributes']

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-optimize-input-pack-'))
const errors = []
const warnings = []
let checksum = ''

function listFiles(dir, prefix = '') {
  const out = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) out.push(...listFiles(path.join(dir, entry.name), rel))
    else out.push(rel)
  }
  return out
}

try {
  // Run tar from the tarball's directory with a bare filename: GNU tar on Windows
  // treats a drive letter in an absolute path as a remote host and fails.
  execFileSync('tar', ['-xzf', path.basename(tgz), '-C', tmp], { cwd: path.dirname(tgz), stdio: 'pipe' })
  const pkgDir = path.join(tmp, 'package')
  if (!fs.existsSync(pkgDir)) {
    console.error('verify-pack: tarball has no package/ directory')
    process.exit(1)
  }
  const files = listFiles(pkgDir)
  const fileSet = new Set(files)

  // 1. required files
  for (const file of required) {
    if (!fileSet.has(file)) errors.push(`missing required file: ${file}`)
  }

  // 2. no dev files leaked
  for (const file of files) {
    if (forbiddenPrefixes.some((p) => file.startsWith(p))) errors.push(`dev file leaked into tarball: ${file}`)
    if (forbiddenSuffixes.some((s) => file.endsWith(s))) errors.push(`dev file leaked into tarball: ${file}`)
    if (forbiddenNames.includes(file)) errors.push(`dev file leaked into tarball: ${file}`)
  }

  // 3. package.json entry points resolve inside the tarball
  const packedPkg = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'))
  if (packedPkg.name !== pkg.name || packedPkg.version !== pkg.version) {
    errors.push(`packed name/version ${packedPkg.name}@${packedPkg.version} != source ${pkg.name}@${pkg.version}`)
  }
  const entryPoints = [packedPkg.main, packedPkg.dsh?.bundle?.patch, ...Object.values(packedPkg.exports ?? {})]
  for (const entry of entryPoints) {
    if (typeof entry !== 'string' || entry.includes('*')) continue
    const rel = entry.replace(/^\.\//, '')
    if (!fileSet.has(rel)) errors.push(`entry point does not exist in tarball: ${entry}`)
  }
  for (const entry of packedPkg.files ?? []) {
    const present = fileSet.has(entry) || files.some((file) => file.startsWith(`${entry}/`))
    if (!present) errors.push(`files entry missing from tarball: ${entry}`)
  }

  // 4. every lib/*.js parses (node --check) and the client half stays classic-script shaped
  for (const file of files.filter((f) => f.startsWith('lib/') && f.endsWith('.js'))) {
    try {
      execFileSync(process.execPath, ['--check', path.join(pkgDir, file)], { stdio: 'pipe' })
    } catch (error) {
      errors.push(`syntax check failed for ${file}: ${String(error.stderr ?? error.message).split('\n')[0]}`)
    }
  }
  const clientPath = path.join(pkgDir, 'lib', 'client.js')
  if (fileSet.has('lib/client.js')) {
    const clientText = fs.readFileSync(clientPath, 'utf8')
    if (/^\s*(import|export)\s/m.test(clientText)) errors.push('lib/client.js contains static import/export statements')
    if (!clientText.includes('win.__ModuleLoader__') || !clientText.includes('loader.load({')) {
      errors.push('lib/client.js is missing the ModuleLoader registration')
    }
    if (!clientText.includes(`'${pkg.name}'`)) errors.push('lib/client.js does not reference the package name')
  }

  // 5. host half imports without a DSH runtime (only node builtins + local modules)
  if (fileSet.has('lib/index.js')) {
    try {
      const mod = await import(pathToFileURL(path.join(pkgDir, 'lib', 'index.js')).href)
      if (mod.name !== pkg.name) errors.push(`host export name mismatch: ${mod.name}`)
      if (typeof mod.apply !== 'function') errors.push('host entry does not export apply()')
      if (!Array.isArray(mod.inject)) errors.push('host entry does not export inject[]')
    } catch (error) {
      errors.push(`host import failed: ${error.message}`)
    }
  }

  // 6. checksum
  checksum = crypto.createHash('sha256').update(fs.readFileSync(tgz)).digest('hex')
  if (writeSums) {
    fs.writeFileSync(path.join(root, 'SHA256SUMS'), `${checksum}  ${path.basename(tgz)}\n`, 'utf8')
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true })
}

if (warnings.length) for (const w of warnings) console.warn(`warn: ${w}`)
if (errors.length) {
  for (const e of errors) console.error(`FAIL: ${e}`)
  console.error(`verify-pack: ${errors.length} error(s) in ${path.basename(tgz)}`)
  process.exit(1)
}
console.log(`verify-pack: OK  ${path.basename(tgz)}`)
console.log(`  files: ${required.length} required + extras checked, no dev files leaked`)
console.log(`  sha256: ${checksum}`)
if (writeSums) console.log(`  wrote: SHA256SUMS`)
