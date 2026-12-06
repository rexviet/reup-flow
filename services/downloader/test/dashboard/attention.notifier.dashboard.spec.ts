/**
 * The sweep through the real `DashboardService` and `DashboardRepository` on a scratch
 * database with both schemas: a video that failed to download becomes a notification the
 * list API returns, and clears once the video downloads. Temporal is a fake with no open
 * workflows, the only source not available on the test Postgres.
 */
import type { Pool } from 'pg';
import { AttentionNotifier } from '../../src/dashboard/attention.notifier';
import { DashboardRepository } from '../../src/dashboard/dashboard.repository';
import { DashboardService } from '../../src/dashboard/dashboard.service';
import { NotificationsRepository } from '../../src/notifications/notifications.repository';
import { NotificationsService } from '../../src/notifications/notifications.service';
import type { DashboardTemporal } from '../../src/workspace/workspace.dashboard-reader';
import { channelCollection } from '../support/collections';
import { createScratchDatabase, type ScratchDatabase } from '../support/localization-db';

jest.setTimeout(60_000);

const temporal: DashboardTemporal = {
  listOpenLocalizationIds: async () => [],
  workflowStatus: async () => 'running',
  pendingActivities: async () => [],
  inspect: async () => null,
};

let scratch: ScratchDatabase;
let pool: Pool;

beforeAll(async () => {
  scratch = await createScratchDatabase();
  pool = scratch.pool;
});
afterAll(() => scratch.drop());

it('a failed download becomes a listed notification and resolves after the video downloads', async () => {
  await pool.query(`INSERT INTO profiles (sec_user_id, nickname) VALUES ('chA', 'Kênh A')`);
  await pool.query(
    `INSERT INTO videos (aweme_id, sec_user_id, create_time, status, collection_id)
     VALUES ('7300000000000000009', 'chA', now(), 'failed', $1)`,
    [await channelCollection(pool, 'chA')],
  );
  const notifications = new NotificationsService(new NotificationsRepository(pool));
  const dashboard = new DashboardService(new DashboardRepository(pool), temporal, 30);
  const notifier = new AttentionNotifier(dashboard, notifications, notifications, 0);

  expect(await notifier.tick()).toBe('ran');
  const page = await notifications.list({ limit: 10 });
  expect(page.unread_count).toBe(1);
  expect(page.items).toEqual([
    expect.objectContaining({
      kind: 'attention',
      title: 'Tải video thất bại.',
      body: 'Xem lỗi tải và thử tải lại. Kênh: Kênh A.',
      target: { type: 'video', ref: '7300000000000000009' },
      read_at: null,
      resolved_at: null,
    }),
  ]);

  await pool.query(`UPDATE videos SET status = 'done' WHERE aweme_id = '7300000000000000009'`);
  expect(await notifier.tick()).toBe('ran');
  const after = await notifications.list({ limit: 10 });
  expect(after.unread_count).toBe(0);
  expect(after.items[0].resolved_at).not.toBeNull();
});
