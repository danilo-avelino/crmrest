"use client";

import {
  type AiAttendanceDto,
  CHANNEL_LABEL,
  type ChannelHealthDto,
  type ConversationDayStats,
  INTEGRATION_TYPES,
  type IntegrationType,
  type OrderListItem,
  type OrderPage,
  type OrderStageCounts,
  ORDER_ORIGIN_LABEL,
} from "@dishdesk/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangleIcon,
  BotIcon,
  ClockIcon,
  LoaderCircleIcon,
  MessageCircleIcon,
  PlusIcon,
  SearchIcon,
  XIcon,
} from "lucide-react";
import Link from "next/link";
import { type ReactNode, useState } from "react";
import { useAuth } from "@/components/auth/auth-provider";
import { useIfoodWidget, useIfoodWidgetDevices } from "@/components/ifood-widget";
import { ChannelDot, StatusBadge } from "@/components/common/bits";
import { useDebounced } from "@/components/inbox/conversation-list";
import { type DayRange, DayRangePicker } from "@/components/inbox/day-range-picker";
import { ORDER_STATUS, OrderStatusBadge, OrderTrack, orderStep } from "@/components/orders/order-status";
import { SetupReminder } from "@/components/onboarding/setup-reminder";
import { OrderDetails } from "@/components/orders/order-list";
import {
  type Badge,
  CloseButton,
  STATUS,
  StatusBadge as IntegrationBadge,
  SystemIcon,
} from "@/components/settings/integration-systems";
import { Button, buttonVariants } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { useChannels } from "@/hooks/use-channels";
import { useConversationCounts } from "@/hooks/use-conversation-counts";
import { type IfoodChatStatus, reconnectIfoodChat, useIfoodChatState } from "@/hooks/use-ifood-chat";
import { useNow } from "@/hooks/use-now";
import { useOpenOrderChat, useOrderCustomerChat } from "@/hooks/use-order-customer-chat";
import { ago, clock, count, currency, remaining, responseTime } from "@/lib/format";
import { setIfoodWidgetChoice, useIfoodWidgetChoice } from "@/lib/ifood-widget-choice";
import { cn } from "@/lib/utils";

/** Sempre na lista, conectados ou não; os demais sistemas só aparecem depois de conectados. */
const ALWAYS: IntegrationType[] = ["WHATSAPP", "INSTAGRAM", "IFOOD"];

const ARRIVES: Record<IntegrationType, string> = {
  WHATSAPP: "Conversas do WhatsApp do restaurante",
  INSTAGRAM: "Mensagens diretas da conta profissional",
  IFOOD: "Pedidos das lojas do iFood",
  CARDAPIO_WEB: "Pedidos das lojas do Cardápio Web",
  NEEMO: "Pedidos das lojas da Neemo",
};

/**
 * Inbox sem conversa aberta: os números do dia e a situação de cada integração (com o atalho para conectar). A barra
 * lateral com os pedidos de hoje (TodayOrders) fica na InboxView. O design ainda não tem este estado; segue o cartão de
 * Integrações e o painel do cliente. Desktop no MVP.
 */
export function InboxHome({ onOpenCalling }: { onOpenCalling: () => void }) {
  return (
    <div className="@container flex min-w-0 flex-1 overflow-y-auto border-r border-rule bg-paper">
      <div className="mx-auto w-full max-w-[720px] px-4 pt-7 pb-10 @lg:px-6">
        <SetupReminder />
        <Today onOpenCalling={onOpenCalling} />
        {/* As integrações vêm antes da IA: a equipe vê logo se alguma está falhando. */}
        <Integrations />
        <AiAttendance />
      </div>
    </div>
  );
}

/** O dia de Brasília (sem horário de verão desde 2019) como AAAA-MM-DD. */
const brasiliaDate = (at: number) => new Date(at - 3 * 3_600_000).toISOString().slice(0, 10);

const TILE = "rounded-2xl border border-rule-soft bg-surface px-4 py-3.5 text-left";

function Tile({ label, value, suffix, tone, children }: { label: string; value: string | undefined; suffix?: string; tone?: string; children: ReactNode }) {
  return (
    <>
      <span className="block text-[12px] font-medium text-ink-2">{label}</span>
      <b className={cn("my-1.5 block font-heading text-[28px] leading-none font-bold tabular-nums", tone)}>
        {value ?? "–"}
        {suffix && <small className="ml-1 font-sans text-[13px] font-medium text-ink-3">{suffix}</small>}
      </b>
      <small className="text-[11.5px] text-ink-3 tabular-nums">{children}</small>
    </>
  );
}

