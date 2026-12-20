import { matchesOrigin } from '../session/entryMatching';
import type { VaultEntry } from '../session/sessionState';

/** Entrada como o content script a recebe: sem `passkey` (P130). */
export type AutofillEntry = Omit<VaultEntry, 'passkey'>;

// P130 (Sessão 301): o handler de GET_MATCHING_ENTRIES responde ao content script
// da página. Hoje só o esqueleto: devolve a entrada inteira.
export function entriesForAutofill(entries: VaultEntry[], hostname: string): AutofillEntry[] {
  return entries.filter((entry) => matchesOrigin(entry, hostname));
}
