import { useState } from "react";
import { useTranslation } from "react-i18next";
import { invoke } from "@tauri-apps/api/core";
import { describeSystemError } from "../utils/systemErrors";

// Saída para uma `device.key` inválida (P112). O backend (`device_key_reset`,
// Rust) só age se NENHUMA chave utilizável existir e guarda o valor descartado
// em `device.key.invalid`; aqui só se pede a confirmação, porque a chave nova
// tem outro endereço e precisa ser registrada de novo.
export function DeviceKeyReset({ onReset }: { onReset: (address: string) => void }) {
  const { t } = useTranslation();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleConfirm() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const address = await invoke<string>("device_key_reset");
      onReset(address);
    } catch (e) {
      describeSystemError(String(e));
      setError(String(e));
      setBusy(false);
    }
  }

  if (!confirming) {
    return (
      <div className="actions-row">
        <button onClick={() => setConfirming(true)}>{t("desktopDevice.resetButton")}</button>
      </div>
    );
  }

  return (
    <div className="card" role="group" aria-label={t("desktopDevice.resetTitle")}>
      <h4 style={{ marginTop: 0 }}>{t("desktopDevice.resetTitle")}</h4>
      <p>{t("desktopDevice.resetBody")}</p>
      {error && <p className="error-text">{t("desktopDevice.resetError", { error })}</p>}
      <div className="actions-row">
        <button onClick={() => setConfirming(false)} disabled={busy}>
          {t("desktopDevice.resetCancel")}
        </button>
        <button onClick={handleConfirm} disabled={busy}>
          {busy ? t("desktopDevice.resetting") : t("desktopDevice.resetConfirm")}
        </button>
      </div>
    </div>
  );
}
