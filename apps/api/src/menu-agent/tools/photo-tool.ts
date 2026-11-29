import { z } from "zod";
import { effectivePrice } from "../../menu/menu-catalog.js";
import { formatCents } from "../../menu/pricing.js";
import { availableNow, defineTool, Id, loadCatalog, type MenuAgentDeps, money, refuse, withMenu } from "./context.js";

/** Foto de um item para o cliente confirmar: sai antes da resposta do agente, com a legenda montada pelo sistema. */
export type ItemPhoto = { itemId: string; url: string; caption: string };

/**
 * `mostrar_item`: o cliente pediu de um jeito aproximado ("pizza de frango") e o agente achou o item. A foto vai com o
 * nome e o preço de cada tamanho escritos pelo sistema (nunca pelo modelo), para o cliente confirmar antes de entrar no
 * carrinho. Uma foto por item no turno.
 */
export function photoTool(deps: MenuAgentDeps, onPhoto: (photo: ItemPhoto) => void) {
  const shown = new Set<string>();
  return defineTool({
    name: "mostrar_item",
    description:
      "Manda ao cliente a foto do item com o nome e o preço de cada tamanho, para ele confirmar se é esse. Use quando o cliente pedir um item por descrição ou nome aproximado (ex.: \"pizza de frango\") e você achar o item com buscar_cardapio, antes de adicionar.",
    inputSchema: z.object({ itemId: Id }),
    handler: (input, ctx) =>
      withMenu(deps, ctx, async (loaded) => {
        const { items, catalog } = await loadCatalog(loaded);
        const item = items.find((i) => i.id === input.itemId);
        if (!item) return refuse("ITEM_NOT_FOUND", "Item não encontrado: use buscar_cardapio para achar o id.");
        if (!availableNow(catalog, item.id)) return refuse("INDISPONIVEL", "O item não está disponível agora: ofereça outro.");
        const sizes = item.sizes.map((s) => ({ tamanhoId: s.id, nome: s.name, preco: money(s.priceCents) }));
        const single = sizes.length ? null : effectivePrice(item);
        const prices = sizes.length
          ? sizes.map((s) => `${s.nome}: ${s.preco.texto}`).join("\n")
          : single != null
            ? formatCents(single)
            : "";
        const base = { itemId: item.id, nome: item.name, ...(sizes.length ? { tamanhos: sizes } : single != null ? { preco: money(single) } : {}) };
        if (!item.photoUrl) {
          return refuse("SEM_FOTO", "O item não tem foto: escreva o nome e o preço (de cada tamanho) e pergunte se é esse.", base);
        }
        if (!shown.has(item.id)) {
          shown.add(item.id);
          onPhoto({ itemId: item.id, url: item.photoUrl, caption: [`*${item.name}*`, prices].filter(Boolean).join("\n") });
        }
        return {
          ok: true as const,
          ...base,
          proximoPasso: sizes.length
            ? "A foto sai antes da sua resposta, com o nome e os preços. Pergunte se é esse item e qual tamanho, com oferecer_opcoes (um tamanho por opção). Não repita a lista de preços."
            : "A foto sai antes da sua resposta, com o nome e o preço. Pergunte se é esse item (sim ou não, com oferecer_opcoes). Não repita o preço.",
        };
      }),
  });
}
