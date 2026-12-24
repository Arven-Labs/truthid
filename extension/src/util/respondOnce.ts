/**
 * P157: responde ao canal uma única vez e não deixa rejeição solta. `work` roda
 * imediatamente; lançamento síncrono ou promessa rejeitada respondem `fallback` (o
 * valor de recusa do canal). `sendResponse` que lança (porta fechada/contexto
 * invalidado) é engolido, sem chamar de novo nem propagar. Devolve `true` para
 * manter o canal aberto; quem chama já conferiu o tipo da mensagem.
 */
export function respondOnce<T>(
  work: () => T | Promise<T>,
  fallback: T,
  sendResponse: (response: T) => void,
): true {
  const respond = (response: T) => {
    try {
      sendResponse(response);
    } catch {
      // Sem a quem responder; não propaga nem chama `respond` de novo.
    }
  };
  try {
    const result = work();
    try {
      void Promise.resolve(result).then(respond, () => respond(fallback));
    } catch {
      // Promise nativa com `constructor` adulterado faz `Promise.resolve` lançar;
      // a resposta ainda sai uma vez com o fallback.
      respond(fallback);
    }
  } catch {
    // mutação: engole o lançamento síncrono sem responder
  }
  return true;
}
