import { Module } from '@nestjs/common';
import type { DashboardTemporal } from '../workspace/workspace.dashboard-reader';
import { DASHBOARD_TEMPORAL } from '../workspace/workspace.tokens';
import { WorkspaceModule } from '../workspace/workspace.module';
import { ENV } from '../config/config.module';
import type { Env } from '../config/env';
import { CookieService } from '../cookie/cookie.service';
import { AutoQueueController } from './auto-queue.controller';
import { DashboardActionsController } from './dashboard.actions.controller';
import { DashboardActionsService } from './dashboard.actions';
import type { Pool } from 'pg';
import { PG_POOL } from '../db/db.module';
import { createS3MediaReader, DashboardMediaService, MEDIA_READER, type MediaReader } from './dashboard.media';
import { DashboardMediaController } from './dashboard.media.controller';
import { createStoredFileReader, STORED_FILE_READER } from './stored-file-reader';
import { DashboardController } from './dashboard.controller';
import { DashboardHealthService } from './dashboard.health.service';
import { DashboardRepository } from './dashboard.repository';
import { DashboardService } from './dashboard.service';
import { ProfilesController } from './profiles.controller';
import { NOTIFIABLE, type INotifiable } from '../notifications/notifiable';
import { NotificationsModule } from '../notifications/notifications.module';
import { NotificationsService } from '../notifications/notifications.service';
import { AttentionNotifier } from './attention.notifier';

/**
 * The read side of the dashboard. Temporal reaches it only through the reader
 * `WorkspaceModule` exports, so nothing here imports the Temporal SDK.
 * `ENV`, `PG_POOL`, `REDIS` and the task-queue probe come from global modules.
 */
@Module({
  imports: [WorkspaceModule, NotificationsModule],
  controllers: [
    DashboardController,
    DashboardActionsController,
    DashboardMediaController,
    ProfilesController,
    AutoQueueController,
  ],
  providers: [
    DashboardRepository,
    CookieService,
    DashboardHealthService,
    DashboardActionsService,
    {
      provide: DashboardMediaService,
      inject: [PG_POOL, ENV, MEDIA_READER, STORED_FILE_READER],
      useFactory: (pool: Pool, env: Env, reader: MediaReader | null, stored: MediaReader) =>
        new DashboardMediaService(pool, env, reader, Date.now, stored),
    },
    { provide: MEDIA_READER, inject: [ENV], useFactory: createS3MediaReader },
    { provide: STORED_FILE_READER, inject: [ENV, MEDIA_READER], useFactory: createStoredFileReader },
    {
      provide: DashboardService,
      inject: [DashboardRepository, DASHBOARD_TEMPORAL, ENV],
      useFactory: (repo: DashboardRepository, temporal: DashboardTemporal, env: Env) =>
        new DashboardService(repo, temporal, env.DASHBOARD_STUCK_MINUTES),
    },
    {
      // Sweeps attention into notifications every NOTIFY_SWEEP_SECONDS (0 turns it off).
      provide: AttentionNotifier,
      inject: [DashboardService, NOTIFIABLE, NotificationsService, ENV],
      useFactory: (dashboard: DashboardService, notifiable: INotifiable, notifications: NotificationsService, env: Env) =>
        new AttentionNotifier(dashboard, notifiable, notifications, env.NOTIFY_SWEEP_SECONDS * 1000),
    },
  ],
  // The collection cover preview reads review manifests and signs source links with these;
  // the outfit worker routes read their inputs through the stored-file reader.
  exports: [DashboardMediaService, MEDIA_READER, STORED_FILE_READER],
})
export class DashboardModule {}
