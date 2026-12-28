// Where a signed manifest may point. Clients accept only the base they were built with.
export const CHANNELS = Object.freeze({
  release: 'https://updates.crtools.xyz/downloads/v2/',
  // Installed 0.1.x versions look only here. Goes away with the old domain.
  legacy: 'https://updates.artcsworld.xyz/downloads/v2/',
  test: 'https://updates.crtools.xyz/downloads/v2-test/',
})

// Port 80, because clients refuse an update address that names a port.
export const LOCAL_ORIGIN = 'http://127.0.0.1'

/** The origin of a test build: the test channel or a server on this computer. */
export function testOrigin(value) {
  if (value === new URL(CHANNELS.test).origin || value === LOCAL_ORIGIN) {
    return value
  }
  throw new Error('The test channel origin is not allowed')
}

export function publicBase(channel, origin) {
  if (!Object.hasOwn(CHANNELS, channel)) throw new Error('Unknown update channel')
  if (origin === undefined) return CHANNELS[channel]
  if (channel !== 'test') throw new Error('Only the test channel may change its origin')
  return `${testOrigin(origin)}/downloads/v2-test/`
}
