import type { ScanReason } from '../../../shared/scanFailure'
import messages from '../../../shared/scanMessages.json'
import { randomUUID } from 'node:crypto'

import { z } from 'zod'
import type { SetupNameCheckResult } from './setup-session-service'
import {
  MonitorResultSchema,
  type DeckMode,
  type MonitorResult,
} from '../../../shared/models/monitor'
import type { ServerConfig } from '../infrastructure/server-config'
import type { AuthSession } from './auth-session'

const MAX_IMAGE_BYTES = 10 * 1024 * 1024
const MAX_IMAGE_PIXELS = 20_000_000
const MAX_RESPONSE_BYTES = 1024 * 1024
const OCR_TIMEOUT_MS = 150_000
const SETUP_NAME_TIMEOUT_MS = 10_000
const SetupNameResponseSchema = z
  .object({
    schema: z.literal(1),
    text: z.string().max(1000).nullable(),
    isTrainer: z.boolean().nullable(),
  })
  .strict()

export interface OcrLogger {
  debug: (message: string, context?: unknown) => void
  warn: (message: string, context?: unknown) => void
}

export interface OcrRequest {
  image: Buffer
  timestamp: string
  deckMode: DeckMode
  signal: AbortSignal
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function safeText(value: unknown, max = 160): string | null {
  if (typeof value !== 'string') return null
  const normalized = Array.from(value)
    .map((character) => {
      const code = character.charCodeAt(0)
      return code < 32 || code === 127 ? ' ' : character
    })
    .join('')
    .trim()
    .slice(0, max)
  return normalized.length > 0 ? normalized : null
}

function safeInteger(value: unknown, max = 100_000): number | null {
  const number = typeof value === 'number' ? value : Number(value)
  return Number.isInteger(number) && number >= 0 && number <= max ? number : null
}

function pngDimensions(image: Buffer): { width: number; height: number } | null {
  if (
    image.byteLength < 24 ||
    !image.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ||
    image.subarray(12, 16).toString('ascii') !== 'IHDR'
  ) {
    return null
  }
  return { width: image.readUInt32BE(16), height: image.readUInt32BE(20) }
}

async function boundedText(response: Response): Promise<string | null> {
  const declared = Number(response.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) {
    await response.body?.cancel().catch(() => undefined)
    return null
  }
  if (response.body === null) return ''
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const next = await reader.read()
      if (next.done) break
      total += next.value.byteLength
      if (total > MAX_RESPONSE_BYTES) {
        await reader.cancel().catch(() => undefined)
        return null
      }
      chunks.push(next.value)
    }
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks, total).toString('utf8')
}

function serviceResult(
  request: Omit<OcrRequest, 'image' | 'signal'>,
  message: string,
  retryable: boolean,
  authBlocked = false,
  failureReason: ScanReason = authBlocked ? 'auth' : 'error',
): MonitorResult {
  return MonitorResultSchema.parse({
    id: randomUUID(),
    kind: 'service_error',
    failureReason,
    timestamp: request.timestamp,
    searchMode: 'fast',
    deckMode: request.deckMode,
    searchedNickname: null,
    message: message.slice(0, 160),
    retryable,
    authBlocked,
  })
}

function normalizeDecks(value: unknown): unknown[] {
  if (!Array.isArray(value)) return []
  return value.slice(0, 5).map((rawDeck) => {
    const deck = record(rawDeck) ?? {}
    const cards = Array.isArray(deck['cards']) ? deck['cards'] : []
    return {
      label: safeText(deck['name'] ?? deck['mode'] ?? deck['type']),
      cards: cards.slice(0, 8).flatMap((rawCard) => {
        const card = record(rawCard)
        if (card === null) return []
        const name = safeText(card['name'])
        if (name === null) return []
        const rawUrl = safeText(card['display_icon_url'] ?? card['icon_url'], 500)
        let iconUrl: string | null = null
        if (rawUrl !== null) {
          try {
            const parsed = new URL(rawUrl)
            if (parsed.protocol === 'https:') iconUrl = parsed.toString()
          } catch {
            iconUrl = null
          }
        }
        return [
          {
            name,
            level: safeInteger(card['level'], 100),
            evolutionLevel: safeInteger(card['evolution_level'], 10),
            iconUrl,
          },
        ]
      }),
    }
  })
}

