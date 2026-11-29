import type { IfoodWidgetDeviceDto } from "@dishdesk/shared";
import { Inject, Injectable, type OnModuleDestroy } from "@nestjs/common";
import { Redis } from "ioredis";
import { ENV, type Env } from "../config/env.js";

/** Um painel conta como online até este tempo sem renovar a presença (o gateway renova a cada PRESENCE_REFRESH_MS). */
export const PRESENCE_TTL_MS = 2 * 60_000;
export const PRESENCE_REFRESH_MS = 30_000;

const key = (tenantId: string) => `presence:tenant:${tenantId}`;
const widgetKey = (tenantId: string) => `ifood-widget:tenant:${tenantId}`;
const WAITING_KEY = "ai:waiting-tenants";

/**
 * Quem da equipe está com o Dish Desk aberto, por restaurante: cada painel conectado ao Socket.IO é um membro do
 * conjunto, com a hora da última renovação. Fica no Redis para o worker (que não tem os sockets) saber se há atendente.
 */
@Injectable()
export class PresenceService implements OnModuleDestroy {
  private readonly redis: Redis;

  constructor(@Inject(ENV) env: Env) {
    this.redis = new Redis(env.REDIS_URL, { lazyConnect: false, maxRetriesPerRequest: null });
  }

  /** Painel conectado (ou renovando): online nos restaurantes dele. */
  async join(panelId: string, tenantIds: string[], now = Date.now()): Promise<void> {
    const pipeline = this.redis.pipeline();
    for (const tenantId of tenantIds) pipeline.zadd(key(tenantId), now, panelId).pexpire(key(tenantId), PRESENCE_TTL_MS);
    await pipeline.exec();
  }

  async leave(panelId: string, tenantIds: string[]): Promise<void> {
    const pipeline = this.redis.pipeline();
    for (const tenantId of tenantIds) pipeline.zrem(key(tenantId), panelId);
    await pipeline.exec();
  }

  /** Há alguém da equipe com o Dish Desk aberto? Painéis que pararam de renovar (processo caiu) não contam. */
  async online(tenantId: string, now = Date.now()): Promise<boolean> {
    await this.redis.zremrangebyscore(key(tenantId), "-inf", now - PRESENCE_TTL_MS);
    return (await this.redis.zcard(key(tenantId))) > 0;
  }

  // Computadores com o widget do iFood ligado, por restaurante: deviceId → quem está logado e a última renovação.

  async widgetSeen(deviceId: string, userName: string, tenantIds: string[], now = Date.now()): Promise<void> {
    const pipeline = this.redis.pipeline();
    const value = JSON.stringify({ userName, at: now });
    for (const tenantId of tenantIds) pipeline.hset(widgetKey(tenantId), deviceId, value).pexpire(widgetKey(tenantId), PRESENCE_TTL_MS);
    await pipeline.exec();
  }

  /** Computadores que renovaram a presença do widget nos últimos PRESENCE_TTL_MS, um por deviceId. */
  async widgetDevices(tenantIds: string[], now = Date.now()): Promise<IfoodWidgetDeviceDto[]> {
    const devices = new Map<string, IfoodWidgetDeviceDto>();
    for (const tenantId of tenantIds) {
      for (const [deviceId, raw] of Object.entries(await this.redis.hgetall(widgetKey(tenantId)))) {
        const { userName, at } = JSON.parse(raw) as { userName: string; at: number };
        if (at > now - PRESENCE_TTL_MS) devices.set(deviceId, { deviceId, userName, seenAt: new Date(at).toISOString() });
      }
    }
    return [...devices.values()].sort((a, b) => a.userName.localeCompare(b.userName));
  }

  // Restaurantes com conversa esperando um atendente: a varredura do AiForwardService passa por eles.

  async markWaiting(tenantId: string): Promise<void> {
    await this.redis.sadd(WAITING_KEY, tenantId);
  }

  /** Tira o restaurante da lista e devolve se ele estava nela. */
  async takeWaiting(tenantId: string): Promise<boolean> {
    return (await this.redis.srem(WAITING_KEY, tenantId)) > 0;
  }

  waitingTenants(): Promise<string[]> {
    return this.redis.smembers(WAITING_KEY);
  }

  async onModuleDestroy(): Promise<void> {
    await this.redis.quit();
  }
}
