import { Body, Controller, Inject, NotFoundException, Param, Patch } from '@nestjs/common';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { z } from 'zod';
import { DB } from '../db/db.module';
import * as schema from '../db/schema';
import { ZodValidationPipe } from '../jobs/zod-validation.pipe';
import { setProfileSwitches } from './intake.repository';

export const patchProfileSchema = z
  .object({ auto_localize: z.boolean().optional(), followed: z.boolean().optional() })
  .refine((b) => b.auto_localize !== undefined || b.followed !== undefined, {
    message: 'give auto_localize or followed',
  });
export type PatchProfileDto = z.infer<typeof patchProfileSchema>;

export interface ProfileSwitchesResponse {
  sec_user_id: string;
  auto_localize: boolean;
  followed: boolean;
}

/**
 * Channel-level switches the dashboard flips. `auto_localize` only affects videos that
 * finish later; `followed` makes the follow lane poll the channel for new videos.
 */
@Controller('api/profiles')
export class ProfilesController {
  constructor(@Inject(DB) private readonly db: NodePgDatabase<typeof schema>) {}

  @Patch(':secUserId')
  async patch(
    @Param('secUserId') secUserId: string,
    @Body(new ZodValidationPipe(patchProfileSchema)) body: PatchProfileDto,
  ): Promise<ProfileSwitchesResponse> {
    const now = await setProfileSwitches(this.db, secUserId, {
      autoLocalize: body.auto_localize,
      followed: body.followed,
    });
    if (!now) throw new NotFoundException(`profile ${secUserId} not found`);
    return { sec_user_id: secUserId, auto_localize: now.autoLocalize, followed: now.followed };
  }
}
