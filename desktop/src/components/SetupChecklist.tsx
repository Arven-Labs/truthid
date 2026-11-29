import { useEffect } from "react";
import { invoke } from "@tauri-apps/api/core";

// Esqueleto (commit só-de-teste): faz as leituras mas nunca renderiza o card,
// para os testes falharem por asserção (não por import ou chave faltando).
export function SetupChecklist() {
  useEffect(() => {
    void Promise.allSettled([
      invoke("secret_storage_fallback_active"),
      invoke("get_bundler_config"),
      invoke("get_or_create_device_key"),
      invoke("arweave_wallet_exists"),
    ]);
  }, []);
  return null;
}
