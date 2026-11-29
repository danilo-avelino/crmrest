import { effectivePrice, loadMenuCategories, loadMenuItems } from "../../menu/menu-catalog.js";
import { formatCents } from "../../menu/pricing.js";
import type { TenantDb } from "./context.js";

/** Acima disso o resumo pesa mais do que economiza: o agente busca com buscar_cardapio. */
export const DIGEST_MAX_ITEMS = 60;

/**
 * O cardápio em poucas linhas (categoria, item, tamanhos, preços e ids) para as regras fixas do agente, que ficam no
 * cache: o agente adiciona o item pedido sem buscar antes. Sem disponibilidade nem complementos (mudam ao longo do dia
 * e quebrariam o cache): a ferramenta avisa ao adicionar. null: sem cardápio ativo ou grande demais.
 */
export async function menuDigest(db: TenantDb, tenantId: string): Promise<string | null> {
  return db.withTenants({ tenantIds: [tenantId] }, async (tx) => {
    const menu = await tx.menu.findUnique({ where: { tenantId }, select: { id: true, active: true } });
    if (!menu?.active) return null;
    const [categories, items] = await Promise.all([loadMenuCategories(tx, tenantId, menu.id), loadMenuItems(tx, tenantId, menu.id)]);
    if (!items.length || items.length > DIGEST_MAX_ITEMS) return null;
    const lines: string[] = [];
    for (const category of categories) {
      const own = items.filter((item) => item.categoryId === category.id);
      if (!own.length) continue;
      lines.push(`${category.name}:`);
      for (const item of own) {
        const price = item.sizes.length
          ? item.sizes.map((size) => `${size.name} ${formatCents(size.priceCents)} [tamanhoId ${size.id}]`).join("; ")
          : effectivePrice(item) != null
            ? formatCents(effectivePrice(item)!)
            : "sem preço";
        const flags = [item.optionGroups.some(({ group }) => group.minSelect > 0) && "complemento obrigatório", category.allowsHalf && item.allowsHalf && "meio a meio"]
          .filter(Boolean)
          .join(", ");
        lines.push(`- ${item.name} [itemId ${item.id}]: ${price}${flags ? ` (${flags})` : ""}`);
      }
    }
    return lines.join("\n");
  });
}
