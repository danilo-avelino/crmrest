import type { MessageType } from "@dishdesk/database/enums";
import type { MessageContent } from "@dishdesk/shared";
import { InjectQueue, Processor } from "@nestjs/bullmq";
import { Logger } from "@nestjs/common";
import { DelayedError, type Job, type Queue } from "bullmq";
import { AiReviewService } from "../ai/ai-review.service.js";
import { INACTIVITY_CLOSE_MS } from "../automations/inactivity.service.js";
import { type ChannelConnector, ChannelAuthError, interactiveLayout, type OutboundMedia, PermanentSendError, type SendTarget } from "../connectors/connector.js";
import { ConnectorsService } from "../connectors/connectors.service.js";
import { downloadMedia } from "../conversations/message-media.js";
import { DatabaseService } from "../core/database.service.js";
import { isDemoTenant } from "../demo/demo.js";
import { JobProcessor } from "../queues/job-processor.js";
import { type AutomationJob, type OutboundJob, QUEUES } from "../queues/queues.module.js";
import { RealtimeEmitter } from "../realtime/realtime.emitter.js";
import { StorageService } from "../storage/storage.service.js";

/** Uma mensagem espera as anteriores da mesma conversa só por este tempo: uma pendente esquecida não trava a conversa. */
const ORDER_WAIT_MS = 60_000;

/** Resposta do chat do iFood: tempo que um painel com a extensão tem para pegá-la e digitá-la no widget. */
export const IFOOD_CHAT_WAIT_MS = 60_000;

/** Worker outbound (§3.5): envia a mensagem pendente ao canal e registra o resultado. */
@Processor(QUEUES.outbound, { concurrency: 5 })
export class OutboundProcessor extends JobProcessor {
  private readonly logger = new Logger(OutboundProcessor.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly connectors: ConnectorsService,
    private readonly realtime: RealtimeEmitter,
    @InjectQueue(QUEUES.automations) private readonly automations: Queue<AutomationJob>,
    private readonly review: AiReviewService,
    private readonly storage: StorageService,
  ) {
    super();
  }

