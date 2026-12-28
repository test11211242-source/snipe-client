import { describe, expect, it } from 'vitest'

import {
  PRODUCTION_API_URL,
  PRODUCTION_WS_URL,
  parseProductionServerUrl,
} from './server-config'

describe('production server config', () => {
  it('normalizes the exact HTTPS production origin to its WSS endpoint', () => {
    expect(parseProductionServerUrl('https://api.crtools.xyz/')).toEqual({
      apiUrl: PRODUCTION_API_URL,
      webSocketUrl: PRODUCTION_WS_URL,
    })
  })

  it.each([
    'http://api.crtools.xyz',
    'https://user:pass@api.crtools.xyz',
    'https://api.crtools.xyz.evil.example',
    'https://api.crtools.xyz:444',
    'https://api.crtools.xyz/api',
    'https://api.crtools.xyz?server=evil',
  ])('rejects an unsafe server URL: %s', (url) => {
    expect(() => parseProductionServerUrl(url)).toThrow()
  })
})
