import { z } from 'zod'

export const MediaTypeSchema = z.enum(['manga', 'anime', 'novel', 'movie', 'series'])
export const MediaStatusSchema = z.enum(['ongoing', 'completed', 'hiatus', 'cancelled'])
export const LibraryStatusSchema = z.enum(['reading', 'plan', 'completed', 'dropped', 'paused'])

/** Restricts plugin-supplied media/stream URLs to http(s) schemes. */
export const HttpUrlSchema = z
  .string()
  .url()
  .refine((u) => /^https?:\/\//i.test(u), { message: 'must use http or https' })

/** Safe raster data:image URIs (SVG excluded to prevent script execution). */
export const SafeRasterDataImageSchema = z
  .string()
  .regex(/^data:image\/(?:png|jpe?g|gif|webp|avif);base64,[A-Za-z0-9+/=]+$/i, {
    message: 'must be http(s) or raster data:image base64 URL'
  })

const ImageUrlSchema = z.union([HttpUrlSchema, SafeRasterDataImageSchema])

const OptionalImageUrlSchema = z
  .union([ImageUrlSchema, z.literal('')])
  .transform((value) => (value === '' ? undefined : value))
  .optional()

export const MediaSchema = z.object({
  id: z.string(),
  title: z.string(),
  altTitles: z.array(z.string()).optional(),
  type: MediaTypeSchema,
  status: MediaStatusSchema.optional(),
  coverUrl: OptionalImageUrlSchema,
  coverHeaders: z.record(z.string()).optional(),
  synopsis: z.string().optional(),
  tags: z.array(z.string()).optional(),
  mediaId: z.string(),
  sourceId: z.string()
})

export const EpisodeSchema = z.object({
  id: z.string(),
  number: z.number(),
  season: z.number().optional(),
  title: z.string().optional(),
  publishedAt: z.string().optional(),
  imageUrl: OptionalImageUrlSchema,
  lang: z.string().optional(),
  mediaId: z.string()
})

export const ChapterContentSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('pages'), images: z.array(ImageUrlSchema), headers: z.record(z.string()).optional() }),
  z.object({ type: z.literal('text'), html: z.string() })
])

export const StreamSourceSchema = z.object({
  url: HttpUrlSchema,
  kind: z.enum(['hls', 'mp4', 'dash']),
  quality: z.string().optional(),
  audio: z.string().optional(),
  headers: z.record(z.string()).optional()
})

/** Shape of plugin fetch options crossing the worker boundary. */
export const FetchInitSchema = z.object({
  method: z.enum(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']).optional(),
  headers: z.record(z.string()).optional(),
  body: z.string().optional(),
  mode: z.enum(['text', 'dom']).optional(),
  waitFor: z.string().optional(),
  redirect: z.enum(['follow', 'manual']).optional()
})

const PreferenceScalarSchema = z.union([z.string(), z.number().finite(), z.boolean()])
export const PreferenceValueSchema = z.union([
  PreferenceScalarSchema,
  z.array(z.string()),
  z.array(z.number().finite()),
  z.array(z.boolean())
])

/** Shape of the native fetch_url command's response, validated at the IPC boundary. */
export const FetchResultSchema = z.object({
  status: z.number(),
  headers: z.record(z.string()),
  body: z.string()
})

export const SearchResultsSchema = z.object({
  page: z.number(),
  hasNextPage: z.boolean(),
  items: z.array(MediaSchema)
})

export const HomeSectionSchema = z.object({
  id: z.string(),
  title: z.string()
})

export const HistoryEntrySchema = z.object({
  media: MediaSchema,
  episode: EpisodeSchema,
  openedAt: z.number()
})

export const LibraryEntrySchema = z.object({
  media: MediaSchema,
  status: LibraryStatusSchema,
  addedAt: z.number(),
  updatedAt: z.number().optional()
})

export const ProgressEntrySchema = z.object({
  mediaId: z.string(),
  seenEpisodeIds: z.array(z.string()),
  updatedAt: z.number()
})

export const SyncTombstoneSchema = z.object({ id: z.string(), deletedAt: z.number() })

export const SyncEditsSchema = z.object({
  entries: z.array(SyncTombstoneSchema).default([]),
  progress: z.array(SyncTombstoneSchema).default([]),
  history: z.array(SyncTombstoneSchema).default([])
})

/**
 * Shape of the library payload exchanged with the sync server and backup
 * files. Missing collections default to empty and `version` to 1 so older
 * payloads stay loadable; unknown fields are stripped.
 */
export const SyncPayloadSchema = z.object({
  version: z.literal(1).default(1),
  entries: z.array(LibraryEntrySchema).default([]),
  progress: z.array(ProgressEntrySchema).default([]),
  history: z.array(HistoryEntrySchema).default([]),
  tombstones: SyncEditsSchema.default({ entries: [], progress: [], history: [] })
})

export const SourcePrefSchema = z
  .object({
    key: z.string(),
    label: z.string(),
    type: z.enum(['boolean', 'select', 'string', 'multi']),
    defaultValue: z.union([z.string(), z.boolean(), z.array(z.string())]).optional(),
    options: z.array(z.object({ value: z.string(), label: z.string() })).optional(),
    description: z.string().optional()
  })
  .superRefine((pref, ctx) => {
    if (pref.defaultValue === undefined) return
    if (pref.type === 'multi') {
      if (!Array.isArray(pref.defaultValue)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `defaultValue for 'multi' pref must be an array`
        })
      }
      return
    }
    if (pref.type === 'boolean') {
      if (typeof pref.defaultValue !== 'boolean') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `defaultValue for 'boolean' pref must be a boolean`
        })
      }
      return
    }
    if (typeof pref.defaultValue !== 'string') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `defaultValue for '${pref.type}' pref must be a string`
      })
    }
  })

/** Single safe filename — blocks directory traversal in `manifest.entry`. */
const SafeEntryFilenameSchema = z
  .string()
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/, 'entry must be a plain filename without path separators')
  .refine((value) => value !== '.' && value !== '..' && !value.includes('..'), {
    message: 'entry must not contain traversal segments'
  })

export const PluginManifestSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
  name: z.string(),
  version: z.string(),
  apiVersion: z.number(),
  lang: z.union([z.string(), z.array(z.string())]).optional(),
  nsfw: z.boolean().optional(),
  description: z.string().optional(),
  mediaTypes: z.array(MediaTypeSchema),
  entry: SafeEntryFilenameSchema,
  sourceIds: z.array(z.string()),
  prefs: z.array(SourcePrefSchema).optional()
})

export const StreamSourceSchemaArray = z.array(StreamSourceSchema)
