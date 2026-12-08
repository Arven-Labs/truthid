import { useTranslation } from "react-i18next";
import type { VaultHistoryStatus } from "../utils/vaultHistoryBudget";

// P92: o aviso não some sozinho (o histórico só cresce); o texto diz isso e
// que a saída, um contrato novo, ainda não existe.
export function VaultHistoryNotice({
  status,
  remaining,
}: {
  status: VaultHistoryStatus;
  remaining: number;
}) {
  const { t } = useTranslation();
  if (status === "ok") return null;
  if (status === "full") {
    return (
      <div className="card" role="alert" style={{ borderColor: "var(--danger, #c0392b)", marginBottom: "1rem" }}>
        {t("vaultManagement.historyNotice.full")}
      </div>
    );
  }
  return (
    <div className="card" role="status" style={{ marginBottom: "1rem" }}>
      {t("vaultManagement.historyNotice.warn", { remaining })}
    </div>
  );
}
