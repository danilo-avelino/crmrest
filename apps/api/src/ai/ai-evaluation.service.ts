import { AUTO_TAG_RULES, type ContactSubject, type MessageContent, type ServiceFault, type ServiceIssue, type TeamReason, withoutAi } from "@dishdesk/shared";
import type { Message } from "@dishdesk/database";
import { InjectQueue } from "@nestjs/bullmq";
import { Inject, Injectable, Logger } from "@nestjs/common";
import type { Queue } from "bullmq";
import { firstName } from "../automations/automation.js";
import { ENV, type Env } from "../config/env.js";
import { refreshContactTags } from "../contacts/contact-tags.service.js";
import { clientText, unansweredMessage } from "../conversations/unanswered.js";
import { DatabaseService } from "../core/database.service.js";
import { type JevAnswer, JevClient, type JevQuestion } from "../defense/jev.client.js";
import { AdminNotificationsService } from "../notifications/admin-notifications.service.js";
import { type AiJob, QUEUES } from "../queues/queues.module.js";
import { RealtimeEmitter } from "../realtime/realtime.emitter.js";
import { transcript } from "./prompts.js";

/**
 * Espera desde a última mensagem da conversa resolvida: a reação do cliente (a nota da pesquisa, o "obrigado") e a
 * conversa retomada logo depois entram numa avaliação só.
 */
export const EVALUATION_DELAY_MS = 60 * 60_000;
/** Mensagens do atendimento que a IA lê (as mais recentes). */
const TRANSCRIPT_LIMIT = 80;

/** Como ler a conversa que vai para o Jev (cada linha começa com o horário e diz quem escreveu). */
const READING_GUIDE =
  'Conversa de um restaurante com um cliente. "Restaurante (automação)" são mensagens automáticas; "(IA)", do atendente virtual; "(atendente)", de uma pessoa da equipe; "(loja)", da loja pelo portal do canal (digitada por alguém ou automática dela). Cada linha começa com o horário.';

/**
 * Do pior para o melhor. O Jev devolve a posição na escala (fracionada), que vira a nota em porcentagem: o primeiro
 * nível é 1%, o último 100%, e os do meio, 25%, 50% e 75%.
 */
const SCORE_LEVELS = [
  "Atendimento rude ou grosseiro: o restaurante ofendeu, debochou ou tratou o cliente com desrespeito.",
  "Cliente mal atendido: o restaurante ignorou o que ele pediu, passou informação errada ou tratou com descaso.",
  "Atendimento educado, mas uma solicitação do cliente ficou sem resposta e sem providência.",
  "Atendeu o que o cliente pediu, mas com uma falha clara: ele esperou mais de 10 minutos por uma resposta, teve de cobrar ou de repetir a pergunta, ou a resposta veio incompleta.",
  "Bom atendimento: educado e atendeu o que o cliente pediu, ou a conversa não tinha pedido (só cumprimento, agradecimento ou aviso).",
];

/** O que conta como solicitação do cliente atendida (a pergunta de "não resolvido" e a nota usam o mesmo critério). */
const REQUEST_RULES =
  'Solicitação é uma pergunta, um pedido, uma reclamação ou um recado do cliente. Cumprimento ("bom dia"), agradecimento, confirmação ("ok", "sim") e mensagem sem pedido não são solicitação. Conta como atendida quando o restaurante respondeu ou tomou uma providência: informar a situação do pedido, confirmar um recado ("ok", "certo", "avisamos"), pedir um dado para verificar ou dizer o que vai fazer. Resposta curta e direta é normal em restaurante e conta como atendimento. O problema da cozinha ou da entrega (atraso, item errado) não deixa a solicitação sem atendimento se o restaurante respondeu e encaminhou.';

/** Mensagens do cliente que o Jev pode apontar como a que ficou sem resposta (as mais recentes). */
const PENDING_CHOICES = 10;

/**
 * Para o alerta de má conduta: qual mensagem do cliente ficou sem resposta. As opções são as últimas mensagens dele
 * (`m1`, `m2`...) e `nenhuma`; `texts` guarda o texto de cada opção.
 */
