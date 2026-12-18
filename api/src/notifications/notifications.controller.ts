import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  HttpStatus,
  NotFoundException,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { NotificationsService, OPTIONAL_NOTIFICATION_CATEGORIES, MANDATORY_NOTIFICATION_CATEGORIES } from './notifications.service';
import { DeliveryChannel, DeliveryReceiptError } from './delivery-receipts';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { ApiTags, ApiBearerAuth } from '@nestjs/swagger';
import { AuthenticatedRequest } from '../common/interfaces/authenticated-request.interface';
import { Role } from '../auth/rbac';

/** Inbox that system services (recovery, partial failures) notify. */
export const ADMIN_INBOX = 'admin';

@ApiTags('notifications')
@ApiBearerAuth()
@Controller('notifications')
@UseGuards(JwtAuthGuard)
export class NotificationsController {
  constructor(private readonly notificationsService: NotificationsService) {}

  // Notifications are keyed by the authenticated wallet (JwtStrategy sets
  // walletAddress); maintainers also read the shared admin inbox.
  private inboxes(req: AuthenticatedRequest): string[] {
    const inboxes = [req.user.walletAddress];
    if (req.user.roles?.includes(Role.MAINTAINER)) inboxes.push(ADMIN_INBOX);
    return inboxes;
  }

  @Get('preferences')
  getPreferences(@Req() req: AuthenticatedRequest) {
    return {
      optional: this.notificationsService.getPreferences(req.user.walletAddress),
      mandatory: MANDATORY_NOTIFICATION_CATEGORIES,
      optionalCategories: OPTIONAL_NOTIFICATION_CATEGORIES,
    };
  }

  @Patch('preferences')
  setPreferences(@Req() req: AuthenticatedRequest, @Body() body: unknown) {
    return this.notificationsService.setPreferences(req.user.walletAddress, body);
  }

  @Get('decisions')
  async getDecisions(@Req() req: AuthenticatedRequest) {
    return (await Promise.all(this.inboxes(req).map(inbox => this.notificationsService.getDecisions(inbox)))).flat();
  }

  /**
   * Durable audit trail of every preference change the user (or an admin
   * acting on their behalf) has made.  Mandatory categories are immutable
   * and never appear here; they are permanently visible in `GET /decisions`.
   */
  @Get('preferences/history')
  async getPreferenceHistory(@Req() req: AuthenticatedRequest) {
    return this.notificationsService.getPreferenceHistory(req.user.walletAddress);
  }

  /**
   * The inbox, newest first. `?unread=true` and `?type=` filter explicitly;
   * without them the read flag removes nothing, so a caller always knows
   * whether it is looking at everything or a subset.
   */
  @Get()
  getNotifications(
    @Req() req: AuthenticatedRequest,
    @Query('unread') unread?: string,
    @Query('type') type?: string,
  ) {
    const query = { unreadOnly: unread === 'true', type };
    return this.inboxes(req)
      .flatMap((inbox) => this.notificationsService.getNotifications(inbox, query))
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  }

  /** Unread badge count across the caller's inboxes. */
  @Get('unread-count')
  unreadCount(@Req() req: AuthenticatedRequest): { unread: number } {
    const unread = this.inboxes(req).reduce(
      (total, inbox) => total + this.notificationsService.countUnread(inbox),
      0,
    );
    return { unread };
  }

  @Post(':id/read')
  markAsRead(@Param('id') id: string, @Req() req: AuthenticatedRequest) {
    for (const inbox of this.inboxes(req)) {
      const notification = this.notificationsService.markAsRead(inbox, id);
      if (notification) return notification;
    }
    throw new NotFoundException('Notification not found');
  }

  private isAdmin(req: AuthenticatedRequest): boolean {
    return Boolean(
      req.user.roles?.includes(Role.MAINTAINER) || req.user.roles?.includes('admin'),
    );
  }

  private actorFrom(req: AuthenticatedRequest): { id: string; isAdmin: boolean } {
    return { id: req.user.walletAddress, isAdmin: this.isAdmin(req) };
  }

  private rethrowReceiptError(err: unknown): never {
    if (err instanceof DeliveryReceiptError) {
      switch (err.code) {
        case 'forbidden':
          throw new ForbiddenException(err.message);
        case 'not_found':
          throw new NotFoundException(err.message);
        case 'conflict':
        case 'dead_lettered':
        case 'backoff':
          throw new ConflictException(err.message);
        case 'invalid':
          throw new BadRequestException(err.message);
      }
    }
    throw err;
  }

