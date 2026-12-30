// Both published bundles must find Electron's default state directory in the
// main process. The unit tests run the TypeScript source as ES modules, so only
// this check sees how esbuild rewrote module resolution in the CommonJS bundle.
// Run from the Makefile's `package` target, after the build.
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const loaders = {
  'index.cjs': "const sdk = require('./index.cjs')",
  'index.mjs': "import * as sdk from './index.mjs'",
}

const work = mkdtempSync(join(tmpdir(), 'jelto-bundles-'))
try {
  const electron = join(work, 'node_modules', 'electron')
  mkdirSync(electron, { recursive: true })
  writeFileSync(join(electron, 'index.js'), "module.exports = { app: { getPath: () => '/user-data' } }\n")

  for (const [bundle, load] of Object.entries(loaders)) {
    copyFileSync(join('dist', bundle), join(work, bundle))
    const entry = join(work, `main${bundle.slice('index'.length)}`)
    const print = 'process.stdout.write(String(sdk.defaultStateDir({})))'
    writeFileSync(entry, [load, "process.type = 'browser'", print, ''].join('\n'))
    const directory = execFileSync(process.execPath, [entry], { encoding: 'utf8' })
    if (directory !== '/user-data/jelto') {
      console.error(`package: dist/${bundle} resolves the state directory to ${directory}, so the SDK would stay inactive`)
      process.exitCode = 1
    }
  }
} finally {
  rmSync(work, { recursive: true, force: true })
}

if (!process.exitCode) console.log('package: both bundles resolve the Electron state directory')
