import { Module } from '@nestjs/common';
import { ENV } from '../config/config.module';
import type { Env } from '../config/env';
import { DashboardModule } from '../dashboard/dashboard.module';
import { VideosService } from '../videos/videos.service';
import { AddLiveTagClient } from './addlivetag.client';
import { fetchCover, type CoverFetcher } from './cover-fetch';
import { MatchesController } from './matches.controller';
import { MatchesInternalController } from './matches.internal.controller';
import { COVER_FETCHER, MatchesService } from './matches.service';
import { ADDLIVETAG_CLIENT, ProductsController } from './products.controller';

/**
 * Product suggestions (addlivetag), match requests for the host worker, and approval
 * into a product collection. `DB`, `ENV`, `STORAGE` and the parser come from global
 * modules; the cover link signer from `DashboardModule`. `VideosService` holds no state,
 * so this module provides its own instance instead of widening `VideosModule`'s exports.
 */
@Module({
  imports: [DashboardModule],
  controllers: [ProductsController, MatchesController, MatchesInternalController],
  providers: [
    MatchesService,
    VideosService,
    {
      provide: ADDLIVETAG_CLIENT,
      inject: [ENV],
      useFactory: (env: Env) => new AddLiveTagClient(env.ADD_LIVE_TAG_API_KEY),
    },
    { provide: COVER_FETCHER, useValue: ((url: string) => fetchCover(url)) satisfies CoverFetcher },
  ],
})
export class ProductsModule {}
