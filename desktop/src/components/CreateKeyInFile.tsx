import { useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { describeSystemError } from "../utils/systemErrors";

// Confirmação para criar uma chave de wallet em arquivo, para quem não tem
// keyring (P117, item 7). O backend (`command`, Rust) só age se o keyring não
// respondeu e NÃO existe nenhum arquivo; aqui só se pede a confirmação, porque
// a chave vai para um arquivo em texto plano. O texto vem de quem usa o
// componente (`texts`): a wallet local e a Arweave têm riscos diferentes.
export type CreateKeyInFileTexts = {
  button: string;
  title: string;
  body: string;
  ack: string;
  cancel: string;
  confirm: string;
  creating: string;
  error: (error: string) => string;
};

export function CreateKeyInFile({
  command,
  onCreated,
  texts,
}: {
  command: string;
  onCreated: (address: string) => void;
  texts: CreateKeyInFileTexts;
}) {
  const [confirming, setConfirming] = useState(false);
  const [acknowledged, setAcknowledged] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleConfirm() {
    if (busy || !acknowledged) return;
    setBusy(true);
    setError(null);
    try {
      const address = await invoke<string>(command);
      onCreated(address);
    } catch (e) {
      // Texto cru do backend: traduzir qualquer recusa que cite "keyring" como
      // "o keyring não está disponível" diria o contrário da recusa "o keyring
      // respondeu".
      setError(describeSystemError(String(e)));
      setBusy(false);
    }
  }

  // A confirmação não sobrevive ao cancelar: reabrir exige marcar de novo.
  function handleCancel() {
    setConfirming(false);
    setAcknowledged(false);
    setError(null);
  }

  if (!confirming) {
    return (
      <div className="actions-row">
        <button onClick={() => setConfirming(true)}>{texts.button}</button>
      </div>
    );
  }

  return (
    <div className="card" role="group" aria-label={texts.title}>
      <h4 style={{ marginTop: 0 }}>{texts.title}</h4>
      <p>{texts.body}</p>
      <label style={{ display: "block", margin: "0.75rem 0" }}>
        <input
          type="checkbox"
          checked={acknowledged}
          onChange={(e) => setAcknowledged(e.target.checked)}
          disabled={busy}
        />{" "}
        {texts.ack}
      </label>
      {error && <p className="error-text">{texts.error(error)}</p>}
      <div className="actions-row">
        <button onClick={handleCancel} disabled={busy}>
          {texts.cancel}
        </button>
        <button onClick={handleConfirm} disabled={busy || !acknowledged}>
          {busy ? texts.creating : texts.confirm}
        </button>
      </div>
    </div>
  );
}
