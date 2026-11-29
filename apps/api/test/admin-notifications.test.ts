import type { RatingsReportDto } from "@dishdesk/shared";
import type { INestApplication } from "@nestjs/common";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { AdminNotificationsService, misconductText, weeklyReportText } from "../src/notifications/admin-notifications.service.js";
import { accessTokenFor, admin, createChannelFixture, createTestApp, startMockGraph } from "./helpers.js";

type SentText = { to: string; text: { body: string } };

describe("notificações do login pelo WhatsApp escolhido", () => {
  let app: INestApplication;
  let fx: Awaited<ReturnType<typeof createChannelFixture>>;
  let graph: Awaited<ReturnType<typeof startMockGraph>>;
  let token: string;
  /** Segundo restaurante do mesmo administrador, sem WhatsApp. */
  let branch: { id: string };
  let branchInstagram: { id: string };

  beforeAll(async () => {
    graph = await startMockGraph();
    app = await createTestApp({ CHANNELS_DRY_RUN: "false", META_GRAPH_URL: graph.url });
    fx = await createChannelFixture();
    await admin.tenantMember.updateMany({ where: { tenantId: fx.tenant.id, userId: fx.user.id }, data: { role: "ADMIN" } });
    branch = await admin.tenant.create({
      data: { name: "Filial Pipeline", slug: `filial-${fx.tenant.id}`, members: { create: { userId: fx.user.id, role: "ADMIN" } } },
    });
    branchInstagram = await admin.channel.create({
      data: { tenantId: branch.id, type: "INSTAGRAM", name: "@filial", externalId: `ig-${branch.id}`, credentials: Buffer.from(""), status: "CONNECTED" },
    });
    token = await accessTokenFor(app, fx.user.email, fx.tenant.id);
  });

  afterAll(async () => {
    if (branch) await admin.tenant.deleteMany({ where: { id: branch.id } });
    await fx?.cleanup();
    await app?.close();
    await graph?.close();
  });

  const api = (method: "get" | "put" | "post", path = "") =>
    request(app.getHttpServer())[method](`/api/notifications${path}`).set("Authorization", `Bearer ${token}`);
  /** Mensagens que o WhatsApp escolhido mandou a um número. */
  const sentTo = (phone: string) =>
    graph.requests.filter((req) => req.method === "POST" && (req.body as SentText | null)?.to === phone).map((req) => (req.body as SentText).text.body);

  it("começa vazio, com os WhatsApp e os restaurantes em que o login é administrador", async () => {
    const { body } = await api("get").expect(200);
    expect(body).toEqual({
      phones: [],
      misconduct: true,
      weeklyReport: true,
      channelId: null,
      channels: [{ id: fx.whatsapp.id, name: "WHATSAPP", tenantName: "Restaurante Pipeline" }],
      tenants: ["Filial Pipeline", "Restaurante Pipeline"],
    });
  });

  it("salva os números em E.164, sem repetidos; recusa número inválido e canal que não é WhatsApp dos seus restaurantes", async () => {
    const { body } = await api("put")
      .send({ phones: ["(11) 98765-4321", "+55 11 98765-4321", "86 99973-1647"], misconduct: true, weeklyReport: true, channelId: fx.whatsapp.id })
      .expect(200);
    expect(body).toMatchObject({ phones: ["+5511987654321", "+5586999731647"], channelId: fx.whatsapp.id });

    await api("put").send({ phones: ["123"], misconduct: true, weeklyReport: true, channelId: null }).expect(400);
    await api("put").send({ phones: [], misconduct: true, weeklyReport: true, channelId: branchInstagram.id }).expect(422);
  });

  it("relatório de teste: um só, com os totais e uma linha por restaurante, para cada número", async () => {
    const { body } = await api("post", "/test").expect(200);
    expect(body).toEqual({ sent: 2 });
    await vi.waitFor(() => expect(sentTo("5511987654321")).toHaveLength(1), { timeout: 15_000, interval: 100 });
    await vi.waitFor(() => expect(sentTo("5586999731647")).toHaveLength(1), { timeout: 15_000, interval: 100 });
    const [report] = sentTo("5511987654321");
    expect(report).toContain("📊 *Relatório semanal · Dish Desk*");
    expect(report).toContain("🍽️ *2 restaurantes*");
    expect(report).toContain("🏪 *POR RESTAURANTE*");
    expect(report).toContain("*Filial Pipeline*");
    expect(report).toContain("*Restaurante Pipeline*");
    expect(report).toContain("Configurações → Notificações");
  });

  it("relatório de teste sem número ou sem WhatsApp salvo: recusa e explica", async () => {
    await api("put").send({ phones: [], misconduct: true, weeklyReport: true, channelId: fx.whatsapp.id }).expect(200);
    expect((await api("post", "/test").expect(422)).body.message).toBe("Cadastre e salve pelo menos um número.");
    await api("put").send({ phones: ["11 91234-0000"], misconduct: true, weeklyReport: true, channelId: null }).expect(200);
    expect((await api("post", "/test").expect(422)).body.message).toBe("Escolha e salve o WhatsApp por onde as notificações saem.");
  });

  it("alerta de má conduta de um restaurante sem WhatsApp sai pelo WhatsApp escolhido; desligado, não sai", async () => {
    const contact = await admin.contact.create({ data: { tenantId: branch.id, name: "Ana Souza" } });
    const conversation = await admin.conversation.create({
      data: { tenantId: branch.id, contactId: contact.id, channelId: branchInstagram.id, status: "OPEN" },
    });
    const blocked = await admin.message.create({
      data: {
        tenantId: branch.id,
        conversationId: conversation.id,
        channelId: branchInstagram.id,
        direction: "INTERNAL",
        type: "TEXT",
        sentByUserId: fx.user.id,
        content: { original: "cala a boca vc", misconduct: "Mandou o cliente calar a boca", aiReview: "blocked" },
      },
    });
    const notifications = app.get(AdminNotificationsService);

    await api("put").send({ phones: ["11 91234-5678"], misconduct: false, weeklyReport: true, channelId: fx.whatsapp.id }).expect(200);
    await notifications.misconduct(branch.id, blocked.id);
    await api("put").send({ phones: ["11 91234-5678"], misconduct: true, weeklyReport: true, channelId: fx.whatsapp.id }).expect(200);
    await notifications.misconduct(branch.id, blocked.id);

    await vi.waitFor(() => expect(sentTo("5511912345678")).toHaveLength(1), { timeout: 15_000, interval: 100 });
    const [alert] = sentTo("5511912345678");
    expect(alert).toContain("🚨 *Alerta de má conduta · Dish Desk*");
    expect(alert).toContain("🍽️ *Filial Pipeline*");
    expect(alert).toContain("A IA bloqueou uma resposta de *Atendente Pipeline* ao cliente *Ana Souza*");
    expect(alert).toContain('📝 *Mensagem:* "cala a boca vc"');
    expect(alert).toContain("❗ *Motivo:* Mandou o cliente calar a boca");
  });
});

