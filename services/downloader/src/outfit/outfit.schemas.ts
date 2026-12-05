import { z } from 'zod';
import { PROVIDER_ID_PATTERN } from '../config/env';
import { INPUT_NODE_TYPES, SLOTS, WORK_NODE_TYPES } from './outfit-graph';

export const JOB_KINDS = ['image', 'video', 'frame', 'concat'] as const;
export type OutfitJobKind = (typeof JOB_KINDS)[number];
export const TRANSITIONS = ['cut', 'flash'] as const;
export type Transition = (typeof TRANSITIONS)[number];

/** Most outfits one project takes (one upload field each). */
export const MAX_OUTFITS = 20;
/** The database caps `outfit_jobs.error` at 2000 characters; a longer message is cut, not refused. */
export const MAX_ERROR_CHARS = 2000;
/** The `outfit_nodes.prompt` CHECK's limit. */
const MAX_PROMPT_CHARS = 20_000;
/** Canvas coordinates; far beyond any canvas, and finite (the column's CHECK lets NaN through). */
const MAX_COORD = 1_000_000;

/** Lowercased: storage keys and signed media tokens carry ids in lowercase. */
const uuidId = z
  .string()
  .uuid()
  .transform((s) => s.toLowerCase());

export const idParamsSchema = z.object({ id: uuidId }).strict();
export type IdParams = z.infer<typeof idParamsSchema>;

/** Postgres text cannot hold a NUL; refused here instead of failing in the database. */
const noNul = (s: string) => !s.includes('\u0000');
const name = z.string().trim().min(1).max(200).refine(noNul, { message: 'must not contain NUL' });

/** The text fields of the multipart create request; the files come through multer. */
export const createProjectBodySchema = z.object({ name }).strict();
export type CreateProjectBody = z.infer<typeof createProjectBodySchema>;

const prompt = z.string().max(MAX_PROMPT_CHARS).refine(noNul, { message: 'must not contain NUL' });
const providerId = z.string().regex(PROVIDER_ID_PATTERN);
const coord = z.number().finite().min(-MAX_COORD).max(MAX_COORD);
/** A coordinate sent as a multipart text field. */
const formCoord = z.string().trim().min(1).pipe(z.coerce.number().finite().min(-MAX_COORD).max(MAX_COORD));

export const patchProjectBodySchema = z
  .object({
    name,
    image_provider: providerId,
    video_provider: providerId,
  })
  .partial()
  .strict()
  .refine((b) => Object.keys(b).length > 0, { message: 'nothing to change' });
export type PatchProjectBody = z.infer<typeof patchProjectBodySchema>;

/** JSON: a work node. `prompt` only on `image` and `video`; without one they get the default. */
export const createWorkNodeBodySchema = z
  .object({ type: z.enum(WORK_NODE_TYPES), x: coord, y: coord, prompt: prompt.optional() })
  .strict();
export type CreateWorkNodeBody = z.infer<typeof createWorkNodeBodySchema>;

/** Multipart text fields of an input node; the image comes as `file`. */
export const createInputNodeBodySchema = z
  .object({ type: z.enum(INPUT_NODE_TYPES), x: formCoord, y: formCoord })
  .strict();
export type CreateInputNodeBody = z.infer<typeof createInputNodeBodySchema>;

/** None of these resets anything downstream. */
export const patchNodeBodySchema = z
  .object({ x: coord, y: coord, prompt, transition: z.enum(TRANSITIONS).nullable() })
  .partial()
  .strict()
  .refine((b) => Object.keys(b).length > 0, { message: 'nothing to change' });
export type PatchNodeBody = z.infer<typeof patchNodeBodySchema>;

export const createEdgeBodySchema = z
  .object({ source_id: uuidId, target_id: uuidId, slot: z.enum(SLOTS) })
  .strict();
export type CreateEdgeBody = z.infer<typeof createEdgeBodySchema>;

/** The full new order of a join's clip edges. */
export const clipOrderBodySchema = z
  .object({ edge_ids: z.array(uuidId).min(1).max(200) })
  .strict();
export type ClipOrderBody = z.infer<typeof clipOrderBodySchema>;

/** `null` removes the cut: the frame node then has no frame. */
export const cutBodySchema = z
  .object({ seconds: z.number().finite().positive().nullable() })
  .strict();
export type CutBody = z.infer<typeof cutBodySchema>;

// ---- worker side ----

/** An empty request body arrives as `undefined`; that is a claim for any kind. */
export const claimBodySchema = z
  .object({ kinds: z.array(z.enum(JOB_KINDS)).min(1).max(JOB_KINDS.length).optional() })
  .strict()
  .optional()
  .transform((b) => b ?? {});
export type ClaimBody = z.infer<typeof claimBodySchema>;

export const inputParamsSchema = z
  .object({ id: uuidId, index: z.coerce.number().int().min(0).max(99) })
  .strict();
export type InputParams = z.infer<typeof inputParamsSchema>;

export const claimQuerySchema = z.object({ claim: z.string().uuid() }).strict();
export type ClaimQuery = z.infer<typeof claimQuerySchema>;

export const heartbeatBodySchema = z.object({ claim: z.string().uuid() }).strict();
export type HeartbeatBody = z.infer<typeof heartbeatBodySchema>;

/** A provider's task id: opaque, but it goes into the provider's URL path. Same rule as the column's CHECK. */
export const PROVIDER_TASK_ID_PATTERN = /^[A-Za-z0-9._:-]{1,200}$/;

/** The paid task a video job's worker submitted, reported right after submit. */
export const providerTaskBodySchema = z
  .object({ claim: z.string().uuid(), task_id: z.string().regex(PROVIDER_TASK_ID_PATTERN) })
  .strict();
export type ProviderTaskBody = z.infer<typeof providerTaskBodySchema>;

/** The worker's error, as JSON: the provider's message, cut to what the column holds. */
export const resultErrorBodySchema = z
  .object({
    claim: z.string().uuid(),
    error: z
      .string()
      .min(1)
      .transform((e) => e.slice(0, MAX_ERROR_CHARS)),
  })
  .strict();
export type ResultErrorBody = z.infer<typeof resultErrorBodySchema>;

/** What ffprobe says about the output; the mime type is the server's, from the file's bytes. */
export const outputMetaSchema = z
  .object({
    width: z.number().int().positive().optional(),
    height: z.number().int().positive().optional(),
    duration: z.number().finite().positive().optional(),
    fps: z.number().finite().positive().optional(),
  })
  .strict();
export type OutputMeta = z.infer<typeof outputMetaSchema>;

/** The text fields of a multipart result: the claim and `meta` as a JSON string. */
export const resultFileBodySchema = z
  .object({
    claim: z.string().uuid(),
    meta: z
      .string()
      .max(10_000)
      .transform((raw, ctx) => {
        try {
          return JSON.parse(raw) as unknown;
        } catch {
          ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'meta must be JSON' });
          return z.NEVER;
        }
      })
      .pipe(outputMetaSchema)
      .optional()
      .transform((m) => m ?? {}),
  })
  .strict();
export type ResultFileBody = z.infer<typeof resultFileBodySchema>;
