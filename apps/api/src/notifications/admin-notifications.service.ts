import type { TenantTx } from "@dishdesk/database";
import {
  type MessageContent,
  type NotificationChannelOption,
  pausedOf,
  type RatingsReportDto,
  TEAM_REASONS,
  type UserNotifications,
  type UserNotificationsDto,
} from "@dishdesk/shared";
import { InjectQueue } from "@nestjs/bullmq";
import { ForbiddenException, Injectable, Logger, type OnModuleInit, UnprocessableEntityException } from "@nestjs/common";
import * as Sentry from "@sentry/nestjs";
import type { Queue } from "bullmq";
import { PermanentSendError } from "../connectors/connector.js";
import { ConnectorsService } from "../connectors/connectors.service.js";
import { DatabaseService } from "../core/database.service.js";
import { isDemoTenant, withoutDemo } from "../demo/demo.js";
import { type AdminMessageJob, QUEUES } from "../queues/queues.module.js";
import { ReportsService } from "../reports/reports.service.js";

const DAY = 24 * 60 * 60 * 1000;
const RULE = "━━━━━━━━━━━━━━━";
const FOOTER = "_Mensagem automática do Dish Desk. Para não receber mais, desligue em Configurações → Notificações._";
const DEFAULTS = { phones: [], misconduct: true, weeklyReport: true, channelId: null } satisfies UserNotifications;

/** Os WhatsApp por onde as notificações podem sair: os conectados (ou com erro, que ainda pode enviar) dos restaurantes. */
function whatsappChannelsOf(tx: TenantTx, tenantIds: string[]) {
  return tx.channel.findMany({
    where: { tenantId: { in: tenantIds }, type: "WHATSAPP", deletedAt: null, status: { not: "DISCONNECTED" } },
    orderBy: { id: "asc" },
    select: { id: true, tenantId: true, name: true, externalId: true, credentials: true, tenant: { select: { name: true } } },
  });
}

const number = (value: number) => new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 1 }).format(value);
const percent = (part: number, total: number) => (total ? Math.round((part / total) * 100) : 0);
const dayMonth = (at: Date) => new Intl.DateTimeFormat("pt-BR", { day: "2-digit", month: "2-digit", timeZone: "America/Sao_Paulo" }).format(at);
const clock = (at: Date) => new Intl.DateTimeFormat("pt-BR", { hour: "2-digit", minute: "2-digit", timeZone: "America/Sao_Paulo" }).format(at);
const bar = (value: number) => "▰".repeat(Math.round(value / 10)) + "▱".repeat(10 - Math.round(value / 10));

