import {
  type ChannelHealthDto,
  ConversationListQuery,
  type IfoodWidgetDeviceDto,
  type IfoodWidgetDto,
  IfoodWidgetPresence,
  type MemberDto,
  type QuickReplyDto,
} from "@dishdesk/shared";
import { Body, Controller, Get, HttpCode, Inject, Post, Query } from "@nestjs/common";
import { CurrentAuth, type RequestAuth } from "../auth/auth.decorators.js";
import { ZodPipe } from "../common/zod.pipe.js";
import { ENV, type Env } from "../config/env.js";
import { DatabaseService } from "../core/database.service.js";
import { withoutDemo } from "../demo/demo.js";
import { PresenceService } from "../realtime/presence.service.js";
import { scopeFor } from "./conversations.service.js";
import { ifoodWidgetScope } from "./ifood-widget-scope.js";

/** Dados de apoio da Inbox: quem pode receber conversas, as respostas rápidas e a saúde dos canais. */
@Controller()
export class TeamController {
  constructor(
    private readonly db: DatabaseService,
    @Inject(ENV) private readonly env: Env,
    private readonly presence: PresenceService,
  ) {}

  @Get("members")
  async members(
    @Query(new ZodPipe(ConversationListQuery.pick({ tenantId: true }))) query: { tenantId?: string },
    @CurrentAuth() auth: RequestAuth,
  ): Promise<MemberDto[]> {
    const scope = scopeFor(auth, query.tenantId);
    const members = await this.db.withTenants(scope, (tx) =>
      tx.tenantMember.findMany({
        // A RLS também mostra os vínculos do próprio usuário em outros restaurantes: filtra pelo contexto.
        where: { tenantId: { in: scope.tenantIds }, isActive: true, user: { isActive: true } },
        select: { tenantId: true, role: true, user: { select: { id: true, name: true } } },
        orderBy: { user: { name: "asc" } },
      }),
    );
    return members.map((m) => ({ id: m.user.id, name: m.user.name, tenantId: m.tenantId, role: m.role }));
  }

  @Get("quick-replies")
  quickReplies(@CurrentAuth() auth: RequestAuth): Promise<QuickReplyDto[]> {
    return this.db.withTenants(auth.scope, (tx) =>
      tx.quickReply.findMany({
        select: { id: true, tenantId: true, shortcut: true, content: true },
        orderBy: { shortcut: "asc" },
      }),
    );
  }

  /** Status dos canais (sem credenciais), para o aviso de canal que precisa ser reconectado. */
  @Get("channels")
  async channels(@CurrentAuth() auth: RequestAuth): Promise<ChannelHealthDto[]> {
    const channels = await this.db.withTenants(auth.scope, (tx) =>
      tx.channel.findMany({
        where: { deletedAt: null },
        select: { id: true, tenantId: true, servedTenantIds: true, type: true, name: true, status: true, tokenExpiresAt: true },
        orderBy: { name: "asc" },
      }),
    );
    return channels.map((channel) => ({ ...channel, tokenExpiresAt: channel.tokenExpiresAt?.toISOString() ?? null }));
  }

  /**
   * Widget do iFood (chat com o cliente do iFood): o id do widget e as lojas iFood conectadas do usuário, de todos os
   * restaurantes dele (ifoodWidgetScope), sempre na mesma ordem: a mesma lista a cada login mantém a autorização do widget.
   */
  @Get("ifood-widget")
  async ifoodWidget(@CurrentAuth() auth: RequestAuth): Promise<IfoodWidgetDto> {
    const widgetId = this.env.IFOOD_WIDGET_ID ?? null;
    if (!widgetId) return { widgetId, merchantIds: [], chat: false, extensionUrl: null };
    const scope = await ifoodWidgetScope(this.db, auth);
    const channels = await this.db.withTenants(scope, (tx) =>
      tx.channel.findMany({
        where: { type: "IFOOD", status: { not: "DISCONNECTED" } },
        select: { externalId: true, tenantId: true },
        orderBy: { externalId: "asc" },
        take: 10, // limite do widget
      }),
    );
    // A loja da demo não existe no iFood: o widget (script do iFood) não carrega para ela.
    const stores = await withoutDemo(this.db, channels, (channel) => channel.tenantId);
    return {
      widgetId,
      merchantIds: stores.map((channel) => channel.externalId),
      chat: this.env.IFOOD_CHAT_BRIDGE,
      extensionUrl: this.env.IFOOD_EXTENSION_URL ?? null,
    };
  }

  /** O painel com o widget do iFood ligado renova a presença deste computador, com o nome de quem está logado. */
  @Post("ifood-widget/presence")
  @HttpCode(204)
  async ifoodWidgetPresence(@Body(new ZodPipe(IfoodWidgetPresence)) body: IfoodWidgetPresence, @CurrentAuth() auth: RequestAuth): Promise<void> {
    const scope = await ifoodWidgetScope(this.db, auth);
    const user = await this.db.withTenants(scope, (tx) => tx.user.findUnique({ where: { id: auth.userId }, select: { name: true } }));
    await this.presence.widgetSeen(body.deviceId, user?.name ?? "Sem nome", scope.tenantIds);
  }

  /** Computadores em que o widget do iFood está em uso agora, nos restaurantes do usuário. */
  @Get("ifood-widget/devices")
  async ifoodWidgetDevices(@CurrentAuth() auth: RequestAuth): Promise<IfoodWidgetDeviceDto[]> {
    const scope = await ifoodWidgetScope(this.db, auth);
    return this.presence.widgetDevices(scope.tenantIds);
  }
}