/**
 * Conversas do dia até agora: abertas (o cliente escreveu hoje), resolvidas, sem a equipe e com a equipe (as duas somam as
 * abertas; com quem espera agora: o clique abre quem espera há mais tempo), o tempo de resposta da equipe e a nota que a
 * IA deu aos atendimentos. As chaves em "counts" fazem o realtime atualizar os números.
 */
function Today({ onOpenCalling }: { onOpenCalling: () => void }) {
  const { request } = useAuth();
  const now = useNow(60_000);
  // Dia de hoje em Brasília; o cartão mostra hoje até escolherem outro dia ou período no calendário.
  const todayDate = brasiliaDate(now);
  const [range, setRange] = useState<DayRange | null>(null);
  const shown = range ?? { from: todayDate, to: todayDate };
  const isToday = shown.from === todayDate && shown.to === todayDate;
  const today = useQuery({
    queryKey: ["counts", "today", shown.from, shown.to],
    queryFn: () => request<ConversationDayStats>(`/conversations/today?from=${shown.from}&to=${shown.to}`),
  });
  const counts = useConversationCounts();
  const data = today.data;
  const waiting = counts.data ? counts.data.awaitingAgent - counts.data.awaitingQuiet : 0;
  const whole = (amount: number | undefined) => (amount === undefined ? undefined : count(amount));
  const share = data && data.opened > 0 ? Math.round((data.withoutTeam / data.opened) * 100) : null;

  return (
    <section aria-labelledby="inbox-hoje" className="mb-[30px]">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 id="inbox-hoje" className="font-heading text-[16px] font-bold tracking-[-0.3px]">
            {isToday ? "Hoje até agora" : "Conversas no período"}
          </h2>
          <p className="mt-0.5 mb-4 text-ink-3">{isToday ? "Conversas desde a meia-noite." : "Conversas dos dias escolhidos no calendário."}</p>
        </div>
        <DayRangePicker value={shown} today={todayDate} onChange={(next) => setRange(next.from === todayDate && next.to === todayDate ? null : next)} />
      </div>
      {waiting > 0 && (
        <div className="mb-2.5 flex flex-wrap items-center justify-between gap-x-6 gap-y-3 rounded-2xl border border-tomate-line bg-tomate-lt px-5 py-4">
          <div className="flex items-center gap-4">
            <b className="font-heading text-[44px] leading-none font-bold text-tomate tabular-nums">{count(waiting)}</b>
            <div>
              <div className="text-[13px] font-medium">{waiting === 1 ? "Cliente esperando atendente agora" : "Clientes esperando atendente agora"}</div>
              {counts.data?.urgentSince && <div className="text-[12px] text-ink-2 tabular-nums">O mais antigo espera há {ago(counts.data.urgentSince, now)}</div>}
            </div>
          </div>
          <Button variant="accent" onClick={onOpenCalling}>
            Abrir quem espera há mais tempo
          </Button>
        </div>
      )}
      <div className="grid grid-cols-1 gap-2.5 @xl:grid-cols-3">
        <div className={TILE}>
          <Tile label="Conversas abertas" value={whole(data?.opened)}>
            {isToday ? "clientes que escreveram hoje" : "clientes que escreveram no período"}
          </Tile>
        </div>
        <div className={TILE}>
          <Tile label="Resolvidas" value={whole(data?.resolved)}>
            {data ? `${count(data.opened - data.resolved)} ainda em aberto` : " "}
          </Tile>
        </div>
        <div className={TILE}>
          <Tile label="Sem a equipe" value={whole(data?.withoutTeam)} tone="text-success">
            {share === null ? "só com a IA e as automações" : `${share}% das conversas, só com a IA e as automações`}
          </Tile>
        </div>
        <button
          type="button"
          onClick={onOpenCalling}
          disabled={waiting === 0}
          className={cn(TILE, "disabled:cursor-default", waiting > 0 && "hover:border-tomate")}
        >
          <Tile label="Com a equipe" value={whole(data?.withTeam)}>
            {waiting > 0 ? (
              <span className="font-medium text-tomate">
                {waiting === 1 ? "1 esperando agora" : `${count(waiting)} esperando agora`}
                {counts.data?.urgentSince && `, há ${ago(counts.data.urgentSince, now)}`}
              </span>
            ) : (
              "ninguém esperando agora"
            )}
          </Tile>
        </button>
        <div className={TILE}>
          <Tile label="Tempo de resposta" value={data?.averageResponseSeconds == null ? undefined : responseTime(data.averageResponseSeconds)}>
            média até a primeira resposta da equipe
          </Tile>
        </div>
        <div className={TILE}>
          <Tile label="Nota do atendimento" value={data?.aiScore == null ? undefined : `${Math.round(data.aiScore)}%`}>
            {data
              ? data.evaluations === 0
                ? `nenhum atendimento avaliado pela IA ${isToday ? "hoje" : "no período"}`
                : `avaliada pela IA em ${count(data.evaluations)} ${data.evaluations === 1 ? "atendimento" : "atendimentos"}`
              : " "}
          </Tile>
        </div>
      </div>
    </section>
  );
}