function pendingQuestion(messages: Message[]): { question: JevQuestion; texts: Record<string, string> } {
  const texts: Record<string, string> = {};
  messages
    .filter((message) => message.direction === "INBOUND")
    .slice(-PENDING_CHOICES)
    .forEach((message, index) => {
      texts[`m${index + 1}`] = clientText(message.type, message.content as MessageContent).slice(0, 300);
    });
  return {
    question: {
      type: "choice",
      instructions: `Qual mensagem do cliente ficou sem resposta e sem providência do restaurante? ${REQUEST_RULES} Se mais de uma ficou sem resposta, escolha a mais recente.`,
      criteria: { ...texts, nenhuma: "Nenhuma: todas as solicitações do cliente foram atendidas." },
    },
    texts,
  };
}

/** A posição na escala (0 até o último nível) em porcentagem, de 1 a 100. */
export function scorePercent(position: number): number {
  return Math.min(100, Math.max(1, Math.round((position / (SCORE_LEVELS.length - 1)) * 100)));
}

const SATISFACTION = {
  satisfeito: "O cliente mostrou satisfação: agradeceu, elogiou ou deu nota alta.",
  insatisfeito: "O cliente reclamou, se irritou ou deu nota baixa.",
  sem_reacao: "Não dá para saber (por exemplo, o cliente parou de responder).",
};

const TEAM_REASON_CRITERIA: Record<TeamReason, string> = {
  atraso: "Reclamação de atraso do pedido.",
  problema_pedido: "Item errado, faltando ou com problema de qualidade.",
  troca_reembolso: "Pediu troca, reembolso ou cancelamento.",
  fora_do_cardapio: "Pergunta que a IA não soube responder.",
  pediu_pessoa: "O cliente pediu para falar com uma pessoa.",
  pedido_grande: "Encomenda, pedido grande ou evento.",
  outro: "Outro motivo.",
};

const SUBJECT_CRITERIA: Record<ContactSubject, string> = {
  pedido_novo: "O cliente quis fazer um pedido ou uma reserva.",
  andamento_pedido: "Quis saber do pedido já feito: se foi recebido, quando sai, onde está.",
  problema_pedido: "Reclamou do pedido: atraso, item errado ou faltando, qualidade, cobrança indevida.",
  cardapio: "Perguntou do cardápio, de preços, ingredientes ou promoções.",
  informacoes: "Perguntou de horário, endereço, área ou taxa de entrega.",
  pagamento: "Tratou de pagamento: formas, Pix, comprovante, troco.",
  elogio: "Escreveu para elogiar ou agradecer.",
  outro: "Outro assunto.",
};

/** `nada` e `nenhuma` não são gravados: a avaliação fica sem problema e sem falha. */
const ISSUE_CRITERIA: Record<ServiceIssue | "nada", string> = {
  demora: "O cliente esperou mais de 10 minutos pela resposta a uma solicitação, ou teve de cobrar a resposta. Demora para responder a um cumprimento não conta.",
  informacao_errada: "O restaurante passou uma informação errada ou contraditória.",
  sem_solucao: "Uma solicitação do cliente ficou sem resposta e sem providência.",
  tom: "Resposta grosseira, irônica ou impaciente. Resposta curta e direta não conta.",
  nada: "Nada deu errado no atendimento (atraso ou erro da cozinha e da entrega não contam aqui).",
};

const FAULT_CRITERIA: Record<ServiceFault | "nenhuma", string> = {
  atendimento: "De quem atendeu: demora, erro ou tom da conversa.",
  operacao: "Da cozinha ou da entrega: pedido atrasado, item errado ou faltando, qualidade da comida.",
  nenhuma: "O cliente não ficou incomodado.",
};