  async process(job: Job<OutboundJob>, token?: string): Promise<void> {
    const { tenantId, messageId } = job.data;
    const scope = { tenantIds: [tenantId] };
    const { message, earlierPending, lastSender } = await this.db.withTenants(scope, async (tx) => {
      const message = await tx.message.findUnique({
        where: { id: messageId },
        include: { channel: true, conversation: { select: { contact: { select: { identities: true } } } } },
      });
      if (!message) return { message, earlierPending: 0, lastSender: undefined };
      const earlierPending = await tx.message.count({
        where: {
          conversationId: message.conversationId,
          direction: "OUTBOUND",
          status: "PENDING",
          createdAt: { lt: message.createdAt, gte: new Date(message.createdAt.getTime() - ORDER_WAIT_MS) },
        },
      });
      const lastInbound = await tx.message.findFirst({
        where: { conversationId: message.conversationId, direction: "INBOUND" },
        orderBy: { createdAt: "desc" },
        select: { content: true },
      });
      return { message, earlierPending, lastSender: (lastInbound?.content as MessageContent | undefined)?.from };
    });
    if (!message || message.status !== "PENDING") return; // já enviada (job repetido) ou removida
    // Conta de demonstração: nada sai para os canais. A mensagem aparece como lida, sem revisão da IA nem conector.
    if (await isDemoTenant(this.db, tenantId)) {
      const { aiReview: _, ...content } = message.content as MessageContent;
      await this.db.withTenants(scope, (tx) =>
        tx.message.update({ where: { id: messageId }, data: { status: "READ", externalMessageId: `demo.${messageId}`, content } }),
      );
      this.realtime.inboxChanged(tenantId, message.conversationId);
      return;
    }
    // Atendimento com IA: a resposta do atendente é revisada antes de sair (e antes de um painel do iFood pegá-la).
    if ((message.content as MessageContent).aiReview === "pending") {
      await this.review.review(tenantId, messageId);
      return this.process(job, token);
    }
    // Chat do iFood: quem envia é o painel, pela extensão (IfoodChatService). O job só espera e, sem envio, registra a falha.
    if (message.channel.type === "IFOOD") {
      if (token && Date.now() - job.timestamp < IFOOD_CHAT_WAIT_MS) {
        await job.moveToDelayed(job.timestamp + IFOOD_CHAT_WAIT_MS, token);
        throw new DelayedError();
      }
      await this.db.withTenants(scope, (tx) =>
        tx.message.updateMany({
          where: { id: messageId, status: "PENDING" },
          data: { status: "FAILED", statusError: "Nenhum painel com a extensão do iFood aberta enviou a mensagem." },
        }),
      );
      this.realtime.inboxChanged(tenantId, message.conversationId);
      return;
    }
    // Os envios são paralelos: mensagens seguidas da mesma conversa (ex.: duas automações) esperam as anteriores, para chegar em ordem.
    if (earlierPending > 0 && token) {
      await job.moveToDelayed(Date.now() + 500, token);
      throw new DelayedError();
    }

    // Cadastros unidos podem ter mais de um perfil no canal: a resposta vai para quem escreveu por último na conversa.
    const profiles = message.conversation.contact.identities.filter((i) => i.channelType === message.channel.type);
    const recipient = profiles.find((i) => i.externalId === lastSender) ?? profiles[0];
    const content = message.content as MessageContent;

    let outcome: { status: "SENT"; externalMessageId: string } | { status: "FAILED"; statusError: string };
    let authFailed = false;
    try {
      if (message.channel.status === "DISCONNECTED") throw new PermanentSendError("A integração deste canal foi desconectada.");
      if (!this.connectors.get(message.channel.type) || !recipient) throw new PermanentSendError("Este canal não permite enviar esta mensagem.");
      const secrets = this.connectors.secrets(message.channel.credentials);
      const connector = this.connectors.get(message.channel.type, secrets)!;
      // WhatsApp por QR Code: quem envia é a instância da Evolution, não o número.
      const externalChannelId = secrets.instance ?? message.channel.externalId;
      const target = { externalChannelId, recipientId: recipient.externalId, accessToken: secrets.accessToken };
      let sent: { externalMessageId: string };
      if (content.template && connector.sendTemplate) sent = await connector.sendTemplate(target, content.template);
      else if (content.media?.forwardOf) sent = await this.sendForwarded(scope, connector, target, message.type, content);
      else if (content.media?.url && message.type === "IMAGE") sent = await this.sendImage(tenantId, connector, target, content);
      else if (content.choices && connector.capabilities?.interactive && connector.sendInteractive && interactiveLayout({ body: content.choices.question, options: content.choices.options })) {
        sent = await connector.sendInteractive(target, { body: content.choices.question, options: content.choices.options });
      } else if (content.text) sent = await connector.send(target, { type: "TEXT", text: content.text });
      else throw new PermanentSendError("Este canal não permite enviar esta mensagem.");
      outcome = { status: "SENT", externalMessageId: sent.externalMessageId };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      const lastAttempt = job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
      // Falha temporária: o BullMQ tenta de novo com backoff; na última tentativa vira FAILED.
      if (!(error instanceof PermanentSendError) && !lastAttempt) throw error;
      this.logger.warn(`Mensagem ${messageId} não enviada: ${reason}`);
      outcome = { status: "FAILED", statusError: reason };
      authFailed = error instanceof ChannelAuthError;
    }

    // Saúde do canal (§5.4): credencial recusada pede reconexão; um envio que passa mostra que voltou a funcionar.
    const channelStatus = outcome.status === "SENT" ? "CONNECTED" : authFailed ? "ERROR" : message.channel.status;
    await this.db.withTenants(scope, async (tx) => {
      await tx.message.update({ where: { id: messageId }, data: outcome });
      if (channelStatus !== message.channel.status) {
        await tx.channel.update({ where: { id: message.channelId }, data: { status: channelStatus } });
      }
    });
    this.realtime.inboxChanged(tenantId, message.conversationId);
    // Se o cliente não responder, o atendimento é encerrado (a checagem acontece quando o job roda).
    if (outcome.status === "SENT") {
      await this.automations.add("inactivity", { tenantId, conversationId: message.conversationId }, { delay: INACTIVITY_CLOSE_MS });
    }
  }

