import { z } from "zod";
import { toE164 } from "./contacts.js";
import { type AutomationMessages, PERSONALITY_MESSAGES, Personality, personalityOf } from "./personalities.js";

export const ORDER_LINKS_MAX = 5;

/** Link que a IA manda quando o cliente quer pedir ou ver o cardápio (e a opção "2 - Fazer um pedido" do menu). */
export const OrderLink = z.object({
  label: z.string().trim().min(1, "Informe o nome do link.").max(40, "Use até 40 caracteres."),
  url: z
    .string()
    .trim()
    .max(500, "Endereço longo demais.")
    .pipe(z.url({ protocol: /^https?$/, error: "Use um endereço completo, começando com https://" })),
});
export type OrderLink = z.infer<typeof OrderLink>;

export const UpdateOrderLinksRequest = z.object({
  orderLinks: z.array(OrderLink).max(ORDER_LINKS_MAX, `No máximo ${ORDER_LINKS_MAX} links.`),
});
export type UpdateOrderLinksRequest = z.infer<typeof UpdateOrderLinksRequest>;

/** Configurações de um restaurante na página Configurações. */
export type TenantSettingsDto = {
  tenantId: string;
  tenantName: string;
  /** Só o administrador do restaurante altera. */
  canEdit: boolean;
  personality: Personality;
  orderLinks: OrderLink[];
  businessHours: BusinessHours;
  orderForecast: OrderForecastSettings;
  reviewInvite: ReviewInviteSettings;
  /** Pausas no atendimento da loja (feriado, falta de energia), em Configurações → Horário. */
  closures: StoreClosure[];
  /** Dish Desk pausado: sem automações nem IA (ver PauseSettings). */
  paused: boolean;
};

/** Os links guardados em `tenant.settings` (um valor fora do formato conta como nenhum link). */
export function orderLinksOf(settings: unknown): OrderLink[] {
  return z.looseObject({ orderLinks: z.array(OrderLink).optional() }).safeParse(settings).data?.orderLinks ?? [];
}

/** O texto que o cliente recebe com os links (o mesmo da automação); `intro` é o da personalidade. */
export function orderLinksMessage(links: OrderLink[], intro: string): string {
  return `${intro}\n${links.map((link) => `• ${link.label}: ${link.url}`).join("\n")}`;
}

