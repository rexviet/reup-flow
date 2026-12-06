import type { Notification } from '../db/schema';

/** Where clicking a notification takes the user. */
export type NotificationTarget =
  | { type: 'video'; awemeId: string }
  | { type: 'channel'; secUserId: string }
  | { type: 'external'; url: string };

export interface NotificationDraft {
  kind: 'attention' | 'channel_new_video';
  /** One event makes one notification: a second draft with the same key is dropped. */
  dedupeKey: string;
  title: string;
  body: string;
  target: NotificationTarget;
}

/**
 * The one way any flow (the attention sweep, the follow poll) creates a notification.
 * Flows depend on this token, not on `NotificationsService`.
 */
export interface INotifiable {
  /** Idempotent by dedupeKey; returns null when the notification already exists. */
  createNotification(draft: NotificationDraft): Promise<Notification | null>;
}

export const NOTIFIABLE = Symbol('NOTIFIABLE');