export function normalizeOcrResponse(
  value: unknown,
  request: Omit<OcrRequest, 'image' | 'signal'>,
): MonitorResult {
  const body = record(value)
  if (body === null) {
    return serviceResult(request, 'Сервис распознавания вернул некорректный ответ', true)
  }
  const ocr = record(body['ocr_result'])
  const directPlayer = record(body['player'])
  const search = record(body['search_result'])
  const bestMatch = record(search?.['best_match'])
  const player = directPlayer ?? bestMatch
  const searchedNickname = safeText(body['searched_nickname'] ?? ocr?.['nickname'])
  const common = {
    id: randomUUID(),
    timestamp: request.timestamp,
    searchMode: 'fast',
    deckMode: request.deckMode,
    searchedNickname,
  }

  const reason = body['failure_kind']
  if (reason === 'unavailable' || body['deck_error']) {
    return serviceResult(request, messages.unavailable.title, true, false, 'unavailable')
  }
  if (
    reason === 'clan_required' ||
    body['error'] === 'GT search requires visible clan name'
  ) {
    return MonitorResultSchema.parse({
      ...common,
      kind: 'recognition_failed',
      failureReason: 'clan_required',
      message: messages.clan_required.title,
    })
  }
  if (body['success'] === true && player !== null) {
    const ranked = request.deckMode === 'pol'
    const league = safeInteger(player['pol_league_number'] ?? ocr?.['pol_league_number'])
    const medals = safeInteger(player['rating'])
    const name = safeText(player['name'] ?? player['nickname'])
    if (name === null) {
      return serviceResult(request, 'Сервис вернул результат игрока без имени', true)
    }
    return MonitorResultSchema.parse({
      ...common,
      kind: 'player_found',
      player: {
        name,
        tag: safeText(player['tag']),
        ...(ranked && league && league <= 6 ? { league } : {}),
        rating: ranked && medals && medals > 0 ? medals : null,
        clan: safeText(player['clan_name'] ?? player['clan']),
      },
      decks:
        body['no_deck_for_mode'] || body['no_path_of_legends']
          ? []
          : normalizeDecks(body['decks']),
    })
  }

  if (reason === 'ocr_not_found' || ocr?.['found'] === false) {
    return MonitorResultSchema.parse({
      ...common,
      kind: 'recognition_failed',
      failureReason: 'unreadable',
      message: messages.unreadable.title,
    })
  }
  if (
    body['player_not_found'] === true ||
    reason === 'not_found' ||
    (body['success'] !== true &&
      (ocr?.['found'] === true ||
        searchedNickname !== null ||
        search?.['found'] === false))
  ) {
    return MonitorResultSchema.parse({
      ...common,
      kind: 'player_not_found',
      failureReason: 'not_found',
      message: messages.not_found.title,
    })
  }

  return serviceResult(request, 'Сервис распознавания вернул неполный ответ', true)
}

export class OcrApiClient {
  constructor(
    private readonly fetchImplementation: typeof fetch,
    private readonly auth: Pick<AuthSession, 'getAccessToken'>,
    private readonly config: ServerConfig,
    private readonly logger: OcrLogger,
  ) {}

  async checkSetupName(
    image: Buffer,
    signal?: AbortSignal,
  ): Promise<SetupNameCheckResult> {
    const unavailable = (reason: string, httpStatus?: number): SetupNameCheckResult => ({
      status: 'unavailable',
      text: null,
      ...(httpStatus === undefined ? {} : { httpStatus }),
      reason,
    })
    if (signal?.aborted) return unavailable('aborted')
    const dimensions = pngDimensions(image)
    if (
      dimensions === null ||
      dimensions.width <= 0 ||
      dimensions.height <= 0 ||
      dimensions.width > 8192 ||
      dimensions.height > 8192 ||
      dimensions.width * dimensions.height > MAX_IMAGE_PIXELS ||
      image.byteLength > MAX_IMAGE_BYTES
    ) {
      return unavailable('invalid_image')
    }
    const controller = new AbortController()
    let abortReason = 'aborted'
    const cancel = (): void => controller.abort()
    signal?.addEventListener('abort', cancel, { once: true })
    const timer = setTimeout(() => {
      abortReason = 'timeout'
      cancel()
    }, SETUP_NAME_TIMEOUT_MS)
    const { promise: aborted, resolve: resolveAborted } =
      Promise.withResolvers<SetupNameCheckResult>()
    const abortListener = (): void => resolveAborted(unavailable(abortReason))
    controller.signal.addEventListener('abort', abortListener, { once: true })
    const request = async (): Promise<SetupNameCheckResult> => {
      let httpStatus: number | undefined
      let readingResponse = false
      try {
        const token = await this.auth.getAccessToken()
        if (controller.signal.aborted) return unavailable(abortReason)
        if (token === null) return unavailable('auth_unavailable')
        const form = new FormData()
        form.append(
          'image',
          new Blob([Uint8Array.from(image)], { type: 'image/png' }),
          'setup.png',
        )
        const response = await this.fetchImplementation(
          `${this.config.apiUrl}/api/ocr/setup-name-check`,
          {
            method: 'POST',
            headers: {
              Accept: 'application/json',
              Authorization: `Bearer ${token}`,
              'X-Client-Platform': 'pc',
              'X-Client-Version': this.config.clientVersion,
            },
            body: form,
            signal: controller.signal,
          },
        )
        httpStatus = response.status
        if (httpStatus !== 200) {
          await response.body?.cancel().catch(() => undefined)
          return unavailable('http_error', httpStatus)
        }
        readingResponse = true
        const text = await boundedText(response)
        controller.signal.throwIfAborted()
        if (text === null) return unavailable('invalid_response', httpStatus)
        const parsed = SetupNameResponseSchema.safeParse(JSON.parse(text) as unknown)
        if (!parsed.success) return unavailable('invalid_response', httpStatus)
        return {
          status:
            parsed.data.isTrainer === null
              ? 'unavailable'
              : parsed.data.isTrainer
                ? 'trainer'
                : 'not_trainer',
          text: safeText(parsed.data.text, 1000),
          httpStatus,
        }
      } catch {
        return unavailable(
          controller.signal.aborted
            ? abortReason
            : readingResponse
              ? 'invalid_response'
              : 'request_failed',
          httpStatus,
        )
      }
    }
    try {
      return await Promise.race([request(), aborted])
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', cancel)
      controller.signal.removeEventListener('abort', abortListener)
    }
  }

