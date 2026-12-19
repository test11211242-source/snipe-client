import { z } from 'zod'
import messages from './scanMessages.json'

export type ScanReason = keyof typeof messages
export const ScanReasonSchema = z.enum(
  Object.keys(messages) as [ScanReason, ...ScanReason[]],
)

// Older entries in the monitor journal have only a kind, not a reason.
export function scanFailure(result: {
  kind: 'player_not_found' | 'recognition_failed' | 'service_error'
  searchedNickname: string | null
  failureReason?: ScanReason | undefined
  authBlocked?: boolean | undefined
}) {
  const reason =
    result.failureReason ??
    (result.kind === 'player_not_found'
      ? 'not_found'
      : result.kind === 'recognition_failed'
        ? 'unreadable'
        : result.authBlocked
          ? 'auth'
          : 'unavailable')
  const name = result.searchedNickname?.trim().replace(/\s+/g, ' ').slice(0, 32)
  return {
    reason,
    title: messages[reason].title,
    hint:
      reason === 'not_found' && name && name !== 'null'
        ? messages.not_found.nickname + name
        : messages[reason].hint,
  }
}

export function deckFailure(count: number) {
  return count === 0 ? messages.no_deck : count < 8 ? messages.incomplete : null
}