/** Resposta rápida (atalho "/" no composer). O atalho aceita "/atraso" ou "atraso" e é guardado sem a barra. */
export const QuickReplyRequest = z.object({
  shortcut: z
    .string()
    .trim()
    .transform((value) => value.replace(/^\//, "").toLowerCase())
    .pipe(z.string().regex(/^[a-z0-9_-]{1,30}$/, "Use letras sem acento, números, - ou _ (até 30), sem espaços.")),
  content: z.string().trim().min(1, "Escreva a resposta.").max(1000, "Use até 1000 caracteres."),
});
export type QuickReplyRequest = z.infer<typeof QuickReplyRequest>;

// ---------- Mensagens automáticas (E15) ----------

/**
 * Todas as mensagens das automações do restaurante: as da personalidade, com a de fora do horário que o admin escreveu.
 * Os textos que o admin trocava (`automationTexts` em `tenant.settings`) não valem mais: com a IA no atendimento, o menu
 * só entra quando ela não responde.
 */
export function automationMessagesOf(settings: unknown): AutomationMessages {
  return { ...PERSONALITY_MESSAGES[personalityOf(settings)], closedMessage: businessHoursOf(settings).closedMessage };
}

export const UpdatePersonalityRequest = z.object({ personality: Personality });
export type UpdatePersonalityRequest = z.infer<typeof UpdatePersonalityRequest>;

// ---------- Previsão de saída do pedido (E26) ----------

/** showQueue: a mensagem de previsão diz quantos pedidos estão na frente na cozinha (ligado por padrão). */
export const OrderForecastSettings = z.object({ showQueue: z.boolean() });
export type OrderForecastSettings = z.infer<typeof OrderForecastSettings>;

export function orderForecastOf(settings: unknown): OrderForecastSettings {
  const saved = z.looseObject({ orderForecast: OrderForecastSettings.optional() }).safeParse(settings).data?.orderForecast;
  return saved ?? { showQueue: true };
}

// ---------- Convite de avaliação no iFood (E32) ----------

/** enabled: o Dish Desk escreve no chat do pedido do iFood pedindo a avaliação da loja (desligado por padrão). */
export const ReviewInviteSettings = z.object({ enabled: z.boolean() });
export type ReviewInviteSettings = z.infer<typeof ReviewInviteSettings>;

export function reviewInviteOf(settings: unknown): ReviewInviteSettings {
  const saved = z.looseObject({ reviewInvite: ReviewInviteSettings.optional() }).safeParse(settings).data?.reviewInvite;
  return saved ?? { enabled: false };
}

// ---------- Dish Desk pausado ----------

/**
 * paused: nenhuma automação nem a IA age nos canais do restaurante. As mensagens continuam chegando e ficam não lidas,
 * esperando a equipe, que ainda responde pela Inbox (desligado por padrão).
 */
export const PauseSettings = z.object({ paused: z.boolean() });
export type PauseSettings = z.infer<typeof PauseSettings>;

export function pausedOf(settings: unknown): boolean {
  return z.looseObject({ paused: z.boolean().optional() }).safeParse(settings).data?.paused ?? false;
}

// ---------- Notificações pelo WhatsApp (do login) ----------

export const ADMIN_PHONES_MAX = 5;

const AdminPhone = z
  .string()
  .trim()
  .refine((value) => toE164(value) !== null, "Informe um telefone válido, com DDD.")
  .transform((value) => toE164(value)!);

/**
 * Notificações do login (Configurações → Notificações): os números que recebem o alerta de má conduta e o relatório
 * semanal dos restaurantes em que a pessoa é administradora, pelo WhatsApp escolhido (`channelId`).
 */
export const UserNotifications = z.object({
  phones: z
    .array(AdminPhone)
    .max(ADMIN_PHONES_MAX, `No máximo ${ADMIN_PHONES_MAX} números.`)
    .transform((phones) => [...new Set(phones)]),
  misconduct: z.boolean(),
  weeklyReport: z.boolean(),
  channelId: z.uuid().nullable(),
});
export type UserNotifications = z.infer<typeof UserNotifications>;

/** Um WhatsApp conectado de um restaurante em que a pessoa é administradora: as opções de remetente. */
export type NotificationChannelOption = { id: string; name: string; tenantName: string };

export type UserNotificationsDto = UserNotifications & {
  channels: NotificationChannelOption[];
  /** Os restaurantes que entram no relatório (onde a pessoa é administradora). */
  tenants: string[];
};

/** As opções do menu de atendimento: fixas, porque a automação lê a resposta pelo número. */
export const MENU_OPTIONS = "1 - Falar sobre um pedido\n2 - Fazer um pedido\n3 - Outro assunto";

/** As opções do menu do entregador (cadastro com a tag Entregador), também lidas pelo número. */
export const COURIER_MENU_OPTIONS =
  "1 - Avisar que cheguei (iFood)\n2 - Avisar que deixei na portaria (iFood)\n3 - Problema com um pedido\n4 - Outro assunto";

/** Saudação + opções. Sem nome, "{nome}" sai junto com a vírgula: "Olá, {nome}!" vira "Olá!". */
export function menuMessage(greeting: string, name?: string, options = MENU_OPTIONS): string {
  const text = name ? greeting.replaceAll("{nome}", name) : greeting.replace(/,?[ \t]*\{nome\}/g, "");
  return `${text}\n${options}`;
}

// ---------- Horário de funcionamento (E15) ----------

export const WEEKDAY_LABELS = ["Domingo", "Segunda", "Terça", "Quarta", "Quinta", "Sexta", "Sábado"] as const;

const Clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use horas no formato 18:00.");
const minutesOf = (clock: string) => Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3));
const crossesMidnight = (shift: { open: string; close: string }) => minutesOf(shift.close) <= minutesOf(shift.open);

/** Fechar antes de abrir (18:00 às 02:00) passa da meia-noite. */
const Shift = z.object({ open: Clock, close: Clock }).refine((shift) => shift.open !== shift.close, "Abertura e fechamento iguais.");
export const MAX_SHIFTS_PER_DAY = 3;

/**
 * Turnos do dia em ordem (11:00 às 15:00 e 16:00 às 23:00); [] = fechado o dia todo. Só o último passa da meia-noite.
 * Aceita o formato antigo, salvo antes dos turnos: um turno só, ou null para fechado.
 */
