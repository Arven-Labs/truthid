import { useState } from "react";
import { ManageDevices } from "./ManageDevices";

// A rotação devida mora no estado de `ManageDevices` (P160.11): o aviso de
// documento manda a pessoa à aba Vault, então com rotação pendente a aba de
// aparelhos fica montada, escondida, em vez de perder o aviso.
export function DevicesTab({ active }: { active: boolean }) {
  const [rotationPending, setRotationPending] = useState(false);
  if (!active && (!rotationPending || !active)) return null;
  return (
    <div hidden={!active}>
      <ManageDevices onRotationPendingChange={setRotationPending} />
    </div>
  );
}
