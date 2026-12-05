import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Logger,
  Param,
  Post,
  Query,
  Res,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Response } from 'express';
import { pipeline } from 'node:stream';
import { ZodValidationPipe } from '../jobs/zod-validation.pipe';
import {
  claimBodySchema,
  claimQuerySchema,
  heartbeatBodySchema,
  idParamsSchema,
  inputParamsSchema,
  providerTaskBodySchema,
  resultErrorBodySchema,
  resultFileBodySchema,
  type ClaimBody,
  type ClaimQuery,
  type HeartbeatBody,
  type IdParams,
  type InputParams,
  type ProviderTaskBody,
  type ResultErrorBody,
  type ResultFileBody,
} from './outfit.schemas';
import { OUTFIT_RESULT_MAX_BYTES, OutfitService, removeTempFiles, type UploadedFile as Upload } from './outfit.service';

const log = new Logger('OutfitInternal');

/**
 * The host outfit worker's side, behind the global `ApiKeyGuard`. Media moves only through
 * these routes, so the worker never holds storage credentials.
 */
@Controller('internal/outfit-jobs')
export class OutfitInternalController {
  constructor(private readonly outfit: OutfitService) {}

  /** The oldest waiting job (of `kinds`, if given) under a fresh claim and a 30-minute lease, or `{ job: null }`. */
  @Post('claim')
  @HttpCode(HttpStatus.OK)
  claim(@Body(new ZodValidationPipe(claimBodySchema)) body: ClaimBody) {
    return this.outfit.claim(body);
  }

  /** Streams input file `index` of the job, only under its current claim (409 otherwise). */
  @Get(':id/inputs/:index')
  async input(
    @Param(new ZodValidationPipe(inputParamsSchema)) params: InputParams,
    @Query(new ZodValidationPipe(claimQuerySchema)) query: ClaimQuery,
    @Res() res: Response,
  ): Promise<void> {
    const { object, contentType } = await this.outfit.openInput(params.id, params.index, query.claim);
    res.status(200);
    res.setHeader('Content-Type', contentType);
    if (object.contentLength !== undefined) res.setHeader('Content-Length', String(object.contentLength));
    pipeline(object.body, res, (err) => {
      if (err && (err as { code?: string }).code !== 'ERR_STREAM_PREMATURE_CLOSE') {
        log.warn(`outfit input stream failed: ${err.name}: ${err.message}`);
      }
    });
  }

  /**
   * Multipart `claim`, `file` and `meta` (JSON: width, height, duration, fps) for an output,
   * or JSON `{ claim, error }` for a failure. 409 when the claim is no longer current; a job
   * cancelled while it ran answers `{ state: 'cancelled' }` and keeps nothing.
   */
  @Post(':id/result')
  @HttpCode(HttpStatus.OK)
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: OUTFIT_RESULT_MAX_BYTES, files: 1 } }))
  async result(
    @Param() rawParams: unknown,
    @UploadedFile() file: Upload | undefined,
    @Body() rawBody: unknown,
  ) {
    try {
      // Validated here rather than by parameter pipes: multer has already written the file,
      // and a refused request must still free it.
      const params = new ZodValidationPipe(idParamsSchema).transform(rawParams) as IdParams;
      if (file) {
        const body = new ZodValidationPipe(resultFileBodySchema).transform(rawBody ?? {}) as ResultFileBody;
        return await this.outfit.resultFile(params.id, body, file);
      }
      const body = new ZodValidationPipe(resultErrorBodySchema).transform(rawBody ?? {}) as ResultErrorBody;
      return await this.outfit.resultError(params.id, body);
    } finally {
      await removeTempFiles([file]);
    }
  }

  /**
   * The provider task id a video job's worker just submitted (`{ claim, task_id }`), stored
   * under the current claim only. A job claimed again after its lease ran out comes back with
   * it, so the paid task is resumed, not submitted again. 409 for a stale claim, a job that is
   * not a video, or another task id already stored.
   */
  @Post(':id/provider-task')
  @HttpCode(HttpStatus.OK)
  providerTask(
    @Param(new ZodValidationPipe(idParamsSchema)) params: IdParams,
    @Body(new ZodValidationPipe(providerTaskBodySchema)) body: ProviderTaskBody,
  ) {
    return this.outfit.recordProviderTask(params.id, body);
  }

  /** Extends the lease during a long provider poll; 409 once the claim is gone (cancelled included). */
  @Post(':id/heartbeat')
  @HttpCode(HttpStatus.OK)
  heartbeat(
    @Param(new ZodValidationPipe(idParamsSchema)) params: IdParams,
    @Body(new ZodValidationPipe(heartbeatBodySchema)) body: HeartbeatBody,
  ) {
    return this.outfit.heartbeat(params.id, body.claim);
  }
}