const DayHours = z.preprocess(
  (day) => (day === null ? [] : Array.isArray(day) ? day : [day]),
  z
    .array(Shift)
    .max(MAX_SHIFTS_PER_DAY, `Use até ${MAX_SHIFTS_PER_DAY} horários por dia.`)
    .refine(
      (shifts) => shifts.every((shift, i) => i === 0 || (!crossesMidnight(shifts[i - 1]!) && minutesOf(shift.open) >= minutesOf(shifts[i - 1]!.close))),
      "Os horários de um dia não podem se sobrepor: comece o seguinte depois que o anterior fecha.",
    ),
);

export const BusinessHours = z.object({
  /** Desligado: a mensagem de fora do horário nunca sai. */
  enabled: z.boolean(),
  /** Índice 0 = domingo. */
  days: z.array(DayHours).length(7),
  closedMessage: z.string().trim().min(1, "Escreva a mensagem.").max(1000, "Use até 1000 caracteres."),
});
export type BusinessHours = z.infer<typeof BusinessHours>;

export const DEFAULT_BUSINESS_HOURS: BusinessHours = {
  enabled: false,
  days: Array.from({ length: 7 }, () => [{ open: "11:00", close: "23:00" }]),
  closedMessage: PERSONALITY_MESSAGES.cordial.closedMessage,
};

/**
 * Pausa no atendimento da loja, fora do horário da semana: feriado, férias, falta de energia. Durante ela o restaurante
 * está fechado para a IA, para o aviso de fora do horário e para o cardápio digital. Sem `until`, vale até alguém
 * encerrar a pausa ("sem energia, sem previsão"). Fica em `tenant.settings.closures`, fora do `businessHours`: salvar o
 * horário da semana não apaga as pausas.
 */
export const StoreClosure = z
  .object({
    id: z.string().min(1).max(40),
    from: z.iso.datetime({ offset: true }),
    until: z.iso.datetime({ offset: true }).nullable(),
    reason: z.string().trim().min(1, "Escreva o motivo.").max(120, "Use até 120 caracteres."),
  })
  .refine((closure) => !closure.until || Date.parse(closure.until) > Date.parse(closure.from), "O fim da pausa precisa ser depois do início.");
export type StoreClosure = z.infer<typeof StoreClosure>;

export const MAX_STORE_CLOSURES = 30;
export const UpdateStoreClosuresRequest = z.object({
  closures: z.array(StoreClosure).max(MAX_STORE_CLOSURES, `Use até ${MAX_STORE_CLOSURES} pausas.`),
});
export type UpdateStoreClosuresRequest = z.infer<typeof UpdateStoreClosuresRequest>;

export function closuresOf(settings: unknown): StoreClosure[] {
  return z.looseObject({ closures: z.array(StoreClosure).optional() }).safeParse(settings).data?.closures ?? [];
}

/** Horário da semana com as pausas da loja: o que decide se o restaurante está aberto. */
export type OpeningHours = BusinessHours & { closures?: StoreClosure[] };

/** Sem horário salvo, a mensagem de fora do horário é a da personalidade. Vem com as pausas da loja. */
export function businessHoursOf(settings: unknown): BusinessHours & { closures: StoreClosure[] } {
  const saved = z.looseObject({ businessHours: BusinessHours.optional() }).safeParse(settings).data?.businessHours;
  const hours = saved ?? { ...DEFAULT_BUSINESS_HOURS, closedMessage: PERSONALITY_MESSAGES[personalityOf(settings)].closedMessage };
  return { ...hours, closures: closuresOf(settings) };
}

// ---------- Loja do cardápio digital ----------

const Cents = z.number().int().min(0);
const text = (max: number) => z.string().trim().max(max);

const LatLng = z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) });

/** Área de entrega desenhada no mapa (N6): círculo a partir da loja (de `minKm` a `maxKm`) ou polígono. */
export const DeliveryArea = z.object({
  id: z.string().min(1).max(40),
  name: text(60).min(1),
  shape: z.discriminatedUnion("type", [
    z.object({ type: z.literal("circle"), minKm: z.number().min(0).max(200), maxKm: z.number().positive().max(200) }),
    z.object({ type: z.literal("polygon"), points: z.array(LatLng).min(3).max(100) }),
  ]),
  feeCents: Cents,
  /** Prazo da área; sem ele vale o prazo padrão da loja. */
  etaMinMinutes: z.number().int().min(0).max(600).optional(),
  etaMaxMinutes: z.number().int().min(0).max(600).optional(),
});
export type DeliveryArea = z.infer<typeof DeliveryArea>;

