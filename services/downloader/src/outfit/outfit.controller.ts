import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Put,
  UploadedFile,
  UploadedFiles,
  UseInterceptors,
} from '@nestjs/common';
import { FileFieldsInterceptor, FileInterceptor } from '@nestjs/platform-express';
import { ZodValidationPipe } from '../jobs/zod-validation.pipe';
import {
  clipOrderBodySchema,
  createEdgeBodySchema,
  createInputNodeBodySchema,
  createProjectBodySchema,
  createWorkNodeBodySchema,
  cutBodySchema,
  idParamsSchema,
  MAX_OUTFITS,
  patchNodeBodySchema,
  patchProjectBodySchema,
  type ClipOrderBody,
  type CreateEdgeBody,
  type CreateInputNodeBody,
  type CreateProjectBody,
  type CreateWorkNodeBody,
  type CutBody,
  type IdParams,
  type PatchNodeBody,
  type PatchProjectBody,
} from './outfit.schemas';
import { OutfitService, removeTempFiles, type UploadedFile as Upload, type UploadedProjectFiles } from './outfit.service';

const idPipe = new ZodValidationPipe(idParamsSchema);

/** The `#/outfit` tab. Behind the global `ApiKeyGuard`; media comes through `media-links/outfit`. */
@Controller('api/dashboard/outfit')
export class OutfitController {
  constructor(private readonly outfit: OutfitService) {}

  /**
   * Multipart: `name`, one `character`, the `outfits` in order (the field repeated, as
   * `outfits` or `outfits[]`), and an
   * optional `background`. Images only; each at most `OUTFIT_UPLOAD_MAX_BYTES` (413 above).
   */
  @Post('projects')
  @UseInterceptors(
    FileFieldsInterceptor([
      { name: 'character', maxCount: 1 },
      { name: 'outfits', maxCount: MAX_OUTFITS },
      // The same field as browsers' FormData often names a list.
      { name: 'outfits[]', maxCount: MAX_OUTFITS },
      { name: 'background', maxCount: 1 },
    ]),
  )
  async create(@UploadedFiles() files: (UploadedProjectFiles & { 'outfits[]'?: Upload[] }) | undefined, @Body() rawBody: unknown) {
    const outfits = [...(files?.outfits ?? []), ...(files?.['outfits[]'] ?? [])];
    const all = [...(files?.character ?? []), ...outfits, ...(files?.background ?? [])];
    try {
      // One name or the other, not both: two lists could not be put in one order.
      if (files?.outfits?.length && files['outfits[]']?.length) {
        throw new BadRequestException(['outfits: send the outfits under one field name']);
      }
      // Validated here rather than by a parameter pipe, so a refused body still frees the files.
      const body = new ZodValidationPipe(createProjectBodySchema).transform(rawBody ?? {}) as CreateProjectBody;
      return await this.outfit.createProject(body, { ...files, outfits });
    } finally {
      await removeTempFiles(all);
    }
  }

  @Get('projects')
  list() {
    return this.outfit.listProjects();
  }

  @Get('projects/:id')
  get(@Param(idPipe) params: IdParams) {
    return this.outfit.getProject(params.id);
  }

  /** Name or providers. Jobs already queued keep what they were given. */
  @Patch('projects/:id')
  patch(@Param(idPipe) params: IdParams, @Body(new ZodValidationPipe(patchProjectBodySchema)) body: PatchProjectBody) {
    return this.outfit.patchProject(params.id, body);
  }

  @Delete('projects/:id')
  remove(@Param(idPipe) params: IdParams) {
    return this.outfit.deleteProject(params.id);
  }

  /** The default prompts, by name; the canvas picks one for a node's wiring. */
  @Get('prompt-defaults')
  promptDefaults() {
    return this.outfit.promptDefaults();
  }

  /**
   * JSON `{ type, x, y, prompt? }` for an `image`, `video`, `frame` or `concat` node, or
   * multipart `type`, `x`, `y` and `file` for a `character`, `outfit` or `background` node.
   */
  @Post('projects/:id/nodes')
  // No options of its own: they would replace the module's whole `limits`, size cap included.
  @UseInterceptors(FileInterceptor('file'))
  async createNode(@Param() rawParams: unknown, @UploadedFile() file: Upload | undefined, @Body() rawBody: unknown) {
    try {
      // Validated here rather than by parameter pipes, so a refused request still frees the file.
      const params = new ZodValidationPipe(idParamsSchema).transform(rawParams) as IdParams;
      const type = (rawBody as { type?: unknown } | undefined)?.type;
      if (file || type === 'character' || type === 'outfit' || type === 'background') {
        const body = new ZodValidationPipe(createInputNodeBodySchema).transform(rawBody ?? {}) as CreateInputNodeBody;
        return await this.outfit.createInputNode(params.id, body, file);
      }
      const body = new ZodValidationPipe(createWorkNodeBodySchema).transform(rawBody ?? {}) as CreateWorkNodeBody;
      return await this.outfit.createWorkNode(params.id, body);
    } finally {
      await removeTempFiles([file]);
    }
  }

  /** Position, prompt or transition; resets nothing. */
  @Patch('nodes/:id')
  patchNode(@Param(idPipe) params: IdParams, @Body(new ZodValidationPipe(patchNodeBodySchema)) body: PatchNodeBody) {
    return this.outfit.patchNode(params.id, body);
  }

  /** 409 while the node has an open job. */
  @Delete('nodes/:id')
  removeNode(@Param(idPipe) params: IdParams) {
    return this.outfit.deleteNode(params.id);
  }

  @Post('projects/:id/edges')
  createEdge(@Param(idPipe) params: IdParams, @Body(new ZodValidationPipe(createEdgeBodySchema)) body: CreateEdgeBody) {
    return this.outfit.createEdge(params.id, body);
  }

  @Delete('edges/:id')
  removeEdge(@Param(idPipe) params: IdParams) {
    return this.outfit.deleteEdge(params.id);
  }

  @Put('nodes/:id/clips')
  clips(@Param(idPipe) params: IdParams, @Body(new ZodValidationPipe(clipOrderBodySchema)) body: ClipOrderBody) {
    return this.outfit.setClipOrder(params.id, body.edge_ids);
  }

  /** The only route that queues paid work: one job of an image, video or join node. */
  @Post('nodes/:id/run')
  run(@Param(idPipe) params: IdParams) {
    return this.outfit.run(params.id);
  }

  @Put('nodes/:id/cut')
  cut(@Param(idPipe) params: IdParams, @Body(new ZodValidationPipe(cutBodySchema)) body: CutBody) {
    return this.outfit.setCut(params.id, body.seconds);
  }

  @Post('jobs/:id/accept')
  @HttpCode(HttpStatus.OK)
  accept(@Param(idPipe) params: IdParams) {
    return this.outfit.accept(params.id);
  }

  @Post('jobs/:id/cancel')
  @HttpCode(HttpStatus.OK)
  cancel(@Param(idPipe) params: IdParams) {
    return this.outfit.cancel(params.id);
  }
}
