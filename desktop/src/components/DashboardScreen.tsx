import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useIdentity } from "../contexts/IdentityContext";
import { SmartAccountDashboard } from "./SmartAccountDashboard";
import { ArweaveDashboard } from "./ArweaveDashboard";
import { SecretStorageWarning } from "./SecretStorageWarning";
import { SetupChecklist } from "./SetupChecklist";

type DashboardView = "eth" | "arweave";

/** Container da aba "Dashboard" (P67) — toggle entre a visão ETH (smart
 * account, inalterada) e a visão Arweave (wallet de storage, nova). */
export function DashboardScreen({ refreshToken }: { refreshToken?: number }) {
  const { t } = useTranslation();
  const { username } = useIdentity();
  const [view, setView] = useState<DashboardView>("eth");

  return (
    <div>
      <h2>@{username}</h2>
      <SecretStorageWarning />
      {/* key={view}: o toggle remonta o card, e gerar a carteira Arweave (que
          vive na visão Arweave) é refletido ao voltar. `refreshToken` vem do
          App (Configurações fechadas) e faz o card reler sem remontar.
          Limitação conhecida: remontar zera as leituras (o card some e
          reaparece quando elas terminam) e o intervalo do foco; custo de 3
          `invoke` por toggle, aceito por ser ação explícita. */}
      <SetupChecklist key={view} refreshToken={refreshToken} />
      <nav className="segmented" style={{ marginBottom: "1.25rem" }}>
        <button onClick={() => setView("eth")} disabled={view === "eth"}>
          {t("dashboardScreen.toggle.eth")}
        </button>
        <button onClick={() => setView("arweave")} disabled={view === "arweave"}>
          {t("dashboardScreen.toggle.arweave")}
        </button>
      </nav>
      {view === "eth" ? <SmartAccountDashboard /> : <ArweaveDashboard />}
    </div>
  );
}
