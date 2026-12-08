// Carrega `src/config/contracts.ts` (ABIs e endereços) no Node pelo Vite (`ssrLoadModule`), que resolve os imports sem extensão do
// projeto (`./truthidAccount`) e não precisa de dependência nova: o `vite` já é devDependency. Um import direto do `.ts` pelo Node
// falhou no CI com `ERR_MODULE_NOT_FOUND` por esse mesmo motivo.

import path from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const raiz = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export async function carregarContratos() {
  const vite = await createServer({
    root: raiz,
    configFile: false,
    logLevel: "silent",
    server: { middlewareMode: true, hmr: false, watch: null },
    appType: "custom",
    optimizeDeps: { noDiscovery: true },
  });
  try {
    return await vite.ssrLoadModule("/src/config/contracts.ts");
  } finally {
    await vite.close();
  }
}
