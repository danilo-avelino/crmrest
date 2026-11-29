import { UserNotifications, type UserNotificationsDto } from "@dishdesk/shared";
import { Body, Controller, Get, HttpCode, Post, Put } from "@nestjs/common";
import { CurrentAuth, type RequestAuth } from "../auth/auth.decorators.js";
import { ZodPipe } from "../common/zod.pipe.js";
import { DemoLocked } from "../demo/demo.guard.js";
import { AdminNotificationsService } from "./admin-notifications.service.js";

/** Configurações → Notificações: do login, valem para todos os restaurantes em que ele é administrador. */
@Controller("notifications")
export class UserNotificationsController {
  constructor(private readonly notifications: AdminNotificationsService) {}

  @Get()
  get(@CurrentAuth() auth: RequestAuth): Promise<UserNotificationsDto> {
    return this.notifications.get(auth.userId);
  }

  @Put()
  update(@Body(new ZodPipe(UserNotifications)) body: UserNotifications, @CurrentAuth() auth: RequestAuth): Promise<UserNotificationsDto> {
    return this.notifications.update(auth.userId, body);
  }

  /** Botão "Enviar relatório de teste": o relatório semanal agora, para os números salvos. */
  @DemoLocked()
  @Post("test")
  @HttpCode(200)
  async test(@CurrentAuth() auth: RequestAuth): Promise<{ sent: number }> {
    return { sent: await this.notifications.weekly(auth.userId, new Date(), true) };
  }
}
