import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { RuntimeIntegrityService } from './runtime-integrity-service'

const temporaryDirectories: string[] = []

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true })),
  )
})

async function fixture(path = 'python.exe') {
  const root = await mkdtemp(join(tmpdir(), 'cr-tools-runtime-'))
  temporaryDirectories.push(root)
  const runtime = join(root, 'python-runtime')
  await mkdir(runtime)
  const bytes = Buffer.from('trusted-runtime')
  await writeFile(join(runtime, 'python.exe'), bytes)
  const inventory = join(root, 'runtime-integrity.json')
  await writeFile(
    inventory,
    JSON.stringify({
      schemaVersion: 1,
      root: 'python-runtime',
      files: [
        {
          path,
          size: bytes.byteLength,
          sha256: createHash('sha256').update(bytes).digest('hex'),
        },
      ],
    }),
  )
  return { runtime, inventory }
}

async function runtimeOf(contents: readonly Buffer[]) {
  const root = await mkdtemp(join(tmpdir(), 'cr-tools-runtime-'))
  temporaryDirectories.push(root)
  const runtime = join(root, 'python-runtime')
  await mkdir(runtime)
  const files = []
  for (const [index, bytes] of contents.entries()) {
    await writeFile(join(runtime, `${index}.bin`), bytes)
    files.push({
      path: `${index}.bin`,
      size: bytes.byteLength,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    })
  }
  const inventory = join(root, 'runtime-integrity.json')
  await writeFile(
    inventory,
    JSON.stringify({ schemaVersion: 1, root: 'python-runtime', files }),
  )
  return { runtime, inventory }
}

describe('RuntimeIntegrityService', () => {
  it('verifies once and caches only the successful result', async () => {
    const paths = await fixture()
    const service = new RuntimeIntegrityService(paths.runtime, paths.inventory)
    await expect(service.verify()).resolves.toBeUndefined()
    await writeFile(join(paths.runtime, 'python.exe'), 'tampered-after-success')
    await expect(service.verify()).resolves.toBeUndefined()
  })

  it('fails closed for tampered and missing runtime files', async () => {
    const tampered = await fixture()
    await writeFile(join(tampered.runtime, 'python.exe'), 'tampered')
    await expect(
      new RuntimeIntegrityService(tampered.runtime, tampered.inventory).verify(),
    ).rejects.toMatchObject({ code: 'RUNTIME_INTEGRITY_FAILED' })

    const missing = await fixture()
    await rm(join(missing.runtime, 'python.exe'))
    await expect(
      new RuntimeIntegrityService(missing.runtime, missing.inventory).verify(),
    ).rejects.toMatchObject({ code: 'RUNTIME_INTEGRITY_FAILED' })

    const added = await fixture()
    await mkdir(join(added.runtime, '__pycache__'))
    await writeFile(
      join(added.runtime, '__pycache__', 'worker.pyc'),
      'generated-bytecode',
    )
    await expect(
      new RuntimeIntegrityService(added.runtime, added.inventory).verify(),
    ).rejects.toMatchObject({ code: 'RUNTIME_INTEGRITY_FAILED' })
  })

  it('rejects inventory traversal before reading outside the runtime', async () => {
    const paths = await fixture('../outside.exe')
    await expect(
      new RuntimeIntegrityService(paths.runtime, paths.inventory).verify(),
    ).rejects.toMatchObject({ code: 'RUNTIME_INTEGRITY_FAILED' })
  })

  it('hashes empty, buffer-sized and larger files and finds one changed byte', async () => {
    const bufferBytes = 256 * 1024
    const sizes = [0, 1, bufferBytes - 1, bufferBytes, bufferBytes + 1, 700_001]
    const paths = await runtimeOf(sizes.map((size) => randomBytes(size)))
    const verify = () =>
      new RuntimeIntegrityService(paths.runtime, paths.inventory).verify()
    await expect(verify()).resolves.toBeUndefined()

    for (const [index, size] of sizes.entries()) {
      if (size === 0) continue
      const path = join(paths.runtime, `${index}.bin`)
      const original = await readFile(path)
      for (const offset of [0, size - 1]) {
        const changed = Buffer.from(original)
        changed.writeUInt8(changed.readUInt8(offset) ^ 1, offset)
        await writeFile(path, changed)
        await expect(verify()).rejects.toMatchObject({ code: 'RUNTIME_INTEGRITY_FAILED' })
      }
      await writeFile(path, original)
    }
    await expect(verify()).resolves.toBeUndefined()
  })

  it.each([
    ['grown', (bytes: Buffer) => Buffer.concat([bytes, Buffer.from('x')])],
    ['shrunk', (bytes: Buffer) => bytes.subarray(0, -1)],
    ['emptied', () => Buffer.alloc(0)],
  ])(
    'rejects a %s file, also when its size passed the first check',
    async (_name, change) => {
      const paths = await runtimeOf([randomBytes(300_000)])
      const path = join(paths.runtime, '0.bin')
      const changed = change(await readFile(path))
      await writeFile(path, changed)
      await expect(
        new RuntimeIntegrityService(paths.runtime, paths.inventory).verify(),
      ).rejects.toMatchObject({ code: 'RUNTIME_INTEGRITY_FAILED' })

      // The same content with a matching size in the inventory still fails on its hash.
      const inventory = JSON.parse(await readFile(paths.inventory, 'utf8')) as {
        files: { size: number }[]
      }
      for (const file of inventory.files) file.size = changed.byteLength
      await writeFile(paths.inventory, JSON.stringify(inventory))
      await expect(
        new RuntimeIntegrityService(paths.runtime, paths.inventory).verify(),
      ).rejects.toMatchObject({ code: 'RUNTIME_INTEGRITY_FAILED' })
    },
  )

  it.runIf(process.platform === 'win32')(
    'fails while a file is locked and passes after the lock is released',
    async () => {
      const paths = await runtimeOf([randomBytes(1000), randomBytes(1000)])
      const holder = spawn(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          "$f = [IO.File]::Open($env:LOCKED_FILE, 'Open', 'Read', 'None'); 'locked'; [void][Console]::In.ReadLine(); $f.Close()",
        ],
        { env: { ...process.env, LOCKED_FILE: join(paths.runtime, '1.bin') } },
      )
      const exited = once(holder, 'exit')
      const service = new RuntimeIntegrityService(paths.runtime, paths.inventory)
      try {
        await once(holder.stdout, 'data')
        await expect(service.verify()).rejects.toMatchObject({
          code: 'RUNTIME_INTEGRITY_FAILED',
          cause: { code: 'EBUSY' },
        })
      } finally {
        holder.stdin.end('\n')
        await exited
      }
      await expect(service.verify()).resolves.toBeUndefined()
    },
    20_000,
  )
})
