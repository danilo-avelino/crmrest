import type { MessageContent } from "@dishdesk/shared";
import type { INestApplication } from "@nestjs/common";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { AiEvaluationService, EVALUATION_DELAY_MS } from "../src/ai/ai-evaluation.service.js";
import { misconductText } from "../src/notifications/admin-notifications.service.js";
import { accessTokenFor, admin, createChannelFixture, createTestApp, startMockGraph } from "./helpers.js";

type SentText = { to: string; text: { body: string } };
type Row = { direction: "INBOUND" | "OUTBOUND"; text?: string; type?: "TEXT" | "STICKER" | "AUDIO"; content?: MessageContent; byTeam?: boolean };
type JevBody = { questions: Record<string, { criteria?: Record<string, string> }> };

/** O que o Jev responde na avaliação: as perguntas que ele não recebe ficam de fora. */
function jevAnswers(unmet: number, pending?: string) {
  return {
    unmet: { type: "noul", noul: unmet },
    satisfaction: { type: "choice", choice: "sem_reacao" },
    score: { type: "score", score: unmet >= 0.5 ? 2 : 4 },
    teamReason: { type: "choice", choice: "outro" },
    subject: { type: "choice", choice: "outro" },
    issue: { type: "choice", choice: unmet >= 0.5 ? "sem_solucao" : "nada" },
    fault: { type: "choice", choice: "nenhuma" },
    churnRisk: { type: "noul", noul: 0.1 },
    ...(pending && { pending: { type: "choice", choice: pending } }),
  };
}

