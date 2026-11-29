/**
 * Endereço do cliente em coordenadas, para a entrega por distância ou por área (a IA do cardápio, quando o cliente
 * manda o CEP ou a rua em vez da localização do WhatsApp). Mesma receita da tela de Áreas com a loja: o CEP (BrasilAPI)
 * diz a rua, o bairro e a cidade; o Nominatim (OpenStreetMap) dá a coordenada da casa ou da rua. Bairro ou cidade
 * sozinhos ficam de fora: longe demais do endereço para cobrar a taxa.
 */

/** `storeCity`/`storeState`: a cidade da loja, para quando nem o cliente nem o CEP dizem a cidade. */
export type AddressQuery = { cep?: string; street?: string; number?: string; city?: string; storeCity?: string; storeState?: string };

export type GeocodeResult = {
  /** null: o CEP achou rua e bairro, mas o mapa não achou o ponto. */
  at: { lat: number; lng: number } | null;
  /** O que o CEP trouxe (completa o endereço do pedido). */
  street?: string;
  district?: string;
  city?: string;
};

/** `coords: false` só consulta o CEP (entrega por bairro). null: nada achado. */
export type Geocoder = (query: AddressQuery, opts?: { coords?: boolean }) => Promise<GeocodeResult | null>;

const TIMEOUT_MS = 4000;
/** O Nominatim exige um User-Agent que identifique o app. */
const HEADERS = { Accept: "application/json", "User-Agent": "DishDesk/1.0 (cardapio)" };

async function getJson<T>(url: string): Promise<T | null> {
  try {
    const res = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(TIMEOUT_MS) });
    return res.ok ? ((await res.json()) as T) : null;
  } catch {
    return null;
  }
}

/** Primeiro resultado e o place_rank (30 = casa, 26 = rua). */
async function nominatim(params: Record<string, string>): Promise<{ at: { lat: number; lng: number }; rank: number } | null> {
  const query = new URLSearchParams({ ...params, format: "jsonv2", limit: "1", countrycodes: "br" });
  const hits = await getJson<{ lat: string; lon: string; place_rank: number }[]>(`https://nominatim.openstreetmap.org/search?${query.toString()}`);
  const hit = hits?.[0];
  return hit ? { at: { lat: Number(hit.lat), lng: Number(hit.lon) }, rank: hit.place_rank } : null;
}

export const geocodeAddress: Geocoder = async (query, { coords = true } = {}) => {
  const zip = (query.cep ?? "").replace(/\D/g, "");
  const fromCep: Omit<GeocodeResult, "at"> = {};
  let state = query.storeState?.trim() ?? "";
  if (zip.length === 8) {
    const cep = await getJson<{ street?: string; neighborhood?: string; city?: string; state?: string }>(`https://brasilapi.com.br/api/cep/v2/${zip}`);
    if (cep) {
      if (cep.street) fromCep.street = cep.street;
      if (cep.neighborhood) fromCep.district = cep.neighborhood;
      if (cep.city) fromCep.city = cep.city;
      // O estado do CEP vale mais que o da loja (o cliente pode estar na cidade vizinha, em outro estado).
      if (cep.state) state = cep.state;
    }
  }
  const found = Object.keys(fromCep).length > 0;
  if (!coords) return found ? { at: null, ...fromCep } : null;

  // A cidade digitada pelo cliente vale mais que a do CEP, e a do CEP mais que a da loja.
  const city = query.city?.trim() || fromCep.city || query.storeCity?.trim() || "";
  const street = query.street?.trim() || fromCep.street || "";
  const number = query.number?.trim() ?? "";
  if (city && street) {
    const place = { city, ...(state ? { state } : {}), country: "Brasil" };
    if (number) {
      const exact = await nominatim({ ...place, street: `${number} ${street}` });
      if (exact && exact.rank >= 26) return { at: exact.at, ...fromCep };
    }
    const road = await nominatim({ ...place, street });
    if (road && road.rank >= 26) return { at: road.at, ...fromCep };
  }
  if (zip.length === 8) {
    const byZip = await nominatim({ postalcode: `${zip.slice(0, 5)}-${zip.slice(5)}`, country: "Brasil" });
    if (byZip && byZip.rank >= 21) return { at: byZip.at, ...fromCep };
  }
  return found ? { at: null, ...fromCep } : null;
};