function Integrations() {
  const { session } = useAuth();
  const channels = useChannels();
  const admin = (session?.context?.tenants ?? []).some((tenant) => tenant.role === "ADMIN");
  const widget = useIfoodWidget();
  const widgetChoice = useIfoodWidgetChoice();
  const widgetOff = (widget.data?.merchantIds.length ?? 0) > 0 && (widgetChoice === "off" || widgetChoice === "later");

  if (!channels.data) {
    return (
      <div className="flex justify-center py-6 text-ink-3">
        {channels.isError ? "Não foi possível carregar as integrações." : <LoaderCircleIcon className="size-4 animate-spin" aria-label="Carregando…" />}
      </div>
    );
  }
  const list = channels.data;
  const types = INTEGRATION_TYPES.filter((type) => ALWAYS.includes(type) || list.some((channel) => channel.type === type));

  return (
    <section aria-labelledby="inbox-integracoes" className="mb-[30px]">
      <h2 id="inbox-integracoes" className="font-heading text-[16px] font-bold tracking-[-0.3px]">
        Integrações
      </h2>
      <p className="mt-0.5 mb-4 text-ink-3">Por onde chegam as conversas e os pedidos.</p>
      <ul className="grid grid-cols-1 gap-2.5 @2xl:grid-cols-2">
        {types.map((type) => (
          <IntegrationRow key={type} type={type} channels={list.filter((channel) => channel.type === type)} admin={admin} />
        ))}
        {widgetOff ? (
          <IfoodWidgetOffRow />
        ) : (
          widget.data?.chat && widget.data.merchantIds.length > 0 && <IfoodChatRow storeUrl={widget.data.extensionUrl} />
        )}
      </ul>
      {admin ? (
        <Link
          href="/configuracoes/integracoes?conectar=nova"
          className={cn(buttonVariants({ variant: "ghost" }), "mt-2 -ml-2 px-2 text-tomate hover:bg-tomate-lt hover:text-tomate")}
        >
          <PlusIcon aria-hidden />
          Conectar nova integração
        </Link>
      ) : (
        <p className="mt-3 text-[12px] text-ink-3">Só o administrador do restaurante conecta integrações.</p>
      )}
    </section>
  );
}

/**
 * Atendimento com IA (restaurantes com o módulo): quem responde os clientes agora. No "100% automático", fechado ou sem
 * ninguém online, a IA responde tudo e quem pede um atendente espera; o administrador liga e desliga o 100% automático.
 */
function AiAttendance() {
  const { request, session } = useAuth();
  const queryClient = useQueryClient();
  const attendance = useQuery({
    queryKey: ["ai-attendance"],
    queryFn: () => request<AiAttendanceDto[]>("/ai/attendance"),
    refetchInterval: 30_000,
  });
  if (!attendance.data?.length) return null;
  const admin = (tenantId: string) => (session?.context?.tenants ?? []).some((tenant) => tenant.id === tenantId && tenant.role === "ADMIN");
  const toggle = async (tenantId: string, enabled: boolean) => {
    await request(`/ai/${tenantId}/full-auto`, { method: "PUT", body: { enabled } });
    await queryClient.invalidateQueries({ queryKey: ["ai-attendance"] });
  };

  return (
    <section aria-labelledby="inbox-ia">
      <h2 id="inbox-ia" className="font-heading text-[16px] font-bold tracking-[-0.3px]">
        Atendimento com IA
      </h2>
      <p className="mt-0.5 mb-4 text-ink-3">Quem responde os clientes agora.</p>
      <ul className="overflow-hidden rounded-2xl border border-rule-soft bg-surface">
        {attendance.data.map((tenant) => (
          <AiAttendanceRow
            key={tenant.tenantId}
            tenant={tenant}
            showName={attendance.data.length > 1}
            onToggle={admin(tenant.tenantId) ? () => toggle(tenant.tenantId, !tenant.fullAuto) : undefined}
          />
        ))}
      </ul>
    </section>
  );
}

