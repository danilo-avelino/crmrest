import {
  BusinessHours,
  OrderForecastSettings,
  PauseSettings,
  ReviewInviteSettings,
  type TenantSettingsDto,
  UpdateStoreClosuresRequest,
  UpdateOrderLinksRequest,
  UpdatePersonalityRequest,
} from "@dishdesk/shared";
import { Body, Controller, Get, Param, ParseUUIDPipe, Put } from "@nestjs/common";
import { CurrentAuth, type RequestAuth } from "../auth/auth.decorators.js";
import { ZodPipe } from "../common/zod.pipe.js";
import { SettingsService } from "./settings.service.js";

@Controller("settings")
export class SettingsController {
  constructor(private readonly settings: SettingsService) {}

  @Get()
  list(@CurrentAuth() auth: RequestAuth): Promise<TenantSettingsDto[]> {
    return this.settings.list(auth);
  }

  @Put(":tenantId/order-links")
  updateOrderLinks(
    @Param("tenantId", ParseUUIDPipe) tenantId: string,
    @Body(new ZodPipe(UpdateOrderLinksRequest)) body: UpdateOrderLinksRequest,
    @CurrentAuth() auth: RequestAuth,
  ): Promise<TenantSettingsDto> {
    return this.settings.updateOrderLinks(auth, tenantId, body);
  }

  @Put(":tenantId/personality")
  updatePersonality(
    @Param("tenantId", ParseUUIDPipe) tenantId: string,
    @Body(new ZodPipe(UpdatePersonalityRequest)) body: UpdatePersonalityRequest,
    @CurrentAuth() auth: RequestAuth,
  ): Promise<TenantSettingsDto> {
    return this.settings.updatePersonality(auth, tenantId, body);
  }

  @Put(":tenantId/business-hours")
  updateBusinessHours(
    @Param("tenantId", ParseUUIDPipe) tenantId: string,
    @Body(new ZodPipe(BusinessHours)) body: BusinessHours,
    @CurrentAuth() auth: RequestAuth,
  ): Promise<TenantSettingsDto> {
    return this.settings.updateBusinessHours(auth, tenantId, body);
  }

  @Put(":tenantId/closures")
  updateClosures(
    @Param("tenantId", ParseUUIDPipe) tenantId: string,
    @Body(new ZodPipe(UpdateStoreClosuresRequest)) body: UpdateStoreClosuresRequest,
    @CurrentAuth() auth: RequestAuth,
  ): Promise<TenantSettingsDto> {
    return this.settings.updateClosures(auth, tenantId, body);
  }

  @Put(":tenantId/order-forecast")
  updateOrderForecast(
    @Param("tenantId", ParseUUIDPipe) tenantId: string,
    @Body(new ZodPipe(OrderForecastSettings)) body: OrderForecastSettings,
    @CurrentAuth() auth: RequestAuth,
  ): Promise<TenantSettingsDto> {
    return this.settings.updateOrderForecast(auth, tenantId, body);
  }

  @Put(":tenantId/review-invite")
  updateReviewInvite(
    @Param("tenantId", ParseUUIDPipe) tenantId: string,
    @Body(new ZodPipe(ReviewInviteSettings)) body: ReviewInviteSettings,
    @CurrentAuth() auth: RequestAuth,
  ): Promise<TenantSettingsDto> {
    return this.settings.updateReviewInvite(auth, tenantId, body);
  }

  @Put(":tenantId/pause")
  updatePause(
    @Param("tenantId", ParseUUIDPipe) tenantId: string,
    @Body(new ZodPipe(PauseSettings)) body: PauseSettings,
    @CurrentAuth() auth: RequestAuth,
  ): Promise<TenantSettingsDto> {
    return this.settings.updatePause(auth, tenantId, body);
  }
}
