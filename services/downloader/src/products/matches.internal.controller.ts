import { Body, Controller, HttpCode, HttpStatus, Param, Post } from '@nestjs/common';
import { ZodValidationPipe } from '../jobs/zod-validation.pipe';
import { MatchesService } from './matches.service';
import { matchParamsSchema, matchResultBodySchema, type MatchResultBody } from './products.schemas';

/**
 * The host match worker's side. Behind the global `ApiKeyGuard` like every route; the
 * worker runs on the Mac and calls the loopback port.
 */
@Controller('internal/product-matches')
export class MatchesInternalController {
  constructor(private readonly matches: MatchesService) {}

  /** The oldest waiting request under a fresh claim and a 10-minute lease, or `{ match: null }`. */
  @Post('claim')
  @HttpCode(HttpStatus.OK)
  claim() {
    return this.matches.claim();
  }

  /** The matcher's output or its error; 409 when the claim is no longer current. */
  @Post(':id/result')
  @HttpCode(HttpStatus.OK)
  result(
    @Param(new ZodValidationPipe(matchParamsSchema)) params: { id: string },
    @Body(new ZodValidationPipe(matchResultBodySchema)) body: MatchResultBody,
  ) {
    return this.matches.result(params.id, body);
  }
}