/** As perguntas da avaliação ao Jev. */
export const EVALUATION_QUESTIONS = {
  // A pergunta é pela falha (e não "foi resolvido?"): conversa sem pedido não pode sair como não resolvida.
  unmet: {
    type: "noul",
    instructions: `O cliente fez alguma solicitação que o restaurante deixou sem resposta e sem providência? ${REQUEST_RULES} Se o cliente não fez solicitação, a resposta é não.`,
  },
  satisfaction: { type: "choice", instructions: "Como o cliente reagiu ao atendimento?", criteria: SATISFACTION },
  score: {
    type: "score",
    instructions: `Que nota o atendimento do restaurante merece? Julgue só como o restaurante atendeu: a educação, se respondeu certo e se atendeu o que o cliente pediu. ${REQUEST_RULES} Atraso ou erro da cozinha e da entrega não baixam a nota se o atendimento cuidou bem do cliente, e o cliente parar de responder depois de atendido também não. Comece pelo nível mais alto e só desça por uma falha concreta que dê para apontar na conversa; na dúvida entre dois níveis, fique com o mais alto.`,
    criteria: SCORE_LEVELS,
  },
  teamReason: { type: "choice", instructions: "Qual o principal motivo de o atendimento precisar da equipe?", criteria: TEAM_REASON_CRITERIA },
  subject: { type: "choice", instructions: "Qual o principal assunto do contato do cliente?", criteria: SUBJECT_CRITERIA },
  issue: { type: "choice", instructions: "O que deu errado no atendimento, olhando só a conversa?", criteria: ISSUE_CRITERIA },
  fault: { type: "choice", instructions: "Se o cliente ficou incomodado, de quem foi a falha?", criteria: FAULT_CRITERIA },
  churnRisk: { type: "noul", instructions: "O restaurante corre o risco de perder este cliente por causa do que aconteceu neste atendimento?" },
} satisfies Record<string, JevQuestion>;

/** Agenda a avaliação de um atendimento que acabou de ser resolvido (o job confere se o restaurante tem o módulo). */
export async function scheduleEvaluation(queue: Queue<AiJob>, tenantId: string, conversationId: string, delay = EVALUATION_DELAY_MS): Promise<void> {
  await queue.add("evaluate", { tenantId, conversationId }, { delay });
}

/** O atendimento que vai para o Jev. `evaluate` falso: a equipe não respondeu, e o Jev só confere a má conduta. */
type Attendance = { messages: Message[]; userId: string | null; byPhone: boolean; resolvedBy: string | null; evaluate: boolean };

/**
 * Avaliação automática (E29): quando a conversa é resolvida e a equipe respondeu ao cliente, o Jev (modelo de decisão,
 * sem texto) lê o atendimento e registra se o problema foi resolvido, se o cliente ficou satisfeito, uma nota, o motivo
 * de precisar da equipe, o assunto, o que deu errado, de quem foi a falha e a chance de perder o cliente. Quem sai mal
 * do atendimento ganha a tag "Em recuperação" na hora (a regra fica em refreshContactTags). Sem resposta da equipe, não há chamada de IA: o atendimento só fica registrado. Roda na fila ai,
 * fora do caminho do atendimento.
 *
 * Má conduta (28/11/2026): se uma pessoa apertou "Resolver" e o Jev diz que uma solicitação do cliente ficou sem
 * resposta (a mesma pergunta da nota), a conversa ganha o alerta em nome dela e o gestor é avisado. O cliente não
 * precisa ter a última palavra respondida: um "boa noite" no fim não é solicitação. Sem resposta da equipe, o Jev só é
 * chamado quando a última mensagem do cliente ficou sem resposta nenhuma (nem da IA).
 */
@Injectable()
export class AiEvaluationService {
  private readonly logger = new Logger(AiEvaluationService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly realtime: RealtimeEmitter,
    private readonly jev: JevClient,
    private readonly adminNotifications: AdminNotificationsService,
    @InjectQueue(QUEUES.ai) private readonly ai: Queue<AiJob>,
    @Inject(ENV) private readonly env: Env,
  ) {}