function AiAttendanceRow({ tenant, showName, onToggle }: { tenant: AiAttendanceDto; showName: boolean; onToggle?: () => Promise<void> }) {
  const badge: Badge = tenant.fullAuto
    ? { label: "100% automático", className: "bg-warning-lt text-warning-ink", dot: "bg-warning" }
    : tenant.closed
      ? { label: "Fechado", className: "bg-surface-2 text-ink-3", dot: "bg-ink-3" }
      : { label: "IA + equipe", className: "bg-success-lt text-success-ink", dot: "bg-success" };
  const text = tenant.fullAuto
    ? "A IA responde tudo e não chama a equipe. Quem pedir um atendente espera até o 100% automático ser desligado."
    : tenant.closed
      ? "Restaurante fechado: a IA responde tudo, e quem pedir um atendente vai para a equipe quando abrir."
      : "A IA responde e passa para a equipe quando o cliente precisa de alguém.";

  return (
    <li className="flex items-center gap-3 border-rule-soft px-4 py-3 [&+&]:border-t">
      <span className="flex size-9 shrink-0 items-center justify-center rounded-[9px] bg-ink text-paper">
        <BotIcon className="size-[18px]" aria-hidden />
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span className="text-[13px] font-semibold">{showName ? tenant.tenantName : "IA"}</span>
          <IntegrationBadge badge={badge} />
        </div>
        <p className="mt-0.5 text-[11px] text-ink-3">
          {text}
          {tenant.waiting > 0 && (
            <span className="font-medium text-warning-ink tabular-nums">
              {" "}
              {tenant.waiting === 1 ? "1 cliente esperando atendente." : `${count(tenant.waiting)} clientes esperando atendente.`}
            </span>
          )}
        </p>
      </div>
      {onToggle && (
        <Button variant="outline" size="sm" className="shrink-0 text-ink-2" onClick={onToggle}>
          {tenant.fullAuto ? "Desligar" : "Ligar 100% automático"}
        </Button>
      )}
    </li>
  );
}

/** Uma linha por sistema, com a mesma regra do cartão de Integrações: erro, conectado ou não conectado. */
function IntegrationRow({ type, channels, admin }: { type: IntegrationType; channels: ChannelHealthDto[]; admin: boolean }) {
  const active = channels.filter((channel) => channel.status !== "DISCONNECTED");
  const broken = active.some((channel) => channel.status === "ERROR") || (channels.length > 0 && active.length === 0);
  const badge: Badge = broken
    ? { ...STATUS.ERROR, label: active.length > 0 ? "Com erro" : "Desconectado" }
    : active.length > 0
      ? STATUS.CONNECTED
      : { ...STATUS.DISCONNECTED, label: "Não conectado" };
  // Sem conta: a nova conexão; com conta parada: o modal das contas, para reconectar.
  const action = channels.length === 0 ? { label: "Conectar", href: `?conectar=${type}` } : broken ? { label: "Reconectar", href: `?gerenciar=${type}` } : null;

  return (
    <li className="flex items-center gap-3 rounded-2xl border border-rule-soft bg-surface px-4 py-3">
      <SystemIcon type={type} className="size-9 rounded-[9px] text-[12px]" />
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span className="text-[13px] font-semibold">{CHANNEL_LABEL[type]}</span>
          <IntegrationBadge badge={badge} />
        </div>
        <p className="mt-0.5 truncate text-[11px] text-ink-3">
          {active.length > 0 ? active.map((channel) => channel.name).join(", ") : ARRIVES[type]}
        </p>
      </div>
      {admin && action && (
        <Link href={`/configuracoes/integracoes${action.href}`} className={cn(buttonVariants({ variant: "outline", size: "sm" }), "text-ink-2")}>
          {action.label}
        </Link>
      )}
    </li>
  );
}

