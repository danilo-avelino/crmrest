import type { DuplicateReason } from "@dishdesk/shared";
import { BullModule } from "@nestjs/bullmq";
import { type DynamicModule, Global, Module } from "@nestjs/common";
import type { InboundEvent } from "../automations/automation.js";
import type { Env } from "../config/env.js";

/**
 * Filas (§3.1): inbound = webhooks; outbound = envios aos canais; automations = etapas das automações;
 * ifood, cardapioWeb e neemo = polling de pedidos (e, no Cardápio Web e na Neemo, a importação da base de clientes); channels = manutenção dos canais (renovação de tokens);
 * ai = respostas e avaliações da IA (módulo Atendimento com IA), separadas para a LLM não atrasar as automações, e a
 * revisão dos possíveis duplicados pelo Jev (com prioridade menor que as respostas); menu = leitura do cardápio por foto/PDF com IA.
 */
export const QUEUES = {
  inbound: "inbound",
  outbound: "outbound",
  automations: "automations",
  ifood: "ifood",
  cardapioWeb: "cardapio-web",
  neemo: "neemo",
  channels: "channels",
  ai: "ai",
  menu: "menu",
  transcription: "transcription",
} as const;

/** Payload bruto de um webhook, como chegou da plataforma. */
export type InboundJob = { source: "meta" | "evolution"; payload: unknown };
export type OutboundJob = { tenantId: string; messageId: string };
/** `ifood`: só no job "ifood-inbound" (mensagem do cliente copiada do chat do iFood, com o pedido da conversa). */
export type AutomationJob = { tenantId: string; conversationId: string; ifood?: { event: InboundEvent; orderId: string } };
/** "ai-forward" (fila automations): as conversas que esperavam um atendente vão para a equipe, se houver alguém. */
export type AiForwardJob = { tenantId: string };
/** "admin-message" (fila automations): notificação (alerta ou relatório) para um número do login, pelo WhatsApp que ele escolheu. */
export type AdminMessageJob = { userId: string; phone: string; text: string };
/** Uma página da base de clientes do Cardápio Web; `imported` soma o que as páginas anteriores trouxeram. */
export type CardapioWebImportJob = { tenantId: string; channelId: string; page: number; imported: number };
/** Uma página dos pedidos antigos (concluídos e cancelados) do Cardápio Web: `window` é o período de 6 meses, contado para trás desde `until`. */
export type CardapioWebHistoryJob = { tenantId: string; channelId: string; until: string; window: number; page: number; imported: number };
/** Uma página da base de clientes da Neemo (500 por página); `imported` soma o que as páginas anteriores trouxeram. */
export type NeemoImportJob = { tenantId: string; channelId: string; page: number; imported: number };
/** Uma página do histórico de pedidos da Neemo, do mais novo ao mais antigo; `until`: quando começou; `seen`: lidos até agora. */
export type NeemoHistoryJob = { tenantId: string; channelId: string; until: string; page: number; seen: number; imported: number };
/** "reply": a IA responde à última mensagem do cliente; "evaluate": a IA avalia o atendimento resolvido. */
export type AiJob = { tenantId: string; conversationId: string };
/** "duplicate-review" (fila ai): o Jev revisa um possível duplicado (ids em ordem, como na consulta) antes de ir ao admin. */
export type DuplicateReviewJob = { tenantId: string; contactIds: [string, string]; reasons: DuplicateReason[] };
/** "menu-import-ai" (fila menu): a IA lê a foto ou o PDF do cardápio (F2-10) guardado no bucket privado. */
export type MenuImportAiJob = { tenantId: string; key: string; mime: "application/pdf" | "image/jpeg" | "image/png" | "image/webp"; fileName: string; pages: number | null };

/** Fila transcription (F5-01): "store-audio" baixa o áudio recebido e guarda no storage; "transcribe" (F5-02) o transcreve. */
export type TranscriptionJob = { tenantId: string; messageId: string };

@Global()
@Module({})
export class QueuesModule {
  static forRoot(env: Env): DynamicModule {
    return {
      module: QueuesModule,
      imports: [
        BullModule.forRoot({
          connection: { url: env.REDIS_URL },
          defaultJobOptions: {
            attempts: 5,
            backoff: { type: "exponential", delay: 2_000 },
            removeOnComplete: 1_000,
            removeOnFail: 5_000,
          },
        }),
        BullModule.registerQueue(
          { name: QUEUES.inbound },
          { name: QUEUES.outbound },
          { name: QUEUES.automations },
          { name: QUEUES.ifood },
          { name: QUEUES.cardapioWeb },
          { name: QUEUES.neemo },
          { name: QUEUES.channels },
          { name: QUEUES.ai },
          { name: QUEUES.menu },
          { name: QUEUES.transcription },
        ),
      ],
      exports: [BullModule],
    };
  }
}
