# 0002: Relay de QR no login e o caminho de fechamento (P121)

**Data:** 2026-12-17

## Contexto
O login por QR do TruthID não amarra a aprovação no celular ao navegador que iniciou o login (`project/PENDING.md` P121). O backend do site gera um challenge `{type, nonce, issuedAt, origin}` (TTL de 30 s) e mostra o QR `{action: "truthid-auth", challenge, callbackUrl}`; o celular assina o JSON do challenge com a chave do device, cria a sessão on-chain e faz `POST` do `AuthResponse` direto ao `callbackUrl` HTTPS. Um atacante pode pedir um challenge real ao site legítimo, servir o QR numa página-isca; a vítima aprova e o navegador do atacante entra como a vítima. Vale para qualquer site que use o SDK, não só a ponte do trellis, onde o risco foi aceito apenas para a prova de conceito.

Fatos lidos no código (2026-12-17):
- A tela de aprovação mostra o host do `callbackUrl` (`mobile/lib/screens/approval_screen.dart:345-349`), não o `origin` assinado; assina `jsonEncode(_challenge)` (`:190-191`, o `callbackUrl` não entra) e faz o `POST` direto (`:159-170`).
- `verifyAuthResponse` (`sdk/typescript/src/client.ts:82-98`) verifica a assinatura contra o challenge que recebeu e não confere `origin` contra o site; o uso único do nonce é do chamador. Os exemplos do SDK (`sdk/README.md:202-208`) mostram o `POST` direto.
- A sessão on-chain é criada antes de a resposta chegar ao site (`approval_screen.dart:262-293`); se o `POST` falha, a sessão já existe.
- O deep link `truthid://` tem `autoVerify="false"` e sem host (`mobile/android/app/src/main/AndroidManifest.xml:35-40`): outro app pode registrar o esquema. O challenge não é segredo, mas a ida não é identidade de app.
- `url_launcher` e `app_links` estão no `pubspec.yaml` e o retorno HTTPS via `DeepLinkDeliveryChannel` existe para `sign-request`/`sign-message`, não para `auth`; não há BLE no app (`pubspec.yaml`) nem no desktop.
- A documentação já foi corrigida no PR #983: `site/frontend/content/docs/security*.mdx` deixou de dizer que a tela mostra o `origin` e passou a listar o relay de QR em "does not protect against"; `how-it-works*.mdx` e `apps/mobile*.mdx` dizem que a tela mostra o host do `callbackUrl`.

Conferir o `origin`, exibir um código/número para a pessoa ou qualquer outra coisa passada de navegador para celular **não fecha** o relay: a pessoa é o canal, então a página-isca repassa. Só um canal fora da pessoa amarra: mesmo aparelho ou prova de proximidade.

## Decisão
Aceita pelo dono em 2026-12-17:

1. **O login por QR entre aparelhos não é mecanismo seguro de autenticação para produção.** Enquanto o P121 estiver aberto, o QR entre aparelhos fica só como prova de conceito/legado; integradores em produção não devem tratá-lo como resistente a phishing, e a documentação diz isso (PR #983).
2. **Não protocolar prova de proximidade BLE agora.** O requisitante atual é um site genérico num navegador, que não oferece o papel de anúncio/varredura de um fluxo híbrido (avaliação por leitura, não medida); não há BLE no mobile nem no desktop, e uma stack BLE nova é protocolo §4 de custo alto e difícil de reverter. Se o login no computador for requisito, o passo anterior a qualquer protocolo é um **tracer bullet descartável** que teste se um padrão existente (por exemplo WebAuthn/CTAP2 hybrid ou API de plataforma) resolve, com um requisitante real, medindo permissões, comportamento em segundo plano, passos do usuário e se o requisitante pode ser um navegador genérico ou obriga app desktop/extensão. Se obrigar app/extension, isso é decisão de produto e distribuição antes de falar em BLE próprio.
3. **Login no mesmo aparelho não é escolhido agora.** Fecharia o relay remoto, mas **remove o login no computador** (o navegador do desktop não tem o app), que é justamente o caso da ponte trellis/Forgejo. Se o dono escolher esse caminho no futuro, ele terá ADR e plano próprios e precisa atender, todos juntos:
   - ser o **único** modo fechado, sem aceitar challenge legado nem fallback para verificação só por nonce/POST direto (misturar modos deixa o atacante entregar um challenge antigo ao app e receber a assinatura por POST);
   - vínculo pelo **cookie da interação** (HttpOnly), com o resultado voltando ao navegador do próprio aparelho; se o cookie não vier, **falha fechado** — nunca cai para verificar só a assinatura;
   - retorno por **código opaco, aleatório, de uso único e TTL curto**, armazenado no servidor e ligado ao cookie, trocado por POST na página de retorno; **nunca** a `AuthResponse` assinada crua em query param/URL (histórico, log, `Referer`);
   - definir o que a tela mostra e como repetir quando a entrega falha depois de `createSession` já ter criado a sessão on-chain;
   - assumir que o navegador que abre a URL de retorno pode ser outro/perfil diferente do que iniciou, e versão mínima do app compatível.
4. **Manter o P121 aberto** com o registro deste ADR; o fechamento real depende de decisão/implementação posteriores.

## Alternativas descartadas
- **Modo fechado opt-in ao lado do QR atual:** descartado. Mantém o caminho vulnerável como padrão e permite misturar protocolos: um challenge de um site que adotou o modo fechado pode ir ao app por um payload com `callbackUrl` do atacante e a assinatura chega por POST.
- **BLE agora como solução do login no computador:** descartado nesta decisão. O requisitante é um site em navegador genérico; Web Bluetooth não oferece o papel de anúncio/varredura contínua do modelo híbrido (leitura, não medida), e o fluxo não tem app desktop/extensão nem BLE no mobile. Custo de reverter difícil (protocolo, app requisitante, stack BLE, permissões de SO e versões). Fica atrás do tracer bullet descartável.
- **Number matching / código visível / confiar no `origin` exibido:** não fecham o relay. Qualquer código que passa pela pessoa é repassado pela página-isca; conferir o `origin` não protege contra o relay de um QR legítimo porque o pedido é realmente do site legítimo.
- **Não fazer nada e só documentar:** parcialmente aplicado no PR #983 (a doc ficou honesta), mas foi descartado como decisão de rumo porque deixaria o SDK e os exemplos ensinando o `POST` direto sem registrar que entre aparelhos não é mecanismo seguro de produção.

## Consequências
- O P121 continua aberto (🔴); o login por QR entre aparelhos fica explicitamente como prova de conceito/legado, e a doc do site já descreve o relay como limite conhecido.
- Hoje **não existe caminho fechado para login no computador**. Se ele for requisito, o próximo passo é o tracer bullet descartável com um requisitante real e padrão existente, antes de qualquer protocolo novo.
- **O que fica acoplado:** nada novo agora — a decisão é de documentação/governança. Implementações futuras (mesmo aparelho ou proximidade) ganham ADR/plano próprios, revisão do `security-auditor` (§4) e testes de falha fechada.
- **Custo de reverter:** fácil (um ADR superado por outro). Se o dono depois escolher o mesmo aparelho, reverter o caminho curado por cookie/retorno é médio e crescente depois que integradores adotarem (contrato público de app, SDK e sites).
- **Não verificado / medir antes de implementar:** comportamento de cookie `SameSite`/HttpOnly na navegação app → navegador em Android/iOS e navegadores/perfis diferentes; viabilidade de BLE/WebAuthn hybrid em requisitante real (navegador vs app desktop/extensão); inventário de versões antigas do app e integradores que ainda usam o POST direto; desenho de retorno (código de uso único, `Referer`/histórico e falha depois de `createSession`) precisa passar pelo `security-auditor`.
