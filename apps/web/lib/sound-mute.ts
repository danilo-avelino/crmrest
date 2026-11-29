"use client";

import { useSyncExternalStore } from "react";
import { useAuth } from "@/components/auth/auth-provider";

/**
 * Som do painel silenciado (bipes, contagem falada e som da notificação). Só administrador pode silenciar, e vale só
 * para ele: a escolha fica neste navegador, guardada pelo id do usuário, então outro login no mesmo computador
 * (um atendente, por exemplo) continua ouvindo os avisos.
 */
const key = (userId: string) => `dd-mute:${userId}`;

const listeners = new Set<() => void>();

function readMuted(userId: string): boolean {
  try {
    return localStorage.getItem(key(userId)) === "1";
  } catch {
    return false;
  }
}

export function saveMuted(userId: string, muted: boolean) {
  try {
    if (muted) localStorage.setItem(key(userId), "1");
    else localStorage.removeItem(key(userId));
  } catch {
    // Sem armazenamento (aba anônima bloqueada): o som continua ligado.
  }
  for (const listener of listeners) listener();
}

/** O som está silenciado para quem está logado? Atendente nunca fica silenciado, mesmo com a chave salva. */
export function useSoundMuted(): boolean {
  const { session } = useAuth();
  const userId = session?.user.id ?? null;
  const admin = Boolean(session?.context?.tenants.some((tenant) => tenant.role === "ADMIN"));
  const stored = useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => (userId ? readMuted(userId) : false),
    () => false,
  );
  return admin && stored;
}
