import type { VaultHistoryStatus } from "../utils/vaultHistoryBudget";

export function VaultHistoryNotice({
  status,
  remaining,
}: {
  status: VaultHistoryStatus;
  remaining: number;
}) {
  void status;
  void remaining;
  return null;
}
