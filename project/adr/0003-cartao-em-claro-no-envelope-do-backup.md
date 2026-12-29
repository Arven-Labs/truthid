# 0003: Número e CVV vão em claro dentro do envelope do backup (P168)

**Data:** 2026-12-28

## Contexto
A Fase 15.8 cifra `card_number` e `cvv` com a chave do cofre, por dentro do `vault.enc`, e fazia o mesmo no backup exportado, que já é cifrado inteiro pela senha do backup. O backup existe para ser restaurado noutro dispositivo ou depois de uma reinstalação, onde a chave do cofre pode ser outra. Nesse caso a camada de dentro não abria, o erro era engolido e o texto cifrado virava o número do cartão, sem aviso (reproduzido no CI, PR #1633).

## Decisão
Aceita pelo dono em 2026-12-28:

1. O backup novo leva número e CVV **em claro dentro do envelope** cifrado pela senha do backup. O `vault.enc` não muda: continua com as duas camadas.
2. Backup antigo cujo campo parece cifrado (base64 de 28 bytes ou mais, o menor `nonce || ciphertext || tag`) é aberto com a chave do dispositivo. Se não abre, o restore **recusa antes de gravar qualquer coisa** e só segue com o aceite, deixando vazios os campos que não abriram.
3. No desktop, keyring sem resposta e sem `vault.key` é erro de keyring, não oferta de apagar.
4. (2026-12-29, P171) No desktop, o campo que a chave do cofre não abre é tentado com a chave legada do dispositivo. Keyring sem resposta ao lê-la, sem o arquivo da chave do device, também é erro de keyring (escolha do dono).

## Alternativas descartadas
- **Levar a chave do cofre dentro do envelope:** preserva as duas camadas no arquivo, mas põe no backup uma chave que também abre o cofre publicado.
- **Recifrar os campos com uma chave derivada da senha do backup:** segunda camada com a mesma senha da primeira não acrescenta proteção e cria um formato novo.
- **Tentar a chave legada no restore:** resolveria, só no mesmo dispositivo (a chave legada deriva da chave dele), backups feitos antes de a pessoa assinar com a wallet; fica para o item do `vault::load` no `PENDING.md`. Feita depois, no desktop (item 4, P171).

## Consequências
- Número e CVV no arquivo de backup dependem só da senha do backup, que hoje não tem tamanho mínimo. O envelope já levava em claro senhas, segredos 2FA, passkeys e as chaves das wallets.
- App antigo lê o backup novo, pelo mesmo caminho que aceita campo em texto plano (por leitura; não testado com binário antigo).
- App antigo restaurando backup antigo de outra chave continua gravando o texto cifrado.
- Quem aceitar restaurar sem os campos e publicar leva o vazio aos outros dispositivos. O arquivo de backup não é alterado.