const CHECKING: Badge = { label: "Verificando", className: "bg-surface-2 text-ink-3", dot: "bg-ink-3" };
const CHAT_BADGE: Record<IfoodChatStatus, Badge> = {
  off: CHECKING,
  checking: CHECKING,
  missing: { ...STATUS.ERROR, label: "Desconectado" },
  unauthorized: { ...STATUS.ERROR, label: "Desconectado" },
  authorizing: { label: "Autorizando", className: "bg-warning-lt text-warning-ink", dot: "bg-warning" },
  connected: STATUS.CONNECTED,
};
const CHAT_TEXT: Record<IfoodChatStatus, string> = {
  off: "Procurando o widget do iFood…",
  checking: "Procurando o widget do iFood e a extensão do Chrome…",
  missing: "Falta a extensão do Dish Desk neste Chrome. Depois de instalar, recarregue a página.",
  unauthorized: "A loja ainda não autorizou o widget do iFood neste computador.",
  authorizing: "Termine a autorização no Portal do Parceiro: o chat conecta sozinho.",
  connected: "As conversas do iFood chegam à Inbox por este computador.",
};

/**
 * Widget do iFood recusado neste computador ("Não" na pergunta do Dish Desk): religa por aqui. Mostra também os outros
 * computadores com o widget ligado agora, pelo nome de quem está logado neles (o navegador não lê o nome da máquina).
 */
