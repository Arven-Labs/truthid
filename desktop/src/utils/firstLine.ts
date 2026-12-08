// Erro do wagmi/viem é multilinha (Details, Version, link da doc): só a 1ª linha vai à tela.
// Mensagem vazia (o wagmi lança `new Error("")` quando a simulação do revert passa) vira
// texto fixo, em vez de "Error" ou "null".
export function firstLine(e: { message?: string } | null | undefined): string {
  return e?.message?.split("\n")[0] || "unknown error";
}
