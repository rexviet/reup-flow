import { Body, Controller, Get, HttpCode, HttpStatus, Param, Post, Query } from '@nestjs/common';
import { ZodValidationPipe } from '../jobs/zod-validation.pipe';
import { MatchesService } from './matches.service';
import {
  approveBodySchema,
  createMatchBodySchema,
  listMatchesQuerySchema,
  matchParamsSchema,
  type ApproveBody,
  type CreateMatchBody,
  type ListMatchesQuery,
} from './products.schemas';

/** Match requests as the product and review pages see them. */
@Controller('api/products/matches')
export class MatchesController {
  constructor(private readonly matches: MatchesService) {}

  /** Opens a request (or answers the one already open for this product); the host worker picks it up. */
  @Post()
  create(@Body(new ZodValidationPipe(createMatchBodySchema)) body: CreateMatchBody) {
    return this.matches.create(body);
  }

  @Get()
  list(@Query(new ZodValidationPipe(listMatchesQuerySchema)) query: ListMatchesQuery) {
    return this.matches.list(query.item_id, query.limit);
  }

  /** State and ranked candidates, each with a short-lived signed cover link. */
  @Get(':id')
  get(@Param(new ZodValidationPipe(matchParamsSchema)) params: { id: string }) {
    return this.matches.get(params.id);
  }

  /** Queues the ticked videos into the product's collection, localization on. */
  @Post(':id/approve')
  @HttpCode(HttpStatus.OK)
  approve(
    @Param(new ZodValidationPipe(matchParamsSchema)) params: { id: string },
    @Body(new ZodValidationPipe(approveBodySchema)) body: ApproveBody,
  ) {
    return this.matches.approve(params.id, body.aweme_ids);
  }
}
