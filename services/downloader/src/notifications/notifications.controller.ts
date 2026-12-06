import { Body, Controller, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import { ZodValidationPipe } from '../jobs/zod-validation.pipe';
import {
  listNotificationsQuerySchema,
  notificationIdSchema,
  readAllBodySchema,
  type ListNotificationsQuery,
  type ReadAllBody,
} from './notifications.schemas';
import { NotificationsService, type NotificationPage } from './notifications.service';

/** Behind the app-wide `X-Api-Key` guard, like `api/dashboard`. */
@Controller('api/notifications')
export class NotificationsController {
  constructor(private readonly notifications: NotificationsService) {}

  @Get()
  list(@Query(new ZodValidationPipe(listNotificationsQuerySchema)) query: ListNotificationsQuery): Promise<NotificationPage> {
    return this.notifications.list(query);
  }

  @Post('read-all')
  @HttpCode(200)
  readAll(@Body(new ZodValidationPipe(readAllBodySchema)) body: ReadAllBody): Promise<{ updated: number }> {
    return this.notifications.markAllRead(body.as_of);
  }

  @Post(':id/read')
  @HttpCode(200)
  read(@Param('id', new ZodValidationPipe(notificationIdSchema)) id: string): Promise<{ id: string; read_at: string }> {
    return this.notifications.markRead(id);
  }
}