  async process(request: OcrRequest): Promise<MonitorResult> {
    const dimensions = pngDimensions(request.image)
    if (
      request.image.byteLength === 0 ||
      request.image.byteLength > MAX_IMAGE_BYTES ||
      dimensions === null ||
      dimensions.width > 8192 ||
      dimensions.height > 8192 ||
      dimensions.width * dimensions.height > MAX_IMAGE_PIXELS
    ) {
      return serviceResult(request, 'Изображение превышает безопасные лимиты', false)
    }
    let token = await this.auth.getAccessToken()
    if (token === null)
      return serviceResult(request, 'Требуется повторный вход', false, true)
    let response = await this.send(request, token)
    if (
      response instanceof Response &&
      response.status === 401 &&
      !request.signal.aborted
    ) {
      await response.body?.cancel().catch(() => undefined)
      token = await this.auth.getAccessToken(true)
      if (token === null)
        return serviceResult(request, 'Сеанс истёк. Войдите снова', false, true)
      response = await this.send(request, token)
    }
    if (!(response instanceof Response)) return response
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined)
      const status = response.status
      const reason: ScanReason =
        status === 401
          ? 'auth'
          : status === 403
            ? 'blocked'
            : status === 404
              ? 'not_found'
              : status === 429
                ? 'limit'
                : [400, 413, 422].includes(status)
                  ? 'unreadable'
                  : status >= 500
                    ? 'unavailable'
                    : 'error'
      if (reason === 'not_found' || reason === 'unreadable') {
        return normalizeOcrResponse(
          {
            success: false,
            failure_kind: reason === 'not_found' ? 'not_found' : 'ocr_not_found',
          },
          request,
        )
      }
      return serviceResult(
        request,
        messages[reason].title,
        status >= 500,
        status === 401 || status === 403,
        reason,
      )
    }
    let text: string | null
    try {
      text = await boundedText(response)
    } catch (error) {
      this.logger.warn('OCR response stream failed', {
        endpoint: '/api/ocr/process',
        error,
      })
      return serviceResult(request, messages.offline.title, true, false, 'offline')
    }
    if (text === null)
      return serviceResult(request, 'Ответ сервиса слишком большой', false)
    let json: unknown
    try {
      json = text.length > 0 ? (JSON.parse(text) as unknown) : null
    } catch {
      return serviceResult(request, 'Сервис распознавания вернул некорректный JSON', true)
    }
    return normalizeOcrResponse(json, request)
  }

  private async send(
    request: OcrRequest,
    token: string,
  ): Promise<Response | MonitorResult> {
    const controller = new AbortController()
    const timeoutReason = new Error('ocr timeout')
    const cancel = (): void => controller.abort(request.signal.reason)
    request.signal.addEventListener('abort', cancel, { once: true })
    if (request.signal.aborted) cancel()
    const timer = setTimeout(() => controller.abort(timeoutReason), OCR_TIMEOUT_MS)
    const form = new FormData()
    form.append(
      'image',
      new Blob([Uint8Array.from(request.image)], { type: 'image/png' }),
      'capture.png',
    )
    form.append('timestamp', request.timestamp)
    form.append('search_mode', 'fast')
    form.append('deck_mode', request.deckMode)
    this.logger.debug('OCR request started', {
      endpoint: '/api/ocr/process',
      imageBytes: request.image.byteLength,
      deckMode: request.deckMode,
    })
    try {
      return await this.fetchImplementation(`${this.config.apiUrl}/api/ocr/process`, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${token}`,
          'X-Client-Platform': 'pc',
          'X-Client-Version': this.config.clientVersion,
        },
        body: form,
        signal: controller.signal,
      })
    } catch (error) {
      if (controller.signal.aborted) {
        return serviceResult(
          request,
          controller.signal.reason === timeoutReason
            ? 'Распознавание не завершилось за 150 секунд'
            : 'Распознавание отменено',
          controller.signal.reason === timeoutReason,
          false,
          controller.signal.reason === timeoutReason ? 'timeout' : 'error',
        )
      }
      this.logger.warn('OCR request failed', { endpoint: '/api/ocr/process', error })
      return serviceResult(request, messages.offline.title, true, false, 'offline')
    } finally {
      clearTimeout(timer)
      request.signal.removeEventListener('abort', cancel)
    }
  }
}