function IfoodWidgetOffRow() {
  const others = useIfoodWidgetDevices(true).data ?? [];
  const names = [...new Set(others.map((device) => device.userName))];
  const where = names.length === 0 ? null : names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} e ${names.at(-1)}`;
  return (
    <li className="flex items-center gap-3 rounded-2xl border border-rule-soft bg-surface px-4 py-3">
      <SystemIcon type="IFOOD" className="size-9 rounded-[9px] text-[12px]" />
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span className="text-[13px] font-semibold">Widget do iFood</span>
          <IntegrationBadge
            badge={where ? { ...STATUS.CONNECTED, label: "Em outro computador" } : { label: "Desligado", className: "bg-surface-2 text-ink-3", dot: "bg-ink-3" }}
          />
        </div>
        <p className="mt-0.5 text-[11px] text-ink-3">
          {where ? (
            <>
              {others.length === 1 ? "Em uso no computador de" : `Em uso em ${others.length} computadores:`} <span className="font-medium text-ink-2">{where}</span>. Neste está
              desligado: o chat e as notificações do iFood não aparecem aqui.
            </>
          ) : (
            "Desligado neste computador: o chat e as notificações do iFood não aparecem aqui."
          )}
        </p>
      </div>
      <Button variant="outline" size="sm" className="text-ink-2" onClick={() => setIfoodWidgetChoice("on")}>
        Usar aqui
      </Button>
    </li>
  );
}

/**
 * Chat do iFood (trava IFOOD_CHAT_BRIDGE), que depende deste navegador: a extensão do Chrome e a autorização do widget
 * pela loja. "Conectar" abre o Portal do Parceiro pelo convite do widget; "Instalar", a página da extensão.
 */
function IfoodChatRow({ storeUrl }: { storeUrl?: string | null }) {
  const { status, revealed } = useIfoodChatState();
  const action =
    status === "missing" && storeUrl
      ? {
          label: "Instalar",
          run: () => {
            window.open(storeUrl, "_blank", "noopener");
            // Segura o botão por um instante: um duplo clique abriria a loja duas vezes.
            return new Promise((resolve) => setTimeout(resolve, 1_000));
          },
        }
      : status === "unauthorized" && !revealed
        ? { label: "Conectar", run: () => reconnectIfoodChat().catch(() => undefined) }
        : null;

  return (
    <li className="flex items-center gap-3 rounded-2xl border border-rule-soft bg-surface px-4 py-3">
      <SystemIcon type="IFOOD" className="size-9 rounded-[9px] text-[12px]" />
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span className="text-[13px] font-semibold">Chat do iFood</span>
          <IntegrationBadge badge={CHAT_BADGE[status]} />
        </div>
        <p className="mt-0.5 text-[11px] text-ink-3">
          {status === "unauthorized" && revealed ? 'Clique em "Ir para o portal do parceiro", no aviso do iFood.' : CHAT_TEXT[status]}
        </p>
      </div>
      {action && (
        <Button variant="outline" size="sm" className="text-ink-2" onClick={action.run}>
          {action.label}
        </Button>
      )}
    </li>
  );
}

/** Campo da busca de pedido (aba Pedidos da conversa e barra do início): o X e o Esc fecham (null). */
export function OrderSearchField({ value, onChange }: { value: string; onChange: (search: string | null) => void }) {
  return (
    <label className="flex h-8 flex-1 items-center gap-2 rounded-md border border-rule bg-paper px-2.5 focus-within:border-ink">
      <SearchIcon className="size-3.5 shrink-0 text-ink-3" aria-hidden />
      <input
        autoFocus
        value={value}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => event.key === "Escape" && onChange(null)}
        placeholder="Buscar pedido por número ou nome"
        aria-label="Buscar pedido de hoje por número ou nome do cliente"
        className="w-full bg-transparent text-[12px] outline-none placeholder:text-ink-3"
      />
      <button type="button" aria-label="Fechar a busca" onClick={() => onChange(null)} className="shrink-0 text-ink-3 hover:text-ink">
        <XIcon className="size-3.5" aria-hidden />
      </button>
    </label>
  );
}

/**
 * "Abrir conversa" no topo do modal do pedido: a conversa com o cliente pelo WhatsApp, se o cadastro tem telefone, ou
 * pelo chat do iFood do pedido (a mesma regra do botão da aba Pedidos). Sem os dois, o aviso no lugar do botão.
 */
function OrderChatButton({ order, onOpen }: { order: OrderListItem; onOpen: (conversationId: string) => void }) {
  const chat = useOrderCustomerChat(order.id);
  const open = useOpenOrderChat(order.id, onOpen);
  if (!chat.data) return null;
  if (!chat.data.channel) return <span className="text-[11px] text-ink-3">Sem contato pelo Dish Desk</span>;
  return (
    <Button variant="outline" size="sm" onClick={() => open()}>
      <MessageCircleIcon aria-hidden />
      Abrir conversa
    </Button>
  );
}

const PRODUCTION = new URLSearchParams({ period: "today", production: "true", page: "1" }).toString();

/** Pedidos de hoje ainda em produção (a mesma consulta na barra do início e na aba Pedidos da conversa). */
export function useProductionOrders() {
  const { request } = useAuth();
  return useQuery({
    queryKey: ["orders", PRODUCTION],
    queryFn: () => request<OrderPage>(`/orders?${PRODUCTION}`),
    refetchInterval: 30_000, // os pedidos chegam pelo polling das integrações
  });
}

/**
 * Pedidos de hoje ainda em produção, do mais antigo para o mais novo, com o alerta de atraso e o número de cada etapa no
 * topo. O clique abre o pedido num modal com os detalhes, as ações da aba Pedidos e o atalho para a conversa com o
 * cliente. Sem conversa aberta, é a barra da direita do início, com a própria lupa no cabeçalho; com uma conversa, é a
 * aba Pedidos do painel dela (`embedded`), e a busca vem da barra de abas (`search`). Buscando, a lista mostra os pedidos
 * de hoje com o número ou o nome.
 */
export function TodayOrders({
  embedded,
  search = "",
  onOpenConversation,
}: {
  embedded?: boolean;
  search?: string;
  onOpenConversation: (id: string) => void;
}) {
  const { request, session } = useAuth();
  const master = session?.context?.mode === "master";
  const now = useNow(60_000);
  const [selected, setSelected] = useState<OrderListItem | null>(null);
  // Busca da barra do início (null = fechada); na aba da conversa, a busca vem de fora.
  const [ownSearch, setOwnSearch] = useState<string | null>(null);
  const production = useProductionOrders();
  const term = useDebounced((embedded ? search : (ownSearch ?? "")).trim(), 300);
  const found = useQuery({
    queryKey: ["orders", "search", term],
    queryFn: () => request<OrderPage>(`/orders?${new URLSearchParams({ period: "today", q: term, page: "1" })}`),
    enabled: term !== "",
  });
  const orders = term ? found : production;
  const stages = useQuery({
    queryKey: ["orders", "stages"],
    queryFn: () => request<OrderStageCounts>("/orders/stages"),
    refetchInterval: 30_000,
  });
  const data = orders.data;
  // Atrasados em produção e prontos (a lista de produção inclui os prontos que ainda não saíram), mesmo durante a busca.
  const late = production.data?.items.filter((order) => order.late).length ?? 0;
  // O modal acompanha a lista; o pedido que sai da produção (ex.: despachado) continua aberto como estava.
  const open = selected && (data?.items.find((order) => order.id === selected.id) ?? selected);
  // Os atrasados saíram da faixa: viram o aviso logo abaixo dela (design: aviso colado no que ele afeta).
  const strip = [
    { label: "Em produção", value: stages.data?.production },
    { label: "Prontos", value: stages.data?.ready },
    { label: "Em rota", value: stages.data?.dispatched },
    { label: "Entregues", value: stages.data?.delivered },
  ];
  const openOrders = (
    <Link href="/pedidos" className={cn(buttonVariants({ variant: "outline", size: embedded ? "sm" : "xs" }), "text-ink-2")}>
      {data && data.total > data.items.length ? `Ver os ${count(data.total)}` : "Abrir Pedidos"}
    </Link>
  );

  const body = (
    <>
      <div className="flex shrink-0 flex-col gap-2 border-b border-rule px-3.5 py-3">
        <div className="grid grid-cols-4 gap-1" aria-label="Pedidos de hoje por etapa">
          {strip.map((stage) => (
            <div key={stage.label} className="min-w-0 rounded-lg bg-paper px-1 py-[7px] text-center">
              <b className="block font-heading text-[18px] leading-tight font-semibold tabular-nums">
                {stage.value === undefined ? "–" : count(stage.value)}
              </b>
              <span className="block text-[10.5px] leading-tight whitespace-nowrap text-ink-3">{stage.label}</span>
            </div>
          ))}
        </div>
        {/* Sem atrasados, a contagem continua na tela (o "0" da antiga célula "Atrasados"), sem o fundo de alerta. */}
        {late > 0 ? (
          <p role="status" className="flex items-center gap-2 rounded-lg bg-tomate-lt px-2.5 py-2 text-[12.5px] text-tomate-ink">
            <ClockIcon className="size-3.5 shrink-0" aria-hidden />
            <span>
              <strong className="font-semibold tabular-nums">{late === 1 ? "1 atrasado" : `${count(late)} atrasados`}</strong> em produção
            </span>
          </p>
        ) : (
          production.data && (
            <p role="status" className="flex items-center gap-2 px-2.5 text-[12px] text-ink-3">
              <ClockIcon className="size-3.5 shrink-0" aria-hidden />
              <span>
                <span className="tabular-nums">0</span> atrasados em produção
              </span>
            </p>
          )
        )}
      </div>

      {/* pb-20: o widget do iFood fica fixo no canto de baixo e cobriria o último pedido. */}
      <div className="flex-1 overflow-y-auto pb-20">
        {orders.isPending ? (
          <div className="flex justify-center py-8 text-ink-3">
            <LoaderCircleIcon className="size-4 animate-spin" aria-label="Carregando…" />
          </div>
        ) : orders.isError ? (
          <div className="px-4 py-6 text-ink-3">
            <p className="mb-2.5">Não foi possível carregar os pedidos.</p>
            <Button variant="outline" size="sm" onClick={() => orders.refetch()}>
              Tentar novamente
            </Button>
          </div>
        ) : data!.items.length === 0 && term ? (
          <p className="px-4 py-8 text-center leading-normal text-ink-3">Nenhum pedido de hoje com “{term}”.</p>
        ) : data!.items.length === 0 ? (
          <p className="px-4 py-8 text-center leading-normal text-ink-3">
            Nenhum pedido em produção.
            <br />
            Os pedidos do iFood e do Cardápio Web aparecem aqui assim que chegam.
          </p>
        ) : (
          <ul>
            {data!.items.map((order) => (
              <li key={order.id} className="border-b border-rule-soft">
                <button
                  type="button"
                  onClick={() => setSelected(order)}
                  className={cn(
                    "w-full border-l-[3px] px-4 py-2.5 pl-[13px] text-left",
                    order.late ? "border-tomate bg-tomate-lt hover:bg-tomate-lt/70" : "border-transparent hover:bg-paper",
                  )}
                >
                  <div className="flex items-center gap-2">
                    <ChannelDot type={order.channelType} className="size-2" />
                    <span className="font-medium tabular-nums">#{order.displayCode ?? order.id.slice(0, 6)}</span>
                    <span className="min-w-0 flex-1 truncate text-ink-2">{order.contact.name ?? "Cliente sem nome"}</span>
                    <span className={cn("text-[11px] tabular-nums", order.late ? "font-medium text-tomate" : "text-ink-3")}>
                      {clock(order.placedAt)} · {ago(order.placedAt, now)}
                    </span>
                  </div>
                  <OrderTrack status={orderStep(order)} late={order.late} className="mt-1.5 ml-4" />
                  <div className="mt-1 flex items-center justify-between gap-2 pl-4">
                    <span className="truncate text-xs text-ink-3 tabular-nums">
                      <span className={cn("font-medium", order.late ? "text-tomate" : "text-ink-2")}>{ORDER_STATUS[orderStep(order)].label}</span>
                      {` · ${currency(order.total)} · ${order.store}`}
                      {master && ` · ${order.tenant.name}`}
                    </span>
                    {order.late && (
                      <StatusBadge tone="open">
                        <AlertTriangleIcon className="mr-0.5 size-2.5" aria-hidden />
                        Atrasado
                      </StatusBadge>
                    )}
                  </div>
                  {order.dispute && (
                    <p className="mt-0.5 pl-4 text-[11px] text-warning tabular-nums">
                      Cliente pediu cancelamento{order.dispute.expiresAt && ` · ${remaining(order.dispute.expiresAt, now)} para responder`}
                    </p>
                  )}
                </button>
              </li>
            ))}
          </ul>
        )}
        {embedded && <div className="px-4 py-3">{openOrders}</div>}
      </div>

      <Dialog open={open !== null} onOpenChange={(next) => !next && setSelected(null)}>
        <DialogContent className="flex max-h-[calc(100vh-4rem)] w-[680px] flex-col">
          {open && (
            <>
              <div className="shrink-0 border-b border-rule px-6 py-5">
                <div className="mb-1 flex items-center gap-2">
                  <DialogTitle>
                    Pedido {ORDER_ORIGIN_LABEL[open.channelType]} #{open.displayCode ?? open.id.slice(0, 6)}
                  </DialogTitle>
                  {open.late && <StatusBadge tone="open">Atrasado</StatusBadge>}
                  <OrderStatusBadge status={open.status} />
                  <span className="ml-auto flex items-center gap-2">
                    <OrderChatButton
                      order={open}
                      onOpen={(conversationId) => {
                        setSelected(null);
                        onOpenConversation(conversationId);
                      }}
                    />
                    <CloseButton onClick={() => setSelected(null)} />
                  </span>
                </div>
                <DialogDescription className="tabular-nums">
                  <Link href={`/clientes/${open.contact.id}`} className="text-ink-2 hover:text-tomate hover:underline">
                    {open.contact.name ?? "Cliente sem nome"}
                  </Link>
                  {` · ${open.store} · feito às ${clock(open.placedAt)} (${ago(open.placedAt, now)}) · ${currency(open.total)}`}
                  {master && ` · ${open.tenant.name}`}
                </DialogDescription>
              </div>
              <div className="overflow-y-auto bg-paper px-6 py-4">
                <OrderDetails order={open} withChat={false} />
              </div>
            </>
          )}
        </DialogContent>
      </Dialog>
    </>
  );

  if (embedded) return <div className="flex min-h-0 flex-1 flex-col">{body}</div>;  return (
    <aside aria-labelledby="inbox-pedidos-hoje" className="flex w-[clamp(288px,26vw,344px)] shrink-0 flex-col bg-surface">
      {ownSearch !== null ? (
        <div className="flex min-h-[68px] shrink-0 items-center border-b border-rule px-4">
          <h2 id="inbox-pedidos-hoje" className="sr-only">
            Buscar pedido
          </h2>
          <OrderSearchField value={ownSearch} onChange={setOwnSearch} />
        </div>
      ) : (
        <div className="flex min-h-[68px] shrink-0 items-start justify-between gap-3 border-b border-rule px-4 pt-4 pb-3.5">
          <div>
            <h2 id="inbox-pedidos-hoje" className="font-heading text-[16px] font-bold tracking-[-0.3px]">
              Em produção
            </h2>
            <p className="mt-0.5 text-xs text-ink-3 tabular-nums">
              {production.data ? `${count(production.data.total)} ${production.data.total === 1 ? "pedido" : "pedidos"}` : " "}
              {late > 0 && <span className="font-medium text-tomate"> · {late === 1 ? "1 atrasado" : `${count(late)} atrasados`}</span>}
            </p>
          </div>
          <span className="flex items-center gap-1">
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label="Buscar pedido"
              title="Buscar pedido por número ou nome"
              className="text-ink-3"
              onClick={() => setOwnSearch("")}
            >
              <SearchIcon aria-hidden />
            </Button>
            {openOrders}
          </span>
        </div>
      )}
      {body}
    </aside>
  );
}
