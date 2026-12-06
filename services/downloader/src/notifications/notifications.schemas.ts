import { z } from 'zod';
import type { ListCursor } from './notifications.repository';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** `base64url(created_at ISO + '|' + id)` of the last item on a page. */
export function encodeCursor(createdAt: Date, id: string): string {
  return Buffer.from(`${createdAt.toISOString()}|${id}`).toString('base64url');
}

/** Null for anything that is not a cursor this service made. */
export function decodeCursor(cursor: string): ListCursor | null {
  const [at, id, ...rest] = Buffer.from(cursor, 'base64url').toString('utf8').split('|');
  if (rest.length > 0 || !at || !id || !UUID.test(id)) return null;
  const createdAt = new Date(at);
  if (Number.isNaN(createdAt.getTime()) || createdAt.toISOString() !== at) return null;
  return { createdAt, id };
}

export const listNotificationsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(10),
  before: z
    .string()
    .optional()
    .transform((value, ctx) => {
      if (value === undefined) return undefined;
      const cursor = decodeCursor(value);
      if (!cursor) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'before is not a valid cursor' });
        return z.NEVER;
      }
      return cursor;
    }),
});
export type ListNotificationsQuery = z.infer<typeof listNotificationsQuerySchema>;

export const notificationIdSchema = z.string().uuid('id must be a valid UUID');

export const readAllBodySchema = z
  .object({ as_of: z.string().datetime({ offset: true }).transform((v) => new Date(v)) })
  .strict();
export type ReadAllBody = z.infer<typeof readAllBodySchema>;