describe("má conduta: a avaliação do Jev decide se a conversa foi resolvida sem responder ao cliente", () => {
  let app: INestApplication;
  let fx: Awaited<ReturnType<typeof createChannelFixture>>;
  let graph: Awaited<ReturnType<typeof startMockGraph>>;
  let jev: Awaited<ReturnType<typeof startMockGraph>>;
  let answers: Record<string, unknown> = jevAnswers(0);
  let token: string;

  beforeAll(async () => {
    graph = await startMockGraph();
    jev = await startMockGraph();
    jev.reply(() => ({ status: 200, body: { model: "typesafe/jev-1.14-20261101", answers } }));
    app = await createTestApp({ CHANNELS_DRY_RUN: "false", META_GRAPH_URL: graph.url, JEV_API_KEY: "chave-de-teste", JEV_URL: `${jev.url}/api/alpha/decisions` });
    fx = await createChannelFixture();
    await admin.tenantMember.updateMany({ where: { tenantId: fx.tenant.id, userId: fx.user.id }, data: { role: "ADMIN" } });
    await admin.tenantModule.create({ data: { tenantId: fx.tenant.id, module: "AI" } });
    await admin.tenant.update({
      where: { id: fx.tenant.id },
      data: { settings: { adminNotifications: { phones: ["+5511955554444"], misconduct: true, weeklyReport: false } } },
    });
    token = await accessTokenFor(app, fx.user.email, fx.tenant.id);
  });

  afterAll(async () => {
    await fx?.cleanup();
    await app?.close();
    await graph?.close();
    await jev?.close();
  });

  const api = (method: "get" | "patch", path: string) => request(app.getHttpServer())[method](`/api${path}`).set("Authorization", `Bearer ${token}`);
  const sentTo = (phone: string) =>
    graph.requests.filter((req) => req.method === "POST" && (req.body as SentText | null)?.to === phone).map((req) => (req.body as SentText).text.body);

  /** Conversa aberta com as mensagens na ordem de entrada. `byTeam`: resposta de uma pessoa da equipe. */
  async function chat(name: string, rows: Row[], tags: string[] = []) {
    const contact = await admin.contact.create({ data: { tenantId: fx.tenant.id, name, tags } });
    const conversation = await admin.conversation.create({
      data: { tenantId: fx.tenant.id, contactId: contact.id, channelId: fx.whatsapp.id, status: "OPEN", teamInvolved: true },
    });
    for (const row of rows) {
      await admin.message.create({
        data: {
          tenantId: fx.tenant.id,
          conversationId: conversation.id,
          channelId: fx.whatsapp.id,
          direction: row.direction,
          type: row.type ?? "TEXT",
          status: row.direction === "INBOUND" ? "DELIVERED" : "SENT",
          content: row.content ?? (row.text ? { text: row.text } : {}),
          ...(row.byTeam && { sentByUserId: fx.user.id }),
        },
      });
    }
    return conversation.id;
  }
  const alertsOf = (conversationId: string) =>
    admin.message.findMany({ where: { conversationId, content: { path: ["event"], equals: "resolved_unanswered" } } });
  /**
   * O painel avisa antes (`unanswered`); resolver não gera alerta na hora; a avaliação (1 h depois) chama o Jev
   * (`asked`: as perguntas feitas) e decide.
   */
  async function resolve(conversationId: string) {
    const before = (await api("get", `/conversations/${conversationId}/messages`).expect(200)).body.unanswered as boolean;
    await api("patch", `/conversations/${conversationId}`).send({ status: "RESOLVED" }).expect(200);
    expect(await alertsOf(conversationId)).toHaveLength(0);
    const calls = jev.requests.length;
    await app.get(AiEvaluationService).evaluate(fx.tenant.id, conversationId, new Date(Date.now() + EVALUATION_DELAY_MS));
    const asked = jev.requests.slice(calls).map((req) => (req.body as JevBody).questions);
    return { before, asked, alerts: await alertsOf(conversationId) };
  }

  it("sem resposta nenhuma da equipe e o Jev confirma: alerta na conversa, nas Avaliações e no WhatsApp do gestor", async () => {
    const id = await chat("Carla Dias", [
      { direction: "INBOUND", text: "Quero uma coca também" },
      { direction: "OUTBOUND", text: "Claro! Qual refrigerante?", content: { text: "Claro! Qual refrigerante?", aiReply: true } },
      { direction: "INBOUND", text: "Alguém pode falar comigo, por favor??" },
      { direction: "INBOUND", text: "ok" },
    ]);
    answers = { unmet: { type: "noul", noul: 0.9 }, pending: { type: "choice", choice: "m2" } };
    const { before, asked, alerts } = await resolve(id);
    expect(before).toBe(true);
    // A equipe não respondeu: o Jev só confere a má conduta, sem a nota do atendimento.
    expect(asked.map(Object.keys)).toEqual([["unmet", "pending"]]);
    expect(asked[0]!.pending!.criteria).toMatchObject({ m1: "Quero uma coca também", m2: "Alguém pode falar comigo, por favor??", m3: "ok" });
    expect(alerts).toMatchObject([
      {
        direction: "INTERNAL",
        type: "SYSTEM",
        sentByUserId: fx.user.id,
        content: {
          event: "resolved_unanswered",
          text: "Má conduta: Atendente resolveu a conversa sem responder ao cliente",
          misconduct: "Resolveu a conversa sem responder ao cliente",
          original: "Alguém pode falar comigo, por favor??",
        },
      },
    ]);
    // O evento de resolvida guarda quem resolveu.
    const resolvedEvent = await admin.message.findFirstOrThrow({ where: { conversationId: id, content: { path: ["event"], equals: "resolved" } } });
    expect(resolvedEvent.sentByUserId).toBe(fx.user.id);
    // Resolvida, o painel não avisa mais.
    expect((await api("get", `/conversations/${id}/messages`).expect(200)).body.unanswered).toBe(false);

    await vi.waitFor(() => expect(sentTo("5511955554444")).toHaveLength(1), { timeout: 15_000, interval: 100 });
    const [text] = sentTo("5511955554444");
    expect(text).toContain("🚨 *Alerta de má conduta · Dish Desk*");
    expect(text).toContain("*Atendente Pipeline* resolveu a conversa do cliente *Carla Dias* sem responder a ele.");
    expect(text).toContain('📝 *Última mensagem do cliente:* "Alguém pode falar comigo, por favor??"');

    const report = await api("get", `/reports/ratings?tenantId=${fx.tenant.id}&period=today`).expect(200);
    expect(report.body.ai.misconduct).toContainEqual({
      kind: "unanswered",
      messageId: alerts[0]!.id,
      tenantId: fx.tenant.id,
      conversationId: id,
      contactName: "Carla Dias",
      agentName: "Atendente Pipeline",
      original: "Alguém pode falar comigo, por favor??",
      reason: "Resolveu a conversa sem responder ao cliente",
      createdAt: alerts[0]!.createdAt.toISOString(),
    });
  });

  it("a equipe respondeu e o cliente falou por último sem pedir nada: não é má conduta", async () => {
    const id = await chat("Bruna Melo", [
      { direction: "INBOUND", text: "Meu pedido não chegou" },
      { direction: "OUTBOUND", text: "Já saiu, chega em 10 min", byTeam: true },
      { direction: "INBOUND", text: "Tá bom, vou esperar aqui então" },
    ]);
    answers = jevAnswers(0.1, "nenhuma");
    const { before, asked, alerts } = await resolve(id);
    expect(before).toBe(true); // o painel avisa, mas quem decide é o Jev
    expect(Object.keys(asked[0]!)).toContain("pending");
    expect(alerts).toHaveLength(0);
    expect(await admin.conversationEvaluation.findFirstOrThrow({ where: { conversationId: id } })).toMatchObject({ resolved: true });
  });

  it("a equipe respondeu, mas uma pergunta do meio ficou sem resposta: alerta com a mensagem que o Jev apontou", async () => {
    const id = await chat("Davi Lima", [
      { direction: "INBOUND", text: "Vocês entregam no Centro?" },
      { direction: "INBOUND", text: "E aceitam Pix?" },
      { direction: "OUTBOUND", text: "Entregamos sim!", byTeam: true },
      { direction: "INBOUND", text: "Boa noite" },
    ]);
    answers = jevAnswers(0.8, "m2");
    const { alerts } = await resolve(id);
    expect(alerts).toMatchObject([{ sentByUserId: fx.user.id, content: { original: "E aceitam Pix?" } }]);
    expect(await admin.conversationEvaluation.findFirstOrThrow({ where: { conversationId: id } })).toMatchObject({ resolved: false });
  });

  it("áudio sem resposta: sem a mensagem apontada, o alerta leva a última do cliente", async () => {
    const id = await chat("Elisa Prado", [{ direction: "INBOUND", type: "AUDIO", content: { media: { mimeType: "audio/ogg" } } }]);
    answers = { unmet: { type: "noul", noul: 0.7 }, pending: { type: "refusal" } };
    const { alerts } = await resolve(id);
    expect(alerts).toMatchObject([{ content: { original: "[áudio]" } }]);
  });

  it("sem pendência na conversa, o Jev nem é chamado: respondido pela IA, só encerramento, funcionário ou bot", async () => {
    answers = { unmet: { type: "noul", noul: 0.9 }, pending: { type: "choice", choice: "m1" } };
    const cases = [
      await chat("Respondido pela IA", [
        { direction: "INBOUND", text: "Que horas abrem?" },
        { direction: "OUTBOUND", content: { text: "Às 18h", aiReply: true } },
      ]),
      await chat("Só agradeceu", [
        { direction: "INBOUND", text: "Cadê meu pedido?" },
        { direction: "OUTBOUND", content: { text: "Saiu agora", aiReply: true } },
        { direction: "INBOUND", text: "Mt obrigadaa, boa noite" },
        { direction: "INBOUND", text: "👍" },
        { direction: "INBOUND", type: "STICKER", content: { media: { mimeType: "image/webp" } } },
      ]),
      await chat("Funcionário", [{ direction: "INBOUND", text: "Chego às 18h amanhã" }], ["Funcionário"]),
      await chat("Bot", [{ direction: "INBOUND", text: "Promoção imperdível" }], ["Bot"]),
    ];
    for (const id of cases) {
      const { asked, alerts } = await resolve(id);
      expect({ id, asked: asked.length, alerts: alerts.length }).toEqual({ id, asked: 0, alerts: 0 });
    }
  });
});

describe("texto do alerta de conversa sem resposta", () => {
  it("diz quem resolveu, o cliente e a última mensagem dele", () => {
    const text = misconductText({
      restaurant: "Mobydick",
      agent: null,
      contact: null,
      original: "Qual o sabor?",
      reason: "Resolveu a conversa sem responder ao cliente",
      at: new Date("2026-11-24T22:10:00Z"),
      unanswered: true,
    });
    expect(text).toContain("*um atendente* resolveu a conversa do cliente *sem nome* sem responder a ele.");
    expect(text).toContain('📝 *Última mensagem do cliente:* "Qual o sabor?"');
    expect(text).toContain("🕐 24/11 às 19:10");
    expect(text).not.toContain("A IA bloqueou");
  });
});