  async evaluate(tenantId: string, conversationId: string, now = new Date()): Promise<void> {
    const scope = { tenantIds: [tenantId] };
    const attendance = await this.db.withTenants(scope, async (tx): Promise<Attendance | { wait: number } | null> => {
      if (!this.jev.enabled) return null;
      const module = await tx.tenantModule.findUnique({ where: { tenantId_module: { tenantId, module: "AI" } }, select: { id: true } });
      if (!module) return null;
      const conversation = await tx.conversation.findUnique({
        where: { id: conversationId },
        select: { id: true, contactId: true, teamOnly: true, status: true, channel: { select: { type: true } }, contact: { select: { tags: true } } },
      });
      if (conversation?.status !== "RESOLVED") return null; // reaberta: será avaliada quando for resolvida de novo
      if (withoutAi(conversation.contact.tags)) return null; // entregador e funcionário: sem avaliação
      // O atendimento é o que veio depois do último já encerrado na conversa: avaliado ou registrado como só da IA.
      const last = { where: { conversationId }, orderBy: { createdAt: "desc" }, select: { createdAt: true } } as const;
      const evaluated = (await tx.conversationEvaluation.findFirst(last))?.createdAt;
      const aiOnly = (await tx.aiOnlyAttendance.findFirst(last))?.createdAt;
      const since = evaluated && aiOnly ? (evaluated > aiOnly ? evaluated : aiOnly) : (evaluated ?? aiOnly);
      const messages = (
        await tx.message.findMany({
          where: { conversationId, direction: { in: ["INBOUND", "OUTBOUND"] }, ...(since && { createdAt: { gt: since } }) },
          orderBy: { createdAt: "desc" },
          take: TRANSCRIPT_LIMIT,
        })
      ).reverse();
      if (!messages.some((message) => message.direction === "INBOUND")) return null; // nada novo do cliente
      // Conversa com mensagem há menos de EVALUATION_DELAY_MS (o cliente voltou a escrever): espera mais.
      const wait = messages.at(-1)!.createdAt.getTime() + EVALUATION_DELAY_MS - now.getTime();
      if (wait > 0) return { wait };
      // Quem apertou "Resolver" neste atendimento (o evento guarda a pessoa desde 28/11/2026). A resolução automática, por
      // inatividade, não tem pessoa: não é má conduta.
      const resolvedBy =
        (
          await tx.message.findFirst({
            where: {
              conversationId,
              type: "SYSTEM",
              sentByUserId: { not: null },
              createdAt: { gte: messages[0]!.createdAt },
              content: { path: ["event"], equals: "resolved" },
            },
            orderBy: { createdAt: "desc" },
            select: { sentByUserId: true },
          })
        )?.sentByUserId ?? null;
      const userId = messages.findLast((message) => message.direction === "OUTBOUND" && message.sentByUserId)?.sentByUserId ?? null;
      // Resposta pelo celular da loja (Evolution) também é da equipe, mesmo sem usuário no sistema.
      const byPhone = !userId && messages.some((message) => message.direction === "OUTBOUND" && !!(message.content as MessageContent).fromPhone);
      if (!userId && !byPhone) {
        // A equipe não respondeu: sem chamada de IA. Se foi chamada (handoff) e ninguém respondeu, não conta como resolvido só pela IA.
        const from = messages[0]!.createdAt;
        const handedOff = !!(await tx.message.findFirst({
          where: { conversationId, type: "SYSTEM", createdAt: { gte: from }, content: { path: ["event"], equals: "handoff" } },
          select: { id: true },
        }));
        await tx.aiOnlyAttendance.create({ data: { tenantId, conversationId, handedOff } });
        // Alguém resolveu com a última mensagem do cliente sem resposta nenhuma: o Jev confere se ela pedia resposta.
        if (resolvedBy && (await unansweredMessage(tx, conversation, this.env)) !== null) {
          return { messages, userId: null, byPhone: false, resolvedBy, evaluate: false };
        }
        return null;
      }
      return { messages, userId, byPhone, resolvedBy, evaluate: true };
    });
    if (!attendance) return;
    if ("wait" in attendance) return scheduleEvaluation(this.ai, tenantId, conversationId, attendance.wait);

    // Uma falha do Jev lança: o BullMQ tenta de novo, sem afetar a conversa. A conversa é de um cliente do restaurante:
    // só vai a provedores que não guardam os dados para treino.
    const state = { como_ler: READING_GUIDE, conversa: transcript(attendance.messages, { withTime: true }) };
    const options = { privateData: true };
    if (!attendance.evaluate) {
      const { answers } = await this.jev.decide(tenantId, state, { unmet: EVALUATION_QUESTIONS.unmet, pending: pendingQuestion(attendance.messages).question }, options);
      await this.misconduct(tenantId, conversationId, attendance, answers.unmet, answers.pending);
      return;
    }
    const pending = attendance.resolvedBy ? pendingQuestion(attendance.messages) : null;
    const { answers, model } = pending
      ? await this.jev.decide(tenantId, state, { ...EVALUATION_QUESTIONS, pending: pending.question }, options)
      : await this.jev.decide(tenantId, state, EVALUATION_QUESTIONS, options);
    const { unmet, satisfaction, score, teamReason, subject, issue, fault, churnRisk } = answers;
    if (unmet.type !== "noul" || score.type !== "score") throw new Error("O Jev recusou avaliar o atendimento.");
    // Recusa na reação ou no motivo: sem reação e outro motivo, em vez de perder a avaliação.
    const reaction = satisfaction.type === "choice" ? satisfaction.choice : "sem_reacao";
    const reason = teamReason.type === "choice" && teamReason.choice in TEAM_REASON_CRITERIA ? (teamReason.choice as TeamReason) : "outro";
    // Recusa nas perguntas novas: o campo fica vazio.
    const choice = <K extends string>(answer: typeof subject, criteria: Record<K, string>, none?: string): K | null =>
      answer.type === "choice" && answer.choice in criteria && answer.choice !== none ? (answer.choice as K) : null;
    const data = {
      resolved: unmet.noul < 0.5,
      satisfied: reaction === "satisfeito" ? true : reaction === "insatisfeito" ? false : null,
      score: scorePercent(score.score),
      teamReason: reason,
      subject: choice(subject, SUBJECT_CRITERIA),
      issue: choice(issue, ISSUE_CRITERIA, "nada"),
      fault: choice(fault, FAULT_CRITERIA, "nenhuma"),
      churnRisk: churnRisk.type === "noul" ? churnRisk.noul : null,
    };
    const atRisk = data.satisfied === false || data.score <= AUTO_TAG_RULES.recoveryMaxScore || (data.churnRisk ?? 0) >= AUTO_TAG_RULES.recoveryMinRisk;
    await this.db.withTenants(scope, async (tx) => {
      await tx.conversationEvaluation.create({ data: { tenantId, conversationId, userId: attendance.userId, byPhone: attendance.byPhone, ...data, model } });
      if (atRisk) await refreshContactTags(tx); // a tag Em recuperação entra na hora
    });
    await this.misconduct(tenantId, conversationId, attendance, unmet, (answers as Partial<Record<string, JevAnswer>>).pending);
    this.realtime.inboxChanged(tenantId, conversationId);
  }