/** Zona sem entrega (polígono desenhado no mapa): endereço dentro dela não recebe pedido, em qualquer forma de cobrar. */
export const BlockedZone = z.object({
  id: z.string().min(1).max(40),
  name: text(60).min(1),
  points: z.array(LatLng).min(3).max(100),
});
export type BlockedZone = z.infer<typeof BlockedZone>;

/**
 * Configurações da loja do cardápio digital (em `tenant.settings.menuStore`). O horário de funcionamento é o
 * `businessHours`, não se repete aqui. Dinheiro sempre em centavos inteiros.
 */
export const MenuStoreSettings = z.object({
  address: z.object({
    street: text(120),
    number: text(20),
    district: text(80),
    city: text(80),
    state: text(2),
    zip: text(9),
    lat: z.number().min(-90).max(90).optional(),
    lng: z.number().min(-180).max(180).optional(),
  }),
  pickupEnabled: z.boolean(),
  /** Tempo de preparo para retirada, em minutos. */
  prepMinutes: z.number().int().min(0).max(600),
  /**
   * Entrega por bairro (taxa de cada um), por raio (taxa até cada distância, em km) ou por área desenhada no mapa
   * (círculos e polígonos, board N6; onde duas se cruzam vale a de menor taxa).
   */
  delivery: z.discriminatedUnion("mode", [
    z.object({ mode: z.literal("BY_DISTRICT"), districts: z.array(z.object({ district: text(80).min(1), feeCents: Cents })).max(500) }),
    z.object({ mode: z.literal("BY_RADIUS"), radii: z.array(z.object({ maxKm: z.number().positive().max(200), feeCents: Cents })).max(50) }),
    z.object({ mode: z.literal("BY_AREA"), areas: z.array(DeliveryArea).max(50) }),
  ]),
  /** Zonas sem entrega: valem por cima de bairro, raio e área (o endereço precisa ter lat/lng). */
  blockedZones: z.array(BlockedZone).max(50).optional(),
  minOrderCents: Cents,
  /** Pedido com subtotal a partir deste valor não paga frete (vazio: nunca). */
  freeDeliveryFromCents: Cents.optional(),
  deliveryMinMinutes: z.number().int().min(0).max(600),
  deliveryMaxMinutes: z.number().int().min(0).max(600),
  paymentMethods: z.array(z.enum(["pix", "cash", "credit", "debit", "pix_on_delivery"])).min(1),
  scheduling: z.object({
    enabled: z.boolean(),
    /** Antecedência mínima para agendar, em minutos. */
    minLeadMinutes: z.number().int().min(0).max(10080),
    /** Tamanho de cada faixa de horário, em minutos. */
    slotMinutes: z.number().int().min(5).max(240),
  }),
  /** Marca e contato da loja (F2-13). Tudo opcional: quem não preencheu fica com os padrões da página pública. */
  logoUrl: z.string().max(500).optional(),
  coverUrl: z.string().max(500).optional(),
  /** Cor de destaque da página pública (hex `#RRGGBB`); sem ela vale `DEFAULT_MENU_ACCENT`. */
  accentColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
  /** Tema completo: a cor de destaque também tinge o fundo, as faixas e as bordas do cardápio público. */
  brandTheme: z.boolean().optional(),
  city: text(80).optional(),
  phone: text(20).optional(),
  cnpj: text(18).optional(),
  about: text(500).optional(),
  /** Meta Ads (F7-03): Pixel do restaurante no cardápio público (só com o consentimento do visitante) e o código de teste de eventos. */
  metaPixelId: z.string().regex(/^\d{8,20}$/, "O Pixel ID tem só números (8 a 20).").optional(),
  metaTestEventCode: text(40).optional(),
  /** Pix online (F6): recebedor da Pagar.me do restaurante. Só a equipe da plataforma define (o PUT da loja não muda). */
  pixRecipientId: z.string().regex(/^re_[A-Za-z0-9]{6,40}$/).optional(),
  /** Validade do Pix em minutos (5 a 120). */
  pixExpiresMinutes: z.number().int().min(5).max(120).optional(),
});
export type MenuStoreSettings = z.infer<typeof MenuStoreSettings>;

