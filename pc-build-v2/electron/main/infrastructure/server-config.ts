import { API_HOST, API_ORIGIN, WS_URL } from '../../../shared/domains'
import { ApplicationError } from '../../../shared/errors/application-error'

export const PRODUCTION_API_URL = API_ORIGIN
export const PRODUCTION_WS_URL = WS_URL

export interface ServerConfig {
  readonly apiUrl: typeof PRODUCTION_API_URL
  readonly webSocketUrl: typeof PRODUCTION_WS_URL
  /** Sent with every request: the server may refuse to sign in versions that are too old. */
  readonly clientVersion: string
}

const TRUSTED_HOSTS = new Set<string>([API_HOST])

export function parseProductionServerUrl(
  input: string,
): Omit<ServerConfig, 'clientVersion'> {
  let url: URL
  try {
    url = new URL(input)
  } catch (cause) {
    throw new ApplicationError('SERVER_URL_INVALID', 'Server URL is invalid', { cause })
  }

  const valid =
    url.protocol === 'https:' &&
    TRUSTED_HOSTS.has(url.hostname) &&
    url.port === '' &&
    url.username === '' &&
    url.password === '' &&
    (url.pathname === '' || url.pathname === '/') &&
    url.search === '' &&
    url.hash === ''

  if (!valid) {
    throw new ApplicationError(
      'SERVER_URL_NOT_ALLOWED',
      'Only the CR Tools production API origin is allowed',
    )
  }

  return Object.freeze({
    apiUrl: PRODUCTION_API_URL,
    webSocketUrl: PRODUCTION_WS_URL,
  })
}

export function createProductionServerConfig(clientVersion: string): ServerConfig {
  return Object.freeze({
    ...parseProductionServerUrl(PRODUCTION_API_URL),
    clientVersion,
  })
}
