import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'

import {
  DeviceIdentityService,
  WindowsDeviceIdentityProvider,
  type DeviceRawData,
} from './device-identity-service'

const fixture: DeviceRawData = {
  cpuProcessorId: 'CPU-ID',
  cpuModel: 'Fallback CPU',
  motherboardSerial: 'BOARD-1',
  diskSerials: ['', 'DISK-2'],
  networkInterfaces: {
    Virtual: [
      {
        address: '1',
        netmask: '1',
        family: 'IPv4',
        mac: '11:11:11:11:11:11',
        internal: false,
        cidr: null,
      },
    ],
    Ethernet: [
      {
        address: '2',
        netmask: '1',
        family: 'IPv4',
        mac: 'aa:bb:cc:dd:ee:ff',
        internal: false,
        cidr: null,
      },
    ],
  },
  platform: 'win32',
  arch: 'x64',
  release: '10.0.22631',
}

describe('DeviceIdentityService', () => {
  it('reproduces the sorted V1 component hash and only exposes a masked hint', async () => {
    const service = new DeviceIdentityService({ collect: () => Promise.resolve(fixture) })
    const components = [
      'CPU:CPU-ID',
      'MB:BOARD-1',
      'DISK:DISK-2',
      'MAC:aa:bb:cc:dd:ee:ff',
      'SYS:win32:x64:10.0.22631',
    ]
    const expected = createHash('sha256')
      .update(components.sort().join('|'))
      .digest('hex')
    await expect(service.getIdentity()).resolves.toBe(expected)
    await expect(service.getMaskedHint()).resolves.toBe(
      `${expected.slice(0, 8)}...${expected.slice(-4)}`,
    )
  })

  it('uses exactly one powershell CIM process and rejects non-Windows production use', async () => {
    const runner = vi.fn().mockResolvedValue({
      stdout: JSON.stringify({
        cpuProcessorId: 'X',
        cpuModel: 'Y',
        motherboardSerial: null,
        diskSerials: [],
      }),
    })
    const windowsSystem = {
      platform: () => 'win32',
      arch: () => 'x64',
      release: () => '10',
      networkInterfaces: () => ({}),
    }
    const provider = new WindowsDeviceIdentityProvider(runner, windowsSystem)
    await provider.collect()
    expect(runner).toHaveBeenCalledOnce()
    expect(runner).toHaveBeenCalledWith(
      'powershell.exe',
      expect.arrayContaining(['-NoProfile', '-Command']),
      expect.objectContaining({ windowsHide: true }),
    )

    const linuxProvider = new WindowsDeviceIdentityProvider(runner, {
      ...windowsSystem,
      platform: () => 'linux',
    })
    await expect(linuxProvider.collect()).rejects.toMatchObject({
      code: 'DEVICE_PLATFORM_UNSUPPORTED',
    })
    expect(runner).toHaveBeenCalledOnce()
  })

  // Users are bound to this hash. The reference reads whole CIM instances, as V2 did
  // up to 0.1.34; the fake cmdlet leaves unrequested properties null, as Windows does.
  it.runIf(process.platform === 'win32').each([
    [
      'several sockets',
      `@{ ProcessorId = 'CPU-0'; Name = 'Xeon' }, @{ ProcessorId = 'CPU-1'; Name = 'Other' }`,
      'CPU-0',
    ],
    [
      'a first socket without an ID',
      `@{ ProcessorId = $null; Name = 'Xeon' }, @{ ProcessorId = 'CPU-1'; Name = 'Other' }`,
      'Xeon',
    ],
    ['blank fields', `@{ ProcessorId = '  '; Name = '' }`, null],
    ['no processor rows', '', null],
    [
      'non-ASCII and padded names',
      `@{ ProcessorId = $null; Name = ('  ' + [char]0x041F + [char]0x0440 + [char]0x00AE + ' CPU  ') }`,
      undefined,
    ],
  ])(
    'keeps the device hash of the full hardware query with %s',
    async (_name, processors, expectedCpu) => {
      const fakeCim = `function Get-CimInstance { param($ClassName, [string[]]$Property)
        $rows = switch ($ClassName) {
          'Win32_Processor' { ${processors} }
          'Win32_BaseBoard' { @{ SerialNumber = 'BOARD-1' } }
          'Win32_DiskDrive' { @{ SerialNumber = $null }, @{ SerialNumber = ' DISK-2 ' } }
        }
        foreach ($row in $rows) {
          $names = @($row.Keys)
          foreach ($name in $names) { if ($Property -and $Property -notcontains $name) { $row[$name] = $null } }
          [pscustomobject]$row
        }
      }; `
      const collectWith = async (rewrite: (script: string) => string) => {
        const provider = new WindowsDeviceIdentityProvider(
          (executable, args, options) =>
            Promise.resolve({
              stdout: execFileSync(
                executable,
                [...args.slice(0, -1), fakeCim + rewrite(args.at(-1) ?? '')],
                options,
              ),
            }),
          {
            platform: () => 'win32',
            arch: () => 'x64',
            release: () => '10',
            networkInterfaces: () => ({}),
          },
        )
        const raw = await provider.collect()
        const service = new DeviceIdentityService({ collect: () => Promise.resolve(raw) })
        return { raw, hash: await service.getIdentity() }
      }
      const current = await collectWith((script) => script)
      const reference = await collectWith((script) => {
        const full = script.replace(' -Property ProcessorId,Name', '')
        expect(full).not.toBe(script)
        return full
      })
      expect(current).toEqual(reference)
      if (expectedCpu !== undefined) {
        const components = ['DISK:DISK-2', 'MB:BOARD-1', 'SYS:win32:x64:10']
        if (expectedCpu !== null) components.unshift(`CPU:${expectedCpu}`)
        expect(current.hash).toBe(
          createHash('sha256').update(components.join('|')).digest('hex'),
        )
      }
    },
    20_000,
  )
})