export const DEFAULT_MENU_ACCENT = "#8E2F1B";

/** O que o painel envia: a logo e a capa só mudam pelo envio de arquivo, nunca por uma URL no corpo. */
export const UpdateMenuStoreRequest = MenuStoreSettings.omit({ logoUrl: true, coverUrl: true, pixRecipientId: true });
export type UpdateMenuStoreRequest = z.infer<typeof UpdateMenuStoreRequest>;

export const DEFAULT_MENU_STORE: MenuStoreSettings = {
  address: { street: "", number: "", district: "", city: "", state: "", zip: "" },
  pickupEnabled: true,
  prepMinutes: 30,
  delivery: { mode: "BY_DISTRICT", districts: [] },
  minOrderCents: 0,
  deliveryMinMinutes: 40,
  deliveryMaxMinutes: 60,
  paymentMethods: ["cash", "credit", "debit", "pix_on_delivery"],
  scheduling: { enabled: false, minLeadMinutes: 60, slotMinutes: 30 },
};

/**
 * Formas de pagamento na entrega/retirada: o que o cardápio aceita enquanto o Pix online não existe. `pix_on_delivery` é
 * o Pix na maquininha (pago ao entregador ou no balcão); `pix` é o Pix online, que só existe com a Pagar.me (F6).
 */
export const DEFAULT_PAY_ON_DELIVERY_METHODS: MenuStoreSettings["paymentMethods"] = ["cash", "credit", "debit", "pix_on_delivery"];

/**
 * O restaurante tem Pix online configurado? Por enquanto nunca (o provedor é a Pagar.me, tarefa F6, ainda não existe).
 * Ponto de encaixe da F6: devolver `true` quando a loja tiver o recebedor da Pagar.me ativo. Todo o resto (cardápio
 * público, validação do pedido, agente) já passa por `effectivePaymentMethods`, então nada mais muda.
 */
export function pixAvailable(store: MenuStoreSettings): boolean {
  return Boolean(store.pixRecipientId);
}

/** Validade do Pix (padrão 15 min). */
export const pixExpiresMinutesOf = (store: MenuStoreSettings): number => store.pixExpiresMinutes ?? 15;

/**
 * Formas de pagamento que o cliente realmente pode usar: as configuradas, sem o Pix enquanto ele não estiver
 * disponível. Compatibilidade: lojas que guardaram só `["pix"]` (o padrão antigo) ficariam sem forma alguma; nesse
 * caso valem dinheiro, crédito e débito, para o checkout nunca terminar com zero opções.
 */
export function effectivePaymentMethods(store: MenuStoreSettings): MenuStoreSettings["paymentMethods"] {
  const methods = pixAvailable(store) ? store.paymentMethods : store.paymentMethods.filter((method) => method !== "pix");
  return methods.length > 0 ? methods : DEFAULT_PAY_ON_DELIVERY_METHODS;
}

/** A loja do cardápio guardada em `tenant.settings` (sem configuração ou fora do formato: os padrões). */
export function menuStoreOf(settings: unknown): MenuStoreSettings {
  return z.looseObject({ menuStore: MenuStoreSettings.optional() }).safeParse(settings).data?.menuStore ?? DEFAULT_MENU_STORE;
}

// ---------- Agente de pedidos pela IA (Configurações → Pedidos pela IA) ----------

export const MENU_AGENT_RULES_MAX = 1000;
export const MENU_AGENT_NAME_MAX = 30;
export const MENU_AGENT_SUGGESTIONS_MAX = 3;
export const SALES_RULES_MAX = 20;
/** Itens ou complementos que uma regra oferece. */
export const SALES_RULE_OFFERS_MAX = 3;
export const SALES_PITCH_MAX = 120;

/**
 * Regra de venda da IA (E48, Configurações → Pedidos pela IA → Venda pela IA). `ON_ADD`: depois que o cliente põe um
 * item da categoria, a IA oferece os itens (ex.: refri 2L na pizza) ou um grupo de complementos dos itens dessa
 * categoria (ex.: "Transformar em combo", borda). `AT_END`: antes de fechar, se o carrinho não tem item da categoria, a
 * IA oferece os itens escolhidos ou, sem itens, os mais vendidos dela (ex.: bebida, sobremesa). O preço é sempre o do
 * cardápio: o argumento é só o mote da oferta.
 */