  /**
   * Delivery receipts for the caller (or any `?userId=` for maintainers) (#718).
   */
  @Get('receipts')
  getDeliveryReceipts(
    @Req() req: AuthenticatedRequest,
    @Query('userId') userId?: string,
  ) {
    const targetUser = userId?.trim() || req.user.walletAddress;
    try {
      return this.notificationsService.getDeliveryReceipts(targetUser, this.actorFrom(req));
    } catch (err) {
      this.rethrowReceiptError(err);
    }
  }

  /** Per-status delivery receipt summary for the caller (or target user for maintainers) (#718). */
  @Get('receipts/summary')
  getDeliveryReceiptSummary(
    @Req() req: AuthenticatedRequest,
    @Query('userId') userId?: string,
  ) {
    const targetUser = userId?.trim() || req.user.walletAddress;
    try {
      return this.notificationsService.getDeliveryReceiptSummary(targetUser, this.actorFrom(req));
    } catch (err) {
      this.rethrowReceiptError(err);
    }
  }

  /** Claim a deduplicated delivery slot across channels (maintainer/admin only) (#718). */
  @Post('receipts/begin')
  @HttpCode(HttpStatus.OK)
  beginChannelDelivery(
    @Req() req: AuthenticatedRequest,
    @Body() body: { userId: string; eventId: string; channel: DeliveryChannel; type?: string },
  ) {
    if (!this.isAdmin(req)) {
      throw new ForbiddenException('Maintainer or admin privileges required to begin channel delivery');
    }
    try {
      return this.notificationsService.beginChannelDelivery(
        body?.userId,
        body?.eventId,
        body?.channel,
        { type: body?.type },
      );
    } catch (err) {
      this.rethrowReceiptError(err);
    }
  }

  /** Confirm a pending delivery with a downstream provider receipt id (maintainer/admin only) (#718). */
  @Post('receipts/confirm')
  @HttpCode(HttpStatus.OK)
  confirmChannelDelivery(
    @Req() req: AuthenticatedRequest,
    @Body() body: { userId: string; eventId: string; channel: DeliveryChannel; providerReceiptId: string },
  ) {
    if (!this.isAdmin(req)) {
      throw new ForbiddenException('Maintainer or admin privileges required to confirm delivery receipts');
    }
    try {
      return this.notificationsService.confirmChannelDelivery(
        body?.userId,
        body?.eventId,
        body?.channel,
        body?.providerReceiptId,
      );
    } catch (err) {
      this.rethrowReceiptError(err);
    }
  }

  /** Record a failed delivery attempt (maintainer/admin only) (#718). */
  @Post('receipts/fail')
  @HttpCode(HttpStatus.OK)
  failChannelDelivery(
    @Req() req: AuthenticatedRequest,
    @Body() body: { userId: string; eventId: string; channel: DeliveryChannel; error: string },
  ) {
    if (!this.isAdmin(req)) {
      throw new ForbiddenException('Maintainer or admin privileges required to record delivery failures');
    }
    try {
      return this.notificationsService.failChannelDelivery(
        body?.userId,
        body?.eventId,
        body?.channel,
        body?.error || 'delivery failed',
      );
    } catch (err) {
      this.rethrowReceiptError(err);
    }
  }

  /** Requeue a dead-lettered delivery for operator recovery (maintainer/admin only) (#718). */
  @Post('receipts/requeue')
  @HttpCode(HttpStatus.OK)
  requeueDeadLetterDelivery(
    @Req() req: AuthenticatedRequest,
    @Body() body: { userId: string; eventId: string; channel: DeliveryChannel; reason: string },
  ) {
    try {
      return this.notificationsService.requeueDeadLetterDelivery(
        body?.userId,
        body?.eventId,
        body?.channel,
        this.actorFrom(req),
        body?.reason,
      );
    } catch (err) {
      this.rethrowReceiptError(err);
    }
  }

  @Post('read-all')
  @HttpCode(HttpStatus.OK)
  markAllAsRead(@Req() req: AuthenticatedRequest): { marked: number } {
    const marked = this.inboxes(req).reduce(
      (total, inbox) => total + this.notificationsService.markAllAsRead(inbox),
      0,
    );
    return { marked };
  }
}