function duration(seconds: number): string {
  if (seconds < 60) return `${Math.round(seconds)} s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  return `${Math.floor(minutes / 60)} h ${String(minutes % 60).padStart(2, "0")} min`;
}

/**
 * Alerta de má conduta: a resposta que a revisão da IA bloqueou, quem escreveu e para quem; ou (`unanswered`) a conversa
 * que alguém resolveu com o cliente sem resposta, com a última mensagem dele.
 */
export function misconductText(alert: {
  restaurant: string;
  agent: string | null;
  contact: string | null;
  original: string;
  reason: string;
  at: Date;
  unanswered?: boolean;
}): string {
  const original = alert.original.length > 300 ? `${alert.original.slice(0, 300)}…` : alert.original;
  const agent = alert.agent ?? "um atendente";
  const contact = alert.contact ?? "sem nome";
  return [
    "🚨 *Alerta de má conduta · Dish Desk*",
    `🍽️ *${alert.restaurant}*`,
    "",
    alert.unanswered
      ? `*${agent}* resolveu a conversa do cliente *${contact}* sem responder a ele.`
      : `A IA bloqueou uma resposta de *${agent}* ao cliente *${contact}*. A mensagem *não foi enviada*.`,
    "",
    alert.unanswered ? `📝 *Última mensagem do cliente:* "${original}"` : `📝 *Mensagem:* "${original}"`,
    `❗ *Motivo:* ${alert.reason}`,
    `🕐 ${dayMonth(alert.at)} às ${clock(alert.at)}`,
    "",
    "Os alertas ficam em Avaliações → Atendimento.",
    "",
    FOOTER,
  ].join("\n");
}

/** Uma linha do relatório por restaurante (quando o login administra mais de um). */
export type StoreReport = { name: string; conversations: number; report: RatingsReportDto };

/**
 * Relatório semanal: atendimento, tempo de resposta, motivos dos chamados e avaliações dos últimos 7 dias. Com mais de um
 * restaurante (`stores`), os totais são do grupo e, embaixo, vem uma linha por restaurante.
 */
export function weeklyReportText(restaurant: string, conversations: number, report: RatingsReportDto, from: Date, to: Date, stores: StoreReport[] = []): string {
  const { summary, unanswered, ai } = report;
  const lines = ["📊 *Relatório semanal · Dish Desk*", `🍽️ *${restaurant}*`, `📅 ${dayMonth(from)} a ${dayMonth(to)} (últimos 7 dias)`, "", RULE, ""];

  lines.push("💬 *ATENDIMENTO*", `• *${number(conversations)}* ${conversations === 1 ? "conversa" : "conversas"}`);
  lines.push(`• *${number(summary.handoffs)}* ${summary.handoffs === 1 ? "chamado" : "chamados"} para a equipe`);
  if (ai && ai.onlyAi + ai.withTeam > 0) lines.push(`• 🤖 *${percent(ai.onlyAi, ai.onlyAi + ai.withTeam)}%* dos atendimentos só com a IA`);

  lines.push("", "⏱️ *TEMPO DE RESPOSTA*");
  lines.push(summary.averageResponseSeconds === null ? "• Sem chamados respondidos" : `• Média da equipe: *${duration(summary.averageResponseSeconds)}*`);
  if (unanswered.length) lines.push(`• ⚠️ *${number(unanswered.length)}* ${unanswered.length === 1 ? "chamado ficou" : "chamados ficaram"} sem resposta`);

  const reasons = ai?.teamReasons ?? [];
  if (reasons.length) {
    const total = reasons.reduce((sum, row) => sum + row.count, 0);
    lines.push("", "📌 *MOTIVOS DOS CHAMADOS*");
    for (const row of reasons) {
      const share = percent(row.count, total);
      lines.push(TEAM_REASONS[row.reason], `${bar(share)} *${share}%* (${number(row.count)})`);
    }
  }

  const ratings = summary.averageScore !== null ? `• Clientes: *${number(summary.averageScore)}* de 5 (${number(summary.ratings)} ${summary.ratings === 1 ? "nota" : "notas"})` : null;
  const aiScore = ai?.averageScore != null ? `• IA: *${Math.round(ai.averageScore)}%* (${number(ai.evaluations)} ${ai.evaluations === 1 ? "atendimento" : "atendimentos"})` : null;
  const resolved = ai?.evaluations ? `• ✅ *${percent(ai.resolved, ai.evaluations)}%* dos problemas resolvidos` : null;
  if (ratings || aiScore || resolved) lines.push("", "⭐ *AVALIAÇÕES*", ...[ratings, aiScore, resolved].filter((line) => line !== null));

  if (ai?.misconduct.length) {
    lines.push("", `🚨 *${number(ai.misconduct.length)}* ${ai.misconduct.length === 1 ? "alerta" : "alertas"} de má conduta na semana`);
  }
  if (stores.length > 1) {
    lines.push("", RULE, "", "🏪 *POR RESTAURANTE*");
    for (const store of stores) {
      const { summary } = store.report;
      const parts = [
        `💬 ${number(store.conversations)} ${store.conversations === 1 ? "conversa" : "conversas"}`,
        `🙋 ${number(summary.handoffs)} ${summary.handoffs === 1 ? "chamado" : "chamados"}`,
        summary.averageResponseSeconds === null ? null : `⏱️ ${duration(summary.averageResponseSeconds)}`,
        summary.averageScore === null ? null : `⭐ ${number(summary.averageScore)}`,
      ];
      lines.push("", `*${store.name}*`, parts.filter((part) => part !== null).join(" · "));
    }
  }
  lines.push("", RULE, FOOTER);
  return lines.join("\n");
}

/**
 * Notificações pelo WhatsApp, configuradas no login (Configurações → Notificações): o alerta de má conduta de um
 * restaurante vai para os administradores dele; o relatório semanal, toda segunda às 9h, junta os restaurantes de cada
 * login. Saem pelo WhatsApp escolhido pela pessoa. Cada número é um job "admin-message", que tenta de novo sozinho.
 */
@Injectable()
export class AdminNotificationsService implements OnModuleInit {
  private readonly logger = new Logger(AdminNotificationsService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly connectors: ConnectorsService,
    private readonly reports: ReportsService,
    @InjectQueue(QUEUES.automations) private readonly queue: Queue<AdminMessageJob>,
  ) {}

  async onModuleInit(): Promise<void> {
    // Toda segunda às 9h. Idempotente entre réplicas.
    await this.queue.upsertJobScheduler("admin-weekly-report", { pattern: "0 9 * * 1", tz: "America/Sao_Paulo" }, { name: "admin-weekly-report" });
  }

  /** Os restaurantes ativos em que o login é administrador (os do relatório e os dos WhatsApp que ele pode escolher). */
  private async adminTenantsOf(userId: string) {
    const members = await this.db.withTenants({ tenantIds: [], userId }, (tx) =>
      tx.tenantMember.findMany({
        where: { userId, role: "ADMIN", isActive: true, tenant: { status: "ACTIVE" } },
        select: { tenant: { select: { id: true, name: true, settings: true } } },
        orderBy: { tenant: { name: "asc" } },
      }),
    );
    return members.map((member) => member.tenant);
  }

  /** A configuração do login, as opções de WhatsApp e os restaurantes do relatório. Sem restaurante como administrador, recusa. */
  async get(userId: string): Promise<UserNotificationsDto> {
    const tenants = await this.adminTenantsOf(userId);
    if (!tenants.length) throw new ForbiddenException("Só o administrador de um restaurante recebe notificações.");
    const { row, channels } = await this.db.withTenants({ tenantIds: tenants.map((tenant) => tenant.id), userId }, async (tx) => ({
      row: await tx.userNotifications.findUnique({ where: { userId } }),
      channels: await whatsappChannelsOf(
        tx,
        tenants.map((tenant) => tenant.id),
      ),
    }));
    const options: NotificationChannelOption[] = channels.map((channel) => ({ id: channel.id, name: channel.name, tenantName: channel.tenant.name }));
    const saved = row ? { phones: row.phones, misconduct: row.misconduct, weeklyReport: row.weeklyReport, channelId: row.channelId } : DEFAULTS;
    // O WhatsApp escolhido foi desconectado ou apagado: aparece como nenhum.
    const channelId = options.some((option) => option.id === saved.channelId) ? saved.channelId : null;
    return { ...saved, channelId, channels: options, tenants: tenants.map((tenant) => tenant.name) };
  }

  async update(userId: string, body: UserNotifications): Promise<UserNotificationsDto> {
    const tenants = await this.adminTenantsOf(userId);
    if (!tenants.length) throw new ForbiddenException("Só o administrador de um restaurante recebe notificações.");
    await this.db.withTenants({ tenantIds: tenants.map((tenant) => tenant.id), userId }, async (tx) => {
      if (body.channelId) {
        const channels = await whatsappChannelsOf(
          tx,
          tenants.map((tenant) => tenant.id),
        );
        if (!channels.some((channel) => channel.id === body.channelId)) throw new UnprocessableEntityException("Escolha um WhatsApp conectado.");
      }
      await tx.userNotifications.upsert({ where: { userId }, create: { userId, ...body }, update: body });
    });
    return this.get(userId);
  }

  /**
   * Má conduta (resposta bloqueada pelo AiReviewService ou conversa resolvida sem responder ao cliente, no
   * ConversationsService): avisa os administradores do restaurante que ligaram o alerta.
   */
  async misconduct(tenantId: string, messageId: string): Promise<void> {
    const alert = await this.db.withTenants({ tenantIds: [tenantId] }, async (tx) => {
      const message = await tx.message.findUnique({
        where: { id: messageId },
        select: {
          content: true,
          sentByUserId: true,
          createdAt: true,
          tenant: { select: { name: true } },
          conversation: { select: { contact: { select: { name: true } } } },
        },
      });
      if (!message) return null;
      const admins = await tx.tenantMember.findMany({ where: { tenantId, role: "ADMIN", isActive: true }, select: { userId: true } });
      const recipients = await tx.userNotifications.findMany({
        where: { userId: { in: admins.map((member) => member.userId) }, misconduct: true },
        select: { userId: true },
      });
      if (!recipients.length) return null;
      const agent = message.sentByUserId
        ? await tx.tenantMember.findFirst({ where: { tenantId, userId: message.sentByUserId }, select: { user: { select: { name: true } } } })
        : null;
      const content = message.content as MessageContent;
      const text = misconductText({
        restaurant: message.tenant.name,
        agent: agent?.user.name ?? null,
        contact: message.conversation.contact.name,
        original: content.original ?? "",
        reason: content.misconduct ?? "",
        at: message.createdAt,
        unanswered: content.event === "resolved_unanswered",
      });
      return { text, userIds: recipients.map((row) => row.userId) };
    });
    if (!alert) return;
    for (const userId of alert.userIds) await this.enqueue(userId, alert.text);
  }

  /** Segunda às 9h: um relatório por login que quer recebê-lo, com os restaurantes dele. */
  async weeklyAll(now = new Date()): Promise<void> {
    const tenants = await this.db.client.$queryRaw<{ id: string }[]>`SELECT id FROM app.active_tenants()`;
    const userIds = new Set<string>();
    for (const { id: tenantId } of await withoutDemo(this.db, tenants, (tenant) => tenant.id)) {
      const rows = await this.db.withTenants({ tenantIds: [tenantId] }, async (tx) => {
        const admins = await tx.tenantMember.findMany({ where: { tenantId, role: "ADMIN", isActive: true }, select: { userId: true } });
        return tx.userNotifications.findMany({ where: { userId: { in: admins.map((member) => member.userId) }, weeklyReport: true }, select: { userId: true } });
      });
      for (const row of rows) userIds.add(row.userId);
    }
    for (const userId of userIds) {
      try {
        await this.weekly(userId, now);
      } catch (error) {
        // Segue para os outros logins.
        this.logger.warn({ userId, err: error }, "Relatório semanal não enviado");
        Sentry.captureException(error, { tags: { userId } });
      }
    }
  }

  /**
   * O relatório dos últimos 7 dias dos restaurantes do login. `test` (botão da página Notificações) envia mesmo com o
   * relatório desligado e com restaurantes pausados (o automático deixa os pausados de fora).
   */
  async weekly(userId: string, now = new Date(), test = false): Promise<number> {
    const from = new Date(now.getTime() - 7 * DAY);
    const all = await withoutDemo(this.db, await this.adminTenantsOf(userId), (tenant) => tenant.id);
    const tenants = test ? all : all.filter((tenant) => !pausedOf(tenant.settings));
    const tenantIds = tenants.map((tenant) => tenant.id);
    const scope = { tenantIds, userId };
    const row = tenantIds.length ? await this.db.withTenants(scope, (tx) => tx.userNotifications.findUnique({ where: { userId } })) : null;
    if (!test && !row?.weeklyReport) return 0;
    if (!tenantIds.length) {
      if (test) throw new UnprocessableEntityException("Nenhum restaurante seu para o relatório.");
      return 0;
    }

    const counts = await this.db.withTenants(scope, (tx) =>
      tx.$queryRaw<{ tenant_id: string; total: number }[]>`
        SELECT tenant_id, count(DISTINCT conversation_id)::int AS total FROM messages
        WHERE tenant_id = ANY (${tenantIds}::uuid[]) AND direction = 'INBOUND' AND created_at >= ${from}
        GROUP BY tenant_id`,
    );
    const conversationsOf = (tenantId: string) => counts.find((count) => count.tenant_id === tenantId)?.total ?? 0;
    const report = await this.reports.report(scope, tenantIds, from);
    const stores =
      tenants.length > 1
        ? await Promise.all(
            tenants.map(async (tenant) => ({
              name: tenant.name,
              conversations: conversationsOf(tenant.id),
              report: await this.reports.report({ tenantIds: [tenant.id], userId }, [tenant.id], from),
            })),
          )
        : [];
    const label = tenants.length === 1 ? tenants[0]!.name : `${tenants.length} restaurantes`;
    const total = tenantIds.reduce((sum, tenantId) => sum + conversationsOf(tenantId), 0);
    return this.enqueue(userId, weeklyReportText(label, total, report, from, now, stores), test);
  }

  /** O WhatsApp escolhido pelo login, se ainda está conectado num restaurante em que ele é administrador. */
  private async senderOf(userId: string) {
    const tenants = await this.adminTenantsOf(userId);
    if (!tenants.length) return { phones: [], channel: null };
    return this.db.withTenants({ tenantIds: tenants.map((tenant) => tenant.id), userId }, async (tx) => {
      const row = await tx.userNotifications.findUnique({ where: { userId } });
      const channels = row?.channelId
        ? await whatsappChannelsOf(
            tx,
            tenants.map((tenant) => tenant.id),
          )
        : [];
      return { phones: row?.phones ?? [], channel: channels.find((channel) => channel.id === row?.channelId) ?? null };
    });
  }

  /** Um job por número do login; `strict` recusa quando não há para quem nem por onde enviar. */
  private async enqueue(userId: string, text: string, strict = false): Promise<number> {
    const { phones, channel } = await this.senderOf(userId);
    if (strict && !phones.length) throw new UnprocessableEntityException("Cadastre e salve pelo menos um número.");
    if (strict && !channel) throw new UnprocessableEntityException("Escolha e salve o WhatsApp por onde as notificações saem.");
    if (!channel) return 0;
    await this.queue.addBulk(phones.map((phone) => ({ name: "admin-message", data: { userId, phone, text } })));
    return phones.length;
  }

  /** Job "admin-message": envia pelo WhatsApp escolhido. Falha permanente (número inválido, canal recusado) não repete. */
  async send({ userId, phone, text }: AdminMessageJob): Promise<void> {
    if (!userId) return; // job do formato antigo (por restaurante), da fila antes da mudança
    const { channel } = await this.senderOf(userId);
    if (!channel) return; // o WhatsApp foi desconectado depois do agendamento
    if (await isDemoTenant(this.db, channel.tenantId)) return; // conta de demonstração: nenhum aviso sai pelo WhatsApp
    const secrets = this.connectors.secrets(channel.credentials);
    const connector = this.connectors.get("WHATSAPP", secrets)!;
    // WhatsApp por QR Code: quem envia é a instância da Evolution, não o número.
    const target = { externalChannelId: secrets.instance ?? channel.externalId, recipientId: phone.replace(/^\+/, ""), accessToken: secrets.accessToken };
    try {
      await connector.send(target, { type: "TEXT", text });
    } catch (error) {
      if (!(error instanceof PermanentSendError)) throw error;
      this.logger.warn({ userId, err: error }, "Notificação não enviada");
    }
  }
}
