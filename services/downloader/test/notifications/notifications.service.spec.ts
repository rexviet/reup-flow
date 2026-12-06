/**
 * `NotificationsService.createNotification` validates the target before anything is
 * written: the web opens an `external` target in a new tab, so only an https URL on
 * douyin.com (or a subdomain) may reach the table.
 */
import type { NotificationsRepository } from '../../src/notifications/notifications.repository';
import type { NotificationDraft } from '../../src/notifications/notifiable';
import { NotificationsService } from '../../src/notifications/notifications.service';
import { decodeCursor, encodeCursor } from '../../src/notifications/notifications.schemas';

function setup() {
  const insert = jest.fn().mockResolvedValue(null);
  const repo = { insert } as unknown as NotificationsRepository;
  return { insert, service: new NotificationsService(repo) };
}

function external(url: string): NotificationDraft {
  return { kind: 'channel_new_video', dedupeKey: `k:${url}`, title: 't', body: '', target: { type: 'external', url } };
}

describe('createNotification target validation', () => {
  it.each([
    'javascript:alert(1)',
    'http://evil.com/video/1',
    'https://douyin.com.evil.com/video/1',
    'https://notdouyin.com/video/1',
    'http://www.douyin.com/video/1',
    'https://iesdouyin.com/video/1',
    'not a url',
  ])('rejects external %s without writing', async (url) => {
    const { insert, service } = setup();
    await expect(service.createNotification(external(url))).rejects.toThrow(/external/);
    expect(insert).not.toHaveBeenCalled();
  });

  it.each(['https://www.douyin.com/video/7300000000000000001', 'https://douyin.com/user/MS4w'])(
    'accepts external %s',
    async (url) => {
      const { insert, service } = setup();
      await service.createNotification(external(url));
      expect(insert).toHaveBeenCalledTimes(1);
    },
  );

  it('rejects an empty video or channel ref, and an empty title or dedupe key', async () => {
    const { insert, service } = setup();
    const base = { kind: 'attention', dedupeKey: 'k', title: 't', body: '' } as const;
    await expect(service.createNotification({ ...base, target: { type: 'video', awemeId: '' } })).rejects.toThrow();
    await expect(service.createNotification({ ...base, target: { type: 'channel', secUserId: ' ' } })).rejects.toThrow();
    await expect(
      service.createNotification({ ...base, title: '', target: { type: 'video', awemeId: '1' } }),
    ).rejects.toThrow();
    await expect(
      service.createNotification({ ...base, dedupeKey: '', target: { type: 'video', awemeId: '1' } }),
    ).rejects.toThrow();
    expect(insert).not.toHaveBeenCalled();
  });
});

describe('cursor', () => {
  it('round-trips (created_at, id) exactly to the millisecond', () => {
    const at = new Date('2026-12-06T01:02:03.456Z');
    const id = '0b6f7a52-6d0e-4a3f-9d8e-2b1c3d4e5f60';
    expect(decodeCursor(encodeCursor(at, id))).toEqual({ createdAt: at, id });
  });

  it.each([
    'garbage',
    Buffer.from('2026-12-06T01:02:03.456Z').toString('base64url'),
    Buffer.from('not-a-date|0b6f7a52-6d0e-4a3f-9d8e-2b1c3d4e5f60').toString('base64url'),
    Buffer.from('2026-12-06T01:02:03.456Z|not-a-uuid').toString('base64url'),
  ])('rejects malformed cursor %s', (cursor) => {
    expect(decodeCursor(cursor)).toBeNull();
  });
});