  /**
   * Uma pessoa resolveu e o Jev diz que uma solicitação do cliente ficou sem resposta: o alerta de má conduta entra na
   * conversa, em nome de quem resolveu, com a mensagem que o Jev apontou (ou a última do cliente), e vai para as
   * Avaliações e para o WhatsApp do gestor.
   */
  private async misconduct(tenantId: string, conversationId: string, attendance: Attendance, unmet: JevAnswer, pending: JevAnswer | undefined): Promise<void> {
    const { resolvedBy, messages } = attendance;
    if (!resolvedBy || unmet.type !== "noul" || unmet.noul < 0.5) return;
    const { texts } = pendingQuestion(messages);
    const original = (pending?.type === "choice" ? texts[pending.choice] : undefined) ?? Object.values(texts).at(-1) ?? "[mensagem]";
    const alertId = await this.db.withTenants({ tenantIds: [tenantId] }, async (tx) => {
      const conversation = await tx.conversation.findUniqueOrThrow({ where: { id: conversationId }, select: { channelId: true } });
      const user = await tx.user.findUnique({ where: { id: resolvedBy }, select: { name: true } });
      const name = firstName(user?.name ?? null);
      const alert = await tx.message.create({
        data: {
          tenantId,
          conversationId,
          channelId: conversation.channelId,
          direction: "INTERNAL",
          type: "SYSTEM",
          sentByUserId: resolvedBy,
          content: {
            event: "resolved_unanswered",
            text: `Má conduta: ${name ? `${name} resolveu` : "a equipe resolveu"} a conversa sem responder ao cliente`,
            misconduct: "Resolveu a conversa sem responder ao cliente",
            original,
          } satisfies MessageContent,
        },
        select: { id: true },
      });
      return alert.id;
    });
    // O aviso pelo WhatsApp do administrador não desfaz o alerta da conversa: uma falha fica só no log.
    await this.adminNotifications.misconduct(tenantId, alertId).catch((error: unknown) => {
      this.logger.warn(`Alerta de má conduta da conversa ${conversationId} não agendado: ${error instanceof Error ? error.message : String(error)}`);
    });
    this.realtime.inboxChanged(tenantId, conversationId);
  }
}
