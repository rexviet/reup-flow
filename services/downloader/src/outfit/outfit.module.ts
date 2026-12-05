import { Module } from '@nestjs/common';
import { MulterModule, type MulterModuleOptions } from '@nestjs/platform-express';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ENV } from '../config/config.module';
import type { Env } from '../config/env';
import { DashboardModule } from '../dashboard/dashboard.module';
import { OutfitController } from './outfit.controller';
import { OutfitInternalController } from './outfit.internal.controller';
import { MAX_OUTFITS } from './outfit.schemas';
import { OutfitService } from './outfit.service';

/**
 * Multer writes uploads to a temp directory (never into memory: a result can be a 200 MB
 * video), and the service streams them on to storage. The upload limit is the image one;
 * the result route sets its own, larger one.
 */
export function outfitMulterOptions(env: Env): MulterModuleOptions {
  return {
    dest: join(tmpdir(), 'reup-outfit-uploads'),
    limits: { fileSize: env.OUTFIT_UPLOAD_MAX_BYTES, files: MAX_OUTFITS + 2, fields: 20 },
  };
}

/**
 * The dance outfit-change tool: dashboard routes, the worker's internal routes and the
 * workflow rules. `DB`, `ENV` and `STORAGE` come from global modules; the stored-file reader
 * from `DashboardModule`.
 */
@Module({
  imports: [DashboardModule, MulterModule.registerAsync({ inject: [ENV], useFactory: outfitMulterOptions })],
  controllers: [OutfitController, OutfitInternalController],
  providers: [OutfitService],
})
export class OutfitModule {}
