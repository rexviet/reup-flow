import { Module } from '@nestjs/common';
import type { Pool } from 'pg';
import { PG_POOL } from '../db/db.module';
import { NOTIFIABLE } from './notifiable';
import { NotificationsController } from './notifications.controller';
import { NotificationsRepository } from './notifications.repository';
import { NotificationsService } from './notifications.service';

/**
 * Neutral module: the dashboard (HTTP) and a lane both import it, so nothing here
 * imports `src/lanes` (enforced by test/architecture/http-lane-boundary.spec.ts).
 * Flows that create notifications inject `NOTIFIABLE`; `PG_POOL` comes from the global
 * `DbModule`.
 */
@Module({
  controllers: [NotificationsController],
  providers: [
    { provide: NotificationsRepository, inject: [PG_POOL], useFactory: (pool: Pool) => new NotificationsRepository(pool) },
    NotificationsService,
    { provide: NOTIFIABLE, useExisting: NotificationsService },
  ],
  exports: [NOTIFIABLE, NotificationsService],
})
export class NotificationsModule {}