export const SalesRule = z
  .object({
    id: z.string().trim().min(1).max(40),
    trigger: z.enum(["ON_ADD", "AT_END"]),
    categoryId: z.uuid(),
    itemIds: z.array(z.uuid()).max(SALES_RULE_OFFERS_MAX).default([]),
    groupIds: z.array(z.uuid()).max(SALES_RULE_OFFERS_MAX).default([]),
    pitch: text(SALES_PITCH_MAX).default(""),
  })
  .refine((rule) => rule.trigger === "ON_ADD" || rule.groupIds.length === 0, { message: "No fim do pedido a regra oferece itens, não complementos.", path: ["groupIds"] })
  .refine((rule) => rule.trigger === "AT_END" || rule.itemIds.length + rule.groupIds.length > 0, {
    message: "Escolha o que a IA oferece ao pedir um item da categoria.",
    path: ["itemIds"],
  });
export type SalesRule = z.infer<typeof SalesRule>;

/**
 * Configurações do agente de pedidos (em `tenant.settings.menuAgent`). Sem nada salvo valem os padrões: ligado e
 * sugerindo complementos. As regras da casa são instruções do restaurante e ficam abaixo das regras de segurança do
 * agente (preço e status nunca mudam por texto).
 */
export const MenuAgentSettings = z.object({
  /** Desligado: o atendente com IA responde como antes, sem montar pedido. */
  enabled: z.boolean().default(true),
  /** Como o agente se apresenta ("Vila"); vazio: sem nome. */
  attendantName: text(MENU_AGENT_NAME_MAX).optional(),
  houseRules: text(MENU_AGENT_RULES_MAX).default(""),
  /** Venda pela IA ligada (as regras e o "Combina com"). */
  suggestAddons: z.boolean().default(true),
  /** Quantas ofertas o agente faz por conversa (0 a 3; 0: não oferece). */
  maxSuggestionsPerConversation: z.number().int().min(0).max(MENU_AGENT_SUGGESTIONS_MAX).default(2),
  salesRules: z
    .array(SalesRule)
    .max(SALES_RULES_MAX)
    .default([])
    .refine((rules) => new Set(rules.map((rule) => rule.id)).size === rules.length, "Cada regra de venda precisa de um id diferente."),
  /** Também oferece o "Combina com" de cada item (depois das regras). */
  usePairings: z.boolean().default(true),
});
export type MenuAgentSettings = z.infer<typeof MenuAgentSettings>;

/** O que o painel envia (um campo ausente volta ao padrão). */
export const UpdateMenuAgentRequest = MenuAgentSettings;
export type UpdateMenuAgentRequest = z.infer<typeof UpdateMenuAgentRequest>;

export const DEFAULT_MENU_AGENT: MenuAgentSettings = MenuAgentSettings.parse({});

/** O agente de pedidos guardado em `tenant.settings` (sem configuração ou fora do formato: os padrões). */
export function menuAgentOf(settings: unknown): MenuAgentSettings {
  return z.looseObject({ menuAgent: MenuAgentSettings.optional() }).safeParse(settings).data?.menuAgent ?? DEFAULT_MENU_AGENT;
}

const BRASILIA_CLOCK = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Sao_Paulo",
  weekday: "short",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});
const WEEKDAYS_EN = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** Dia da semana (0 = domingo) e minutos desde a meia-noite, no horário de Brasília. */
function brasiliaClock(at: Date): { day: number; now: number } {
  const parts = Object.fromEntries(BRASILIA_CLOCK.formatToParts(at).map((part) => [part.type, part.value]));
  return { day: WEEKDAYS_EN.indexOf(parts.weekday ?? ""), now: Number(parts.hour) * 60 + Number(parts.minute) };
}

/** A pausa da loja que vale neste instante, se houver. */
export function activeClosureAt(hours: OpeningHours, at: Date): StoreClosure | null {
  const time = at.getTime();
  return hours.closures?.find((closure) => Date.parse(closure.from) <= time && (!closure.until || time < Date.parse(closure.until))) ?? null;
}

