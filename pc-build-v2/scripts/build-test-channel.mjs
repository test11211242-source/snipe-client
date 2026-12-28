// Builds "CR Tools V2 Test": the same program with its own app id, data folder and update
// address. It never sees the real update channel, and the real program never sees its one.
import { spawnSync } from 'node:child_process'
import { copyFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'

import { CHANNELS, testOrigin } from './update-channels.mjs'

const root = resolve(import.meta.dirname, '..')
const { values } = parseArgs({
  options: {
    version: { type: 'string' },
    origin: { type: 'string', default: new URL(CHANNELS.test).origin },
    // A local rehearsal signs with a throw-away key instead of the production one.
    'public-key': { type: 'string' },
  },
})
const version = values.version ?? ''
if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version))
  throw new Error('--version must be strict x.y.z semver')
const origin = testOrigin(values.origin)
if (values['public-key'] !== undefined && origin === new URL(CHANNELS.test).origin)
  throw new Error('Only a local rehearsal may use another public key')

function run(script, args) {
  const result = spawnSync(process.execPath, [resolve(root, script), ...args], {
    cwd: root,
    env: { ...process.env, CR_TOOLS_TEST_UPDATES_ORIGIN: origin },
    stdio: 'inherit',
  })
  if (result.status !== 0) throw new Error(`${script} failed`)
}

const builder = 'node_modules/electron-builder/cli.js'
const options = [
  '--win',
  '--x64',
  '--publish',
  'never',
  '-c.appId=com.snipe.client.v2.test',
  '-c.productName=CR Tools V2 Test',
  '-c.win.executableName=CR Tools V2 Test',
  '-c.nsis.shortcutName=CR Tools V2 Test',
  '-c.directories.output=release-test',
  `-c.extraMetadata.version=${version}`,
]
run('scripts/build-app.mjs', [])
run('scripts/verify-preload-bundles.mjs', [])
run(builder, ['--dir', ...options])
const resources = resolve(root, 'release-test/win-unpacked/resources')
writeFileSync(
  resolve(resources, 'app-version.json'),
  JSON.stringify({ version }, null, 2) + '\n',
)
if (values['public-key'] !== undefined)
  copyFileSync(resolve(values['public-key']), resolve(resources, 'update-public-key.pem'))
run(builder, ['--prepackaged', resolve(root, 'release-test/win-unpacked'), ...options])
