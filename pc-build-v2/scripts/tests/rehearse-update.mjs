// Rehearses a publication on this Windows PC without GitHub and without any real server:
// receipt check, signing, delivery by the workflow's own scripts, an anonymous download, then
// the installed "CR Tools V2 Test" finds the new version, installs it and keeps its settings.
//
//   node scripts/tests/rehearse-update.mjs --from <old.exe> --to <new.exe> --public-key <pem>
//
// Both installers come from scripts/build-test-channel.mjs with --origin http://127.0.0.1
// and that public key. CR_TOOLS_V2_UPDATE_PRIVATE_KEY_B64 holds the matching throw-away key.
import { spawn, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'

import { _electron as electron } from '@playwright/test'

import { LOCAL_ORIGIN } from '../update-channels.mjs'

const PORT = 80
const ORIGIN = LOCAL_ORIGIN
const PREFIX = '/downloads/v2-test/'
const APP = 'CR Tools V2 Test'
const root = resolve(import.meta.dirname, '../..')
const bash = 'C:/Program Files/Git/bin/bash.exe'
const { values } = parseArgs({
  options: {
    from: { type: 'string' },
    to: { type: 'string' },
    'public-key': { type: 'string' },
    python: { type: 'string', default: 'python' },
  },
})
const versionOf = (path) => /_(\d+\.\d+\.\d+)\.exe$/.exec(path)?.[1]
const posix = (path) =>
  path
    .replaceAll('\\', '/')
    .replace(/^([A-Za-z]):/, (_, drive) => `/${drive.toLowerCase()}`)
const step = (text) => console.log(`OK ${text}`)
const pause = (milliseconds) => new Promise((done) => setTimeout(done, milliseconds))

const userData = join(process.env.APPDATA, APP)
if (existsSync(userData)) throw new Error(`${userData} already exists; remove it first`)
const work = await mkdtemp(join(tmpdir(), 'cr-tools-rehearsal-'))
const host = join(work, 'server')
const served = join(host, 'var/lib/crtools-updates')
const installDirectory = join(work, 'installed with spaces')
const requests = []
let application

// The gateway serves exactly these two kinds of files; everything else is 404.
const server = createServer((request, response) => {
  requests.push({ url: request.url, authorization: request.headers.authorization })
  const file = join(served, request.url ?? '')
  if (
    !/^\/downloads\/v2-test\/(manifest\.json|CR_Tools_V2_Setup_\d+\.\d+\.\d+\.exe)$/.test(
      request.url ?? '',
    ) ||
    !existsSync(file)
  ) {
    response.writeHead(404).end()
    return
  }
  response.writeHead(200, { 'content-length': statSync(file).size })
  createReadStream(file).pipe(response)
})

function run(command, args, env = {}) {
  return new Promise((done, fail) => {
    const child = spawn(command, args, {
      cwd: root,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let output = ''
    child.stdout.on('data', (chunk) => (output += chunk))
    child.stderr.on('data', (chunk) => (output += chunk))
    child.on('error', fail)
    child.on('close', (code) =>
      code === 0
        ? done(output.trim())
        : fail(new Error(`${basename(command)} ${args[0]} failed (${code}):\n${output}`)),
    )
  })
}

// ssh and scp act on a local folder; flock and python3 stand in for the Linux ones.
async function writeStubs() {
  const stubs = join(work, 'stubs')
  await mkdir(stubs, { recursive: true })
  const python = posix(resolve(values.python))
  const local = `"\${last//\\/var\\/lib/${posix(host).replaceAll('/', '\\/')}\\/var\\/lib}"`
  const files = {
    ssh: `for last; do :; done\nexec bash -c ${local}\n`,
    scp: `for last; do :; done\nsource="\${@: -2:1}"\nlast="\${last#*:}"\nexec cp -- "$source" ${local}\n`,
    flock: 'exit 0\n',
    python3: `exec ${values.python === 'python' ? 'python' : `"${python}"`} "$@" | tr -d '\\r'\nexit "\${PIPESTATUS[0]}"\n`,
    // The real scripts demand HTTPS; this server is plain HTTP on the loopback.
    curl: 'args=()\nfor a; do [[ "$a" == --proto || "$a" == "=https" || "$a" == --tlsv1.2 ]] || { [[ "$a" == /* ]] && a="$(cygpath -m "$a")"; args+=("$a"); }; done\nexec /c/Windows/System32/curl.exe "${args[@]}"\n',
  }
  files.python3 = files.python3.replace('exec ', '')
  for (const [name, body] of Object.entries(files))
    await writeFile(join(stubs, name), `#!/usr/bin/env bash\n${body}`)
  return stubs
}

async function publish(installer, bootstrap, stubs) {
  const version = versionOf(installer)
  const id = randomUUID()
  const sha = '0'.repeat(40)
  const tag = `local-windows-${version}-${id}`
  const input = join(work, `input-${version}`)
  await mkdir(join(input, 'signed'), { recursive: true })
  const name = basename(installer)
  await copyFile(installer, join(input, name))
  await copyFile(
    join(root, 'resources/runtime-integrity.json'),
    join(input, 'runtime-integrity.json'),
  )
  const hash = (path) => createHash('sha512').update(readFileSync(path)).digest('hex')
  const receipt = {
    schemaVersion: 1,
    mode: 'channel-test',
    platform: 'win32',
    version,
    sourceSha: sha,
    correlationId: id,
    checks: ['build:test-channel'],
    builtAt: new Date().toISOString(),
    artifact: { fileName: name, size: statSync(installer).size, sha512: hash(installer) },
    runtimeSha512: hash(join(input, 'runtime-integrity.json')),
  }
  await writeFile(join(input, 'local-build.json'), JSON.stringify(receipt))
  await writeFile(
    join(input, 'transport.json'),
    JSON.stringify({ draft: true, tag_name: tag, target_commitish: sha }),
  )
  await run(process.execPath, ['scripts/verify-local-build.mjs', input], {
    RELEASE_VERSION: version,
    CORRELATION_ID: id,
    RELEASE_SOURCE_SHA: sha,
    LOCAL_BUILD_TAG: tag,
    UPDATE_CHANNEL: 'test',
  })
  step(`${version}: the workflow accepts the receipt of the built installer`)
  const manifest = join(input, 'signed/test.json')
  const signing = [
    'scripts/create-release-manifest.mjs',
    ...['--version', version, '--artifact', installer, '--output', manifest],
    ...['--channel', 'test', '--test-origin', ORIGIN, '--published-at', receipt.builtAt],
    ...['--test-public-key', values['public-key']],
  ]
  await run(process.execPath, signing)
  const first = readFileSync(manifest, 'utf8')
  await run(process.execPath, signing)
  if (readFileSync(manifest, 'utf8') !== first)
    throw new Error('Signing is not repeatable')
  step(`${version}: signed, and signing again gives the same manifest`)
  const env = {
    PATH: `${stubs};C:\\Program Files\\Git\\usr\\bin;${process.env.PATH}`,
    SERVER_HOST: 'rehearsal',
    SERVER_USER: 'nobody',
    ARTIFACT_PATH: posix(installer),
    ARTIFACT_NAME: name,
    ARTIFACT_SHA512_HEX: receipt.artifact.sha512,
    RELEASE_VERSION: version,
    CORRELATION_ID: id,
    TEST_PUBLIC_BASE: `${ORIGIN}${PREFIX.slice(0, -1)}`,
    VERIFY_DELAY: '1',
  }
  const shell = (script, ...args) =>
    run(
      bash,
      [
        '-c',
        `export PATH="${posix(stubs)}:$PATH"; exec bash "$@"`,
        'bash',
        script,
        ...args,
      ],
      env,
    )
  await shell('scripts/deploy-release.sh', 'test', posix(manifest), String(bootstrap))
  // What "Re-run failed jobs" does after the manifest is already live.
  await shell('scripts/deploy-release.sh', 'test', posix(manifest), 'false')
  step(`${version}: delivered to the server folder, a repeated delivery changes nothing`)
  await shell('scripts/verify-public-release.sh', posix(manifest))
  step(`${version}: downloaded and verified without any login`)
}

function installerRun(path, args) {
  // NSIS takes /D= as the raw rest of the command line, so it must stay unquoted.
  const result = spawnSync(`"${path}"`, args, {
    shell: true,
    windowsVerbatimArguments: true,
  })
  if (result.status !== 0) throw new Error(`Installer exited with ${result.status}`)
}

const installedVersion = () => {
  try {
    return JSON.parse(
      readFileSync(join(installDirectory, 'resources/app-version.json'), 'utf8'),
    ).version
  } catch {
    return null // NSIS is replacing the files
  }
}
// Only this rehearsal's own copy: matched by the full path of its executable.
const processes = () =>
  spawnSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-Command',
      `Get-Process | Where-Object { $_.Path -eq '${join(installDirectory, `${APP}.exe`)}' } | ForEach-Object Id`,
    ],
    { encoding: 'utf8' },
  )
    .stdout.trim()
    .split(/\s+/)
    .filter(Boolean)

const launch = () =>
  electron.launch({
    executablePath: join(installDirectory, `${APP}.exe`),
    timeout: 60_000,
  })

try {
  await mkdir(join(served, 'downloads/v2-test'), { recursive: true })
  await new Promise((done) => server.listen(PORT, '127.0.0.1', done))
  const stubs = await writeStubs()
  const [oldVersion, newVersion] = [versionOf(values.from), versionOf(values.to)]

  await publish(resolve(values.from), true, stubs)
  await copyFile(
    join(served, PREFIX, basename(values.from)),
    join(work, 'downloaded.exe'),
  )
  installerRun(join(work, 'downloaded.exe'), ['/S', `/D=${installDirectory}`])
  if (installedVersion() !== oldVersion)
    throw new Error('The first version is not installed')
  step(`${oldVersion}: installed from the downloaded file`)

  application = await launch()
  let window = await application.firstWindow()
  await window.waitForFunction(() => 'crToolsAuth' in window || 'crTools' in window)
  const call = (name) =>
    window.evaluate((method) => (window.crToolsAuth ?? window.crTools)[method](), name)
  let view = await call('checkForUpdate')
  if (view.state !== 'UP_TO_DATE')
    throw new Error(`Unexpected state: ${JSON.stringify(view)}`)
  step(`${oldVersion}: runs and sees no update while the channel has the same version`)

  await publish(resolve(values.to), false, stubs)
  view = await call('checkForUpdate')
  if (view.state !== 'AVAILABLE' || view.availableVersion !== newVersion)
    throw new Error(`The update was not found: ${JSON.stringify(view)}`)
  step(`${oldVersion}: finds ${newVersion}`)
  view = await call('downloadUpdate')
  if (view.state !== 'READY') throw new Error(`Download failed: ${JSON.stringify(view)}`)
  step(`${oldVersion}: downloads it and checks signature and hash`)
  const settingsPath = join(userData, 'settings.v2.json')
  const settings = existsSync(settingsPath) ? readFileSync(settingsPath, 'utf8') : null
  await writeFile(join(userData, 'rehearsal-marker'), 'kept')
  await call('installUpdate').catch(() => undefined) // the program closes during this call
  application = undefined
  for (
    let second = 0;
    installedVersion() !== newVersion || !processes().length;
    second += 1
  ) {
    if (second > 90) throw new Error(`The update did not finish: ${installedVersion()}`)
    await pause(1000)
  }
  step(`${newVersion}: installed over the old version and started by itself`)
  await pause(5000)
  if (!processes().length) throw new Error('The updated program stopped after its start')
  for (const id of processes()) spawnSync('taskkill.exe', ['/PID', id, '/T', '/F'])
  await pause(2000)

  application = await launch()
  window = await application.firstWindow()
  await window.waitForFunction(() => 'crToolsAuth' in window || 'crTools' in window)
  view = await call('checkForUpdate')
  if (view.state !== 'UP_TO_DATE')
    throw new Error(`Unexpected state: ${JSON.stringify(view)}`)
  if (!existsSync(join(userData, 'rehearsal-marker')))
    throw new Error('User data is lost')
  if (settings !== null && readFileSync(settingsPath, 'utf8') !== settings)
    throw new Error('Settings changed during the update')
  step(`${newVersion}: opens, keeps the settings and reports no further update`)
  if (requests.some((request) => request.authorization !== undefined))
    throw new Error('Something sent credentials to the update server')
  step(`no request to the update server carried a login (${requests.length} requests)`)
  console.log('REHEARSAL OK')
} finally {
  await application?.close().catch(() => undefined)
  // A process that is still closing writes its data folder again after the removal below.
  for (let second = 0; second < 20 && processes().length; second += 1) {
    for (const id of processes()) spawnSync('taskkill.exe', ['/PID', id, '/T', '/F'])
    await pause(1000)
  }
  server.closeAllConnections()
  server.close()
  const uninstaller = join(installDirectory, `Uninstall ${APP}.exe`)
  if (existsSync(uninstaller)) {
    spawnSync(`"${uninstaller}"`, ['/S', `_?=${installDirectory}`], {
      shell: true,
      windowsVerbatimArguments: true,
    })
  }
  // Windows may still finish writes of the closed program: remove until it stays away.
  for (let attempt = 0; attempt < 10; attempt += 1) {
    await rm(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 1000 })
    await pause(3000)
    if (!existsSync(userData)) break
  }
  await rm(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 1000 })
}