/**
 * O restaurante está fechado neste instante: numa pausa da loja ou, com o horário ligado, fora dele. É a pergunta que
 * as automações fazem (horário desligado = sempre aberto, mas a pausa vale mesmo assim).
 */
export function closedAt(hours: OpeningHours, at: Date): boolean {
  return !!activeClosureAt(hours, at) || (hours.enabled && !isOpenAt(hours, at));
}

/** O restaurante está aberto neste instante (horário de Brasília)? Numa pausa da loja, não. */
export function isOpenAt(hours: OpeningHours, at: Date): boolean {
  if (activeClosureAt(hours, at)) return false;
  const { day, now } = brasiliaClock(at);
  const today = hours.days[day] ?? [];
  const yesterday = hours.days[(day + 6) % 7] ?? [];
  const openToday = today.some((shift) =>
    crossesMidnight(shift) ? now >= minutesOf(shift.open) : now >= minutesOf(shift.open) && now < minutesOf(shift.close),
  );
  // Turno de ontem que passou da meia-noite.
  return openToday || yesterday.some((shift) => crossesMidnight(shift) && now < minutesOf(shift.close));
}

/** Hora em que o turno aberto agora termina ("23:00"), ou null se não há turno aberto neste instante. */
export function closingTimeAt(hours: BusinessHours, at: Date): string | null {
  const { day, now } = brasiliaClock(at);
  const today = (hours.days[day] ?? []).find((shift) =>
    crossesMidnight(shift) ? now >= minutesOf(shift.open) : now >= minutesOf(shift.open) && now < minutesOf(shift.close),
  );
  if (today) return today.close;
  const yesterday = (hours.days[(day + 6) % 7] ?? []).find((shift) => crossesMidnight(shift) && now < minutesOf(shift.close));
  return yesterday?.close ?? null;
}

/** "11:00 às 15:00 e 16:00 às 23:00", ou "fechado". */
export function dayHoursLabel(shifts: BusinessHours["days"][number]): string {
  return shifts.length ? shifts.map((shift) => `${shift.open} às ${shift.close}`).join(" e ") : "fechado";
}

const WEEKDAY_RETURN = ["no domingo", "na segunda-feira", "na terça-feira", "na quarta-feira", "na quinta-feira", "na sexta-feira", "no sábado"];

/**
 * Quando o atendimento volta, para o {retorno} da mensagem de fora do horário: "hoje às 18:00", "amanhã às 11:00",
 * "na segunda-feira às 11:00". Sem nenhum dia aberto, "em breve".
 */
export function reopeningAt(hours: OpeningHours, at: Date): string {
  const next = nextOpeningAt(hours, at);
  if (!next) return "em breve";
  const ahead = Math.round((brasiliaMidnight(next) - brasiliaMidnight(at)) / DAY_MS);
  const { day } = brasiliaClock(next);
  const when = ahead === 0 ? "hoje" : ahead === 1 ? "amanhã" : ahead <= 7 ? WEEKDAY_RETURN[day] : `em ${BRASILIA_DATE.format(next).slice(0, 5)}`;
  return `${when} às ${BRASILIA_TIME.format(next)}`;
}

/** "de 24/12 às 18:00 até 26/12 às 11:00", ou "desde 23/11 às 18:00, sem previsão de volta" (horário de Brasília). */
export function closureLabel(closure: StoreClosure): string {
  const moment = (iso: string) => {
    const at = new Date(iso);
    return `${BRASILIA_DATE.format(at).slice(0, 5)} às ${BRASILIA_TIME.format(at)}`;
  };
  return closure.until ? `de ${moment(closure.from)} até ${moment(closure.until)}` : `desde ${moment(closure.from)}, sem previsão de volta`;
}

