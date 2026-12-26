// Link this plugin into a DSH profile manifest (local development helper).
// Usage: node tools/register-profile.mjs <profile-dir> [--unregister] [--spec <spec>]
//   <profile-dir>  e.g. $DSH_HOME/profiles/desktop
//   --spec <spec>  dependency spec written to the profile (default: link:<this repo>)
//   --unregister   remove the dependency and bundle entry instead
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
const NAME = pkg.name

const argv = process.argv.slice(2)
const unregister = argv.includes('--unregister')
const specIndex = argv.indexOf('--spec')
let spec = 'link:' + root.replace(/\\/g, '/')
if (specIndex >= 0) {
  spec = argv[specIndex + 1]
  if (!spec || spec.startsWith('--')) {
    console.error('--spec requires a value')
    process.exit(2)
  }
}
const dir = argv.find((arg, index) => !arg.startsWith('--') && index !== specIndex + 1)
if (!dir) {
  console.error('Usage: node tools/register-profile.mjs <profile-dir> [--unregister] [--spec <spec>]')
  process.exit(2)
}

const file = path.join(dir, 'package.json')
const profile = JSON.parse(fs.readFileSync(file, 'utf8'))
profile.dependencies ??= {}
profile.dsh ??= {}
profile.dsh.profile ??= {}
profile.dsh.profile.bundles ??= []
if (unregister) {
  delete profile.dependencies[NAME]
  profile.dsh.profile.bundles = profile.dsh.profile.bundles.filter((x) => x !== NAME)
} else {
  profile.dependencies[NAME] = spec
  if (!profile.dsh.profile.bundles.includes(NAME)) profile.dsh.profile.bundles.push(NAME)
}
fs.writeFileSync(file, JSON.stringify(profile, null, 2) + '\n', 'utf8')
console.log(JSON.stringify({
  file,
  dependency: profile.dependencies[NAME] ?? null,
  bundles: profile.dsh.profile.bundles.slice(-3),
}, null, 2))