describe("textos das notificações", () => {
  const report = (ai: Partial<NonNullable<RatingsReportDto["ai"]>> | null): RatingsReportDto => ({
    summary: { ratings: 4, averageScore: 4.5, answered: 10, averageResponseSeconds: 200, handoffs: 12 },
    unanswered: [{ tenantId: "t", conversationId: "c1", contactName: null, calledAt: "", afterHours: false }],
    recovering: 0,
    scoreCounts: [0, 0, 0, 1, 3],
    agents: [],
    recent: [],
    ai: ai && {
      evaluations: 20,
      averageScore: 82.6,
      resolved: 18,
      reacted: 0,
      satisfied: 0,
      lowScores: 0,
      onlyAi: 15,
      withTeam: 5,
      noTeamReply: 0,
      teamReasons: [],
      subjects: [],
      issues: [],
      faults: { atendimento: 0, operacao: 0 },
      atRisk: 0,
      waiting: { closed: 0, full_auto: 0, offline: 0 },
      reviews: [],
      rewriteExample: null,
      agents: [],
      recent: [],
      misconduct: [],
      ...ai,
    },
  });
  const from = new Date("2026-10-19T12:00:00Z");
  const to = new Date("2026-10-26T12:00:00Z");

  it("relatório semanal: números, tempo, motivos com % e barra, avaliações e má conduta", () => {
    const text = weeklyReportText(
      "Mobydick",
      248,
      report({
        teamReasons: [
          { reason: "atraso", count: 6 },
          { reason: "problema_pedido", count: 3 },
          { reason: "outro", count: 1 },
        ],
        misconduct: [{ kind: "blocked", messageId: "m", tenantId: "t", conversationId: "c", contactName: null, agentName: null, original: "", reason: "", createdAt: "" }],
      }),
      from,
      to,
    );
    expect(text).toContain("📅 19/10 a 26/10 (últimos 7 dias)");
    expect(text).toContain("• *248* conversas");
    expect(text).toContain("• *12* chamados para a equipe");
    expect(text).toContain("• 🤖 *75%* dos atendimentos só com a IA");
    expect(text).toContain("• Média da equipe: *3 min*");
    expect(text).toContain("• ⚠️ *1* chamado ficou sem resposta");
    expect(text).toContain("Reclamação de atraso\n▰▰▰▰▰▰▱▱▱▱ *60%* (6)");
    expect(text).toContain("Problema no pedido\n▰▰▰▱▱▱▱▱▱▱ *30%* (3)");
    expect(text).toContain("• Clientes: *4,5* de 5 (4 notas)");
    expect(text).toContain("• IA: *83%* (20 atendimentos)");
    expect(text).toContain("• ✅ *90%* dos problemas resolvidos");
    expect(text).toContain("🚨 *1* alerta de má conduta na semana");
  });

  it("relatório de vários restaurantes: uma linha por restaurante; de um só, sem a seção", () => {
    const quiet = { ...report(null), summary: { ratings: 0, averageScore: null, answered: 0, averageResponseSeconds: null, handoffs: 1 } };
    const group = weeklyReportText("2 restaurantes", 10, report(null), from, to, [
      { name: "Aglio Nero", conversations: 7, report: report(null) },
      { name: "Nippon", conversations: 1, report: quiet },
    ]);
    expect(group).toContain("🍽️ *2 restaurantes*");
    expect(group).toContain("*Aglio Nero*\n💬 7 conversas · 🙋 12 chamados · ⏱️ 3 min · ⭐ 4,5");
    expect(group).toContain("*Nippon*\n💬 1 conversa · 🙋 1 chamado");
    expect(weeklyReportText("Mobydick", 1, report(null), from, to)).not.toContain("POR RESTAURANTE");
  });

  it("restaurante sem o módulo de IA: sem motivos, sem IA e sem má conduta", () => {
    const text = weeklyReportText("Mobydick", 1, report(null), from, to);
    expect(text).toContain("• *1* conversa");
    expect(text).not.toContain("MOTIVOS");
    expect(text).not.toContain("🤖");
    expect(text).not.toContain("• IA:");
    expect(text).not.toContain("má conduta");
  });

  it("alerta de má conduta corta mensagens longas", () => {
    const text = misconductText({ restaurant: "Mobydick", agent: null, contact: null, original: "a".repeat(400), reason: "Ofensa", at: to });
    expect(text).toContain("A IA bloqueou uma resposta de *um atendente* ao cliente *sem nome*");
    expect(text).toContain(`"${"a".repeat(300)}…"`);
  });
});
