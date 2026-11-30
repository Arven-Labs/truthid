import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { invoke } from "@tauri-apps/api/core";

// O que o backend encontrou em ~/.truthid (`PlaintextSecrets`, config.rs):
// "files" = um segredo caiu no fallback em arquivo de texto plano porque o
// keyring do SO falhou; "orphan_tmp_only" = só sobrou o temporário de uma
// gravação interrompida (P115.1), que consertar o keyring não apaga.
type SecretStorageStatus = "none" | "files" | "orphan_tmp_only";

// Aviso quando o keyring do SO falhou e algum segredo (chave do device, do
// vault, wallet) caiu no fallback em arquivo de texto plano em ~/.truthid —
// antes o fallback era silencioso (P95, revisão de segurança do winget-pkgs).
export function SecretStorageWarning() {
  const { t } = useTranslation();
  const [status, setStatus] = useState<SecretStorageStatus>("none");

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const found = await invoke<SecretStorageStatus>("secret_storage_fallback_active");
        // Só os dois valores conhecidos mostram aviso; qualquer outra coisa não.
        if (!cancelled && (found === "files" || found === "orphan_tmp_only")) setStatus(found);
      } catch {
        // Sem resposta do backend, não mostra aviso (não bloqueia a tela).
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  if (status === "none") return null;

  const orphanOnly = status === "orphan_tmp_only";
  return (
    <div className="card" role="alert" style={{ borderColor: "var(--danger, #c0392b)" }}>
      <strong>
        {orphanOnly ? t("secretStorageWarning.orphanTitle") : t("secretStorageWarning.title")}
      </strong>
      <p style={{ lineHeight: "1.5", marginBottom: 0 }}>
        {orphanOnly ? t("secretStorageWarning.orphanBody") : t("secretStorageWarning.body")}
      </p>
    </div>
  );
}