  /**
   * Imagem por URL com legenda: a foto de um item do cardápio (mostrar_item), lida no nosso storage e só do próprio
   * restaurante, ou o QR Code do Pix (F6-04), que a Pagar.me hospeda. Canal sem envio de arquivo, URL de outro lugar ou
   * falha: vai só a legenda (no Pix, o código copia e cola sai na mensagem seguinte de qualquer jeito).
   */
  private async sendImage(tenantId: string, connector: ChannelConnector, target: SendTarget, content: MessageContent): Promise<{ externalMessageId: string }> {
    const url = content.media!.url!;
    const caption = content.text ?? "";
    const key = this.storage.keyFromPublicUrl(url);
    if (connector.sendMedia && key) {
      try {
        const bytes = await this.storage.get(tenantId, key);
        const mimeType = MIME_BY_EXT[key.split(".").pop()!.toLowerCase()] ?? content.media!.mimeType;
        return await connector.sendMedia(target, { kind: "IMAGE", mimeType, base64: Buffer.from(bytes).toString("base64"), caption, fileName: key.split("/").pop() });
      } catch (error) {
        this.logger.warn(`Foto do item não enviada: ${error instanceof Error ? error.message : String(error)}`);
      }
    } else if (connector.sendMedia && isPixImageUrl(url)) {
      try {
        const response = await fetch(url, { signal: AbortSignal.timeout(10_000), redirect: "error" });
        const bytes = response.ok ? Buffer.from(await response.arrayBuffer()) : null;
        if (bytes && bytes.length > 0 && bytes.length <= PIX_IMAGE_MAX_BYTES) {
          const mimeType = response.headers.get("content-type")?.split(";")[0] || "image/png";
          return await connector.sendMedia(target, { kind: "IMAGE", mimeType, base64: bytes.toString("base64"), caption, fileName: "pix.png" });
        }
      } catch (error) {
        this.logger.warn(`QR Code do Pix não baixado: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (!caption) throw new PermanentSendError("Este canal não permite enviar esta mensagem.");
    return connector.send(target, { type: "TEXT", text: caption });
  }

  /** Arquivo encaminhado: buscado na mensagem original (o Dish Desk não guarda mídia) e enviado com a legenda. */
  private async sendForwarded(
    scope: { tenantIds: string[] },
    connector: ChannelConnector,
    target: SendTarget,
    type: MessageType,
    content: MessageContent,
  ): Promise<{ externalMessageId: string }> {
    const kind = MEDIA_KINDS.find((item) => item === type);
    if (!connector.sendMedia || !kind) throw new PermanentSendError("Este canal não recebe arquivos encaminhados.");
    const original = await this.db.withTenants(scope, (tx) =>
      tx.message.findUnique({ where: { id: content.media!.forwardOf! }, select: { content: true, channel: { select: { type: true, credentials: true } } } }),
    );
    const media = (original?.content as MessageContent | undefined)?.media;
    if (!original || !media) throw new PermanentSendError("A mensagem original não existe mais.");
    let file: { body: ReadableStream; mimeType: string };
    try {
      file = await downloadMedia(this.connectors, original.channel, media);
    } catch {
      throw new PermanentSendError("O arquivo original não está mais disponível na plataforma.");
    }
    const base64 = Buffer.from(await new Response(file.body).arrayBuffer()).toString("base64");
    return connector.sendMedia(target, { kind, mimeType: file.mimeType, base64, caption: content.text, fileName: media.filename });
  }
}

const MEDIA_KINDS: OutboundMedia["kind"][] = ["IMAGE", "VIDEO", "DOCUMENT", "AUDIO"];

/** Só a imagem do QR Code da Pagar.me é baixada por URL (F6-04): https e domínio dela, até 1 MB. */
export function isPixImageUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && (parsed.hostname === "pagar.me" || parsed.hostname.endsWith(".pagar.me"));
  } catch {
    return false;
  }
}
const PIX_IMAGE_MAX_BYTES = 1024 * 1024;
const MIME_BY_EXT: Record<string, string> = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp" };