const DAY_MS = 24 * 60 * 60_000;
// Brasília não tem horário de verão desde 2019: o fuso é sempre -03:00.
const BRASILIA_OFFSET_MS = -3 * 60 * 60_000;
const BRASILIA_DATE = new Intl.DateTimeFormat("pt-BR", { timeZone: "America/Sao_Paulo", day: "2-digit", month: "2-digit", year: "numeric" });
const BRASILIA_TIME = new Intl.DateTimeFormat("pt-BR", { timeZone: "America/Sao_Paulo", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

/** Meia-noite (em Brasília) do dia deste instante, em ms. */
function brasiliaMidnight(at: Date): number {
  return Math.floor((at.getTime() + BRASILIA_OFFSET_MS) / DAY_MS) * DAY_MS - BRASILIA_OFFSET_MS;
}

/** Próximo começo de turno da semana depois deste instante (sem olhar as pausas). */
function nextShiftStart(hours: BusinessHours, from: Date): Date | null {
  const { day, now } = brasiliaClock(from);
  const midnight = brasiliaMidnight(from);
  for (let ahead = 0; ahead <= 7; ahead++) {
    // Hoje só vale o turno que ainda não começou.
    const shift = (hours.days[(day + ahead) % 7] ?? []).find((item) => ahead > 0 || minutesOf(item.open) > now);
    if (shift) return new Date(midnight + ahead * DAY_MS + minutesOf(shift.open) * 60_000);
  }
  return null;
}

/**
 * Quando o restaurante volta a abrir: o fim da pausa (se o horário da semana estiver aberto nessa hora) ou o turno
 * seguinte, pulando as pausas no caminho (feriado amanhã: volta depois de amanhã). null = sem previsão.
 */
function nextOpeningAt(hours: OpeningHours, at: Date): Date | null {
  let from = at;
  for (let step = 0; step < 10; step++) {
    const closure = activeClosureAt(hours, from);
    if (closure) {
      if (!closure.until) return null;
      from = new Date(closure.until);
      continue;
    }
    if (from !== at && (!hours.enabled || isOpenAt(hours, from))) return from;
    const start = nextShiftStart(hours, from);
    if (!start || !activeClosureAt(hours, start)) return start;
    from = start;
  }
  return null;
}

// ---------- Atendimento com IA (E27) ----------

/**
 * "100% automático", ligado na tela inicial da Inbox: a IA atende tudo e não chama a equipe; quem precisa de um
 * atendente espera até o modo ser desligado (e haver alguém online, com o restaurante aberto).
 */
export function aiFullAutoOf(settings: unknown): boolean {
  return z.looseObject({ aiFullAuto: z.boolean().optional() }).safeParse(settings).data?.aiFullAuto ?? false;
}

export const UpdateAiFullAutoRequest = z.object({ enabled: z.boolean() });
export type UpdateAiFullAutoRequest = z.infer<typeof UpdateAiFullAutoRequest>;

/** Situação do atendimento com IA de um restaurante (com o módulo), na tela inicial da Inbox. */
export type AiAttendanceDto = {
  tenantId: string;
  tenantName: string;
  fullAuto: boolean;
  /** Fora do horário de funcionamento. */
  closed: boolean;
  /** Alguém da equipe com o Dish Desk aberto. */
  agentsOnline: boolean;
  /** Conversas em que o cliente espera um atendente. */
  waiting: number;
};

// ---------- Usuários do restaurante (E15) ----------

/** Pessoa da equipe na aba Usuários (inclui as desativadas). */
export type TeamMemberDto = {
  userId: string;
  name: string;
  email: string;
  role: "ADMIN" | "AGENT";
  isActive: boolean;
  /** Já tinha conta no Dish Desk: o acesso só vale depois que a pessoa abrir o link do convite no e-mail. */
  invitePending: boolean;
  /** O próprio usuário: não altera o próprio acesso (outro administrador altera). */
  isYou: boolean;
};

export const CreateMemberRequest = z.object({
  name: z.string().trim().min(1, "Informe o nome.").max(80, "Use até 80 caracteres."),
  email: z.email({ error: "Informe um e-mail válido." }).transform((email) => email.toLowerCase()),
  /** Sem senha, a pessoa recebe um convite por e-mail para criar a dela. */
  password: z.string().min(8, "Use pelo menos 8 caracteres.").max(128, "Use até 128 caracteres.").optional(),
  role: z.enum(["ADMIN", "AGENT"]),
});
export type CreateMemberRequest = z.infer<typeof CreateMemberRequest>;

export const UpdateMemberRequest = z
  .object({ role: z.enum(["ADMIN", "AGENT"]).optional(), isActive: z.boolean().optional() })
  .refine((body) => body.role !== undefined || body.isActive !== undefined, "Nada para alterar.");
export type UpdateMemberRequest = z.infer<typeof UpdateMemberRequest>;
