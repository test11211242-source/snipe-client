// Compile-time trust boundary. Never derive these hosts from a user URL.
export const ROOT_DOMAIN = 'crtools.xyz' as const
export const API_HOST = `api.${ROOT_DOMAIN}` as const
export const API_ORIGIN = `https://${API_HOST}` as const
export const WS_URL = `wss://${API_HOST}/ws` as const
export const UPDATES_ORIGIN = `https://updates.${ROOT_DOMAIN}` as const
