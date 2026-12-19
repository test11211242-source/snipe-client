import { ScanReasonSchema } from '../scanFailure'
import { z } from 'zod'
import {
  MonitorPublicErrorSchema,
  MonitorSearchSchema,
  MonitorStateSchema,
} from './monitor'

const SafeTextSchema = z.string().trim().min(1).max(160)

export const WIDGET_MIN_WIDTH = 300
export const WIDGET_MAX_WIDTH = 720
export const WIDGET_MIN_HEIGHT = 80
export const WIDGET_MAX_HEIGHT = 720
export const WIDGET_DECK_WIDTH = 360
export const WIDGET_DECK_HEIGHT = 300
export const WIDGET_DETAILED_WIDTH = 420
export const WIDGET_DETAILED_HEIGHT = 360
export const WIDGET_COMPACT_MIN_WIDTH = 220
export const WIDGET_COMPACT_MAX_WIDTH = 480
export const WIDGET_COMPACT_DEFAULT_WIDTH = 300

/** Overlay content scale (`--ow-k`) for a window width; main and the renderer must agree. */
export function widgetScale(width: number): number {
  return Math.max(0.86, Math.min(1.5, width / WIDGET_DECK_WIDTH))
}

export const WidgetBoundsSchema = z
  .object({
    x: z.number().int().min(-32_768).max(32_767).nullable(),
    y: z.number().int().min(-32_768).max(32_767).nullable(),
    width: z.number().int().min(WIDGET_COMPACT_MIN_WIDTH).max(WIDGET_MAX_WIDTH),
    height: z.number().int().min(WIDGET_MIN_HEIGHT).max(WIDGET_MAX_HEIGHT),
  })
  .strict()

export const WidgetSettingsSchema = z
  .object({
    autoOpen: z.boolean(),
    alwaysOnTop: z.boolean(),
    locked: z.boolean(),
    opacity: z.number().min(0.55).max(1),
    displayMode: z.enum(['deck', 'detailed']),
    bounds: WidgetBoundsSchema,
    normalWidth: z.number().int().min(WIDGET_MIN_WIDTH).max(WIDGET_MAX_WIDTH),
    compactWidth: z
      .number()
      .int()
      .min(WIDGET_COMPACT_MIN_WIDTH)
      .max(WIDGET_COMPACT_MAX_WIDTH),
    compactMode: z.boolean(),
  })
  .strict()

export const WidgetSettingsPatchSchema = WidgetSettingsSchema.pick({
  autoOpen: true,
  alwaysOnTop: true,
  locked: true,
  opacity: true,
  displayMode: true,
  normalWidth: true,
  compactWidth: true,
  compactMode: true,
})
  .partial()
  .extend({
    contentHeight: z
      .number()
      .int()
      .min(WIDGET_MIN_HEIGHT)
      .max(WIDGET_MAX_HEIGHT)
      .optional(),
  })
  .strict()
  .refine((patch) => Object.values(patch).every((value) => value !== undefined), {
    message: 'Widget setting values cannot be undefined',
  })
  .refine((patch) => Object.keys(patch).length > 0, {
    message: 'At least one widget setting is required',
  })

const WidgetCardSchema = z
  .object({
    name: SafeTextSchema,
    level: z.number().int().min(0).max(100).nullable(),
    evolutionLevel: z.number().int().min(0).max(10).nullable(),
    hasImage: z.boolean(),
  })
  .strict()

const WidgetDeckSchema = z
  .object({
    label: SafeTextSchema.nullable(),
    cards: z.array(WidgetCardSchema).max(8),
  })
  .strict()

const WidgetResultBaseSchema = z.object({
  id: z.uuid(),
  timestamp: z.iso.datetime(),
  failureReason: ScanReasonSchema.optional(),
  searchedNickname: SafeTextSchema.nullable(),
  reprocessed: z.boolean().default(false),
})

export const WidgetResultSchema = z.discriminatedUnion('kind', [
  WidgetResultBaseSchema.extend({
    kind: z.literal('player_found'),
    player: z
      .object({
        name: SafeTextSchema,
        tag: SafeTextSchema.nullable(),
        league: z.number().int().min(1).max(6).optional(),
        rating: z.number().int().min(0).max(100_000).nullable(),
        clan: SafeTextSchema.nullable(),
      })
      .strict(),
    decks: z.array(WidgetDeckSchema).max(5),
  }).strict(),
  WidgetResultBaseSchema.extend({
    kind: z.literal('player_not_found'),
    message: SafeTextSchema,
  }).strict(),
  WidgetResultBaseSchema.extend({
    kind: z.literal('recognition_failed'),
    message: SafeTextSchema,
  }).strict(),
  WidgetResultBaseSchema.extend({
    kind: z.literal('service_error'),
    message: SafeTextSchema,
  }).strict(),
])

export const WidgetViewSchema = z
  .object({
    settings: WidgetSettingsSchema,
    visible: z.boolean(),
    result: WidgetResultSchema.nullable(),
    monitorState: MonitorStateSchema,
    monitorError: MonitorPublicErrorSchema.nullable().default(null),
    runIntent: z.boolean(),
    search: MonitorSearchSchema.nullable(),
    /** The game window is minimised: analysis is paused until it is restored. */
    sourceMinimized: z.boolean().default(false),
    scale: z.number().min(0.86).max(1.5),
  })
  .strict()

export const WidgetStatusSchema = z
  .object({
    settings: WidgetSettingsSchema,
    visible: z.boolean(),
    hasResult: z.boolean(),
  })
  .strict()

export type WidgetBounds = z.infer<typeof WidgetBoundsSchema>
export type WidgetDisplayMode = WidgetSettings['displayMode']
export type WidgetSettings = z.infer<typeof WidgetSettingsSchema>
export type WidgetSettingsPatch = z.infer<typeof WidgetSettingsPatchSchema>
export type WidgetResult = z.infer<typeof WidgetResultSchema>
export type WidgetView = z.infer<typeof WidgetViewSchema>
export type WidgetStatus = z.infer<typeof WidgetStatusSchema>
