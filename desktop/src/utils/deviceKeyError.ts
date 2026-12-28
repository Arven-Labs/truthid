// Mensagem do Rust (`get_or_create_device_key` e `device_address_from_priv_hex`)
// quando a chave do device guardada não tem 32 bytes (`device key must be 32
// bytes, got N`) ou não é hex (`INVALID_DEVICE_KEY_HEX`, lib.rs: `the device key is
// not valid hex`, texto fixo, P123 11). Só esses dois erros levam ao botão de
// redefinir (P112); `hash must be 32 bytes`, os erros de keyring e o `the local
// wallet key is not valid hex` da wallet local não.
const INVALID_DEVICE_KEY = /device key must be 32 bytes, got \d+|the device key is not valid hex/;

export function isInvalidDeviceKeyError(message: string): boolean {
  return INVALID_DEVICE_KEY.test(message);
}

// Mensagem do Rust (`KEYRING_UNAVAILABLE_ERROR`, config.rs) quando o keyring
// não respondeu e não há `device.key`. Só ela leva à saída "criar a chave em
// arquivo" (P117, item 7); o erro de chave inválida e os demais não.
const KEYRING_UNAVAILABLE = /keyring unavailable and no fallback file found/;

export function isKeyringUnavailableError(message: string): boolean {
  return KEYRING_UNAVAILABLE.test(message);
}

// Mensagem do Rust (`APP_LOCK_CONFLICT_ERROR`, app_lock.rs) quando o keyring e
// o arquivo guardam blobs do bloqueio diferentes (AL12). Nenhuma senha resolve:
// o gate (AL15) mostra só a explicação e a saída "Esqueceu sua senha?". O texto
// é fixo e não contém o trecho de `KEYRING_UNAVAILABLE`.
const APP_LOCK_CONFLICT = /stored in two places that disagree/;

export function isAppLockConflictError(message: string): boolean {
  return APP_LOCK_CONFLICT.test(message);
}

// Recusa do `vault_export_backup` (Rust, `EXPORT_ARWEAVE_UNREADABLE`) quando a
// wallet Arweave não pôde ser lida porque o keyring não respondeu. Só ela abre o
// export parcial (P117): o erro de keyring do cofre ou da wallet local tem outro
// texto, e ali o export parcial não resolveria.
const EXPORT_ARWEAVE_UNREADABLE = /the Arweave wallet could not be read/;

export function isArweaveExportUnreadableError(message: string): boolean {
  return EXPORT_ARWEAVE_UNREADABLE.test(message);
}

// Recusa do `vault_import_backup` (Rust, `IMPORT_WALLET_UNREADABLE`) quando uma
// wallet que o backup traz não pôde ser restaurada porque o keyring não
// respondeu e não há arquivo. Só ela abre "restaurar as wallets em arquivo"
// (P117, item 7).
const RESTORE_WALLET_UNREADABLE = /a wallet in this backup could not be restored/;

export function isRestoreWalletUnreadableError(message: string): boolean {
  return RESTORE_WALLET_UNREADABLE.test(message);
}

// P168: cartão do backup que não decifra com a chave do cofre deste device (Rust,
// lib.rs, `IMPORT_CARDS_UNREADABLE`).
const RESTORE_CARDS_UNREADABLE = /a card in this backup could not be read/;

export function isRestoreCardsUnreadableError(message: string): boolean {
  return RESTORE_CARDS_UNREADABLE.test(message);
}

// As duas recusas fixas de "criar a chave em arquivo" (Rust, config.rs,
// `CREATE_IN_FILE_REFUSED_*`) que o restore também devolve: "o keyring
// respondeu" (voltou entre a confirmação e a gravação) e "já existe um arquivo".
// A frase inteira de cada uma (P117, be).
const RESTORE_REFUSED_KEYRING_RESPONDED =
  /key creation in a file refused: the OS keyring responded, so use the normal flow/;
const RESTORE_REFUSED_FILE_EXISTS = /key creation in a file refused: a key file already exists/;

// E a recusa da JWK da Arweave do backup que não é uma chave válida (Rust,
// `INVALID_BACKUP_JWK`): texto fixo, sem eco da entrada.
const RESTORE_REFUSED_INVALID_ARWEAVE =
  /the Arweave wallet in this backup is not a valid key, so nothing was restored/;

// Erro de `derive_address` (Rust, local_wallet.rs) quando a chave local guardada, ou a do
// backup, não é uma chave: hex inválido ou tamanho diferente de 32 bytes (o texto traz só
// o tamanho). Só ele abre a tela "chave inválida" (P123 9): um erro de LEITURA (keyring que
// não respondeu na 2ª vez) não prova que a chave seja inválida, e essa tela manda apagá-la.
// Fora do alcance: o `from_slice` de uma chave de 32 bytes fora do intervalo (0 ou >= n),
// cujo erro é "signature error" (ecdsa 0.17.0 `signing.rs:95-98`, signature 3.0.0
// `error.rs:74-77`, lido, não rodado); essa chave segue no "intro", como antes.
const INVALID_LOCAL_WALLET_KEY = /the local wallet key (must be 32 bytes, got \d+|is not valid hex)/;

export function isInvalidLocalWalletKeyError(message: string): boolean {
  return INVALID_LOCAL_WALLET_KEY.test(message);
}

// E as 3 recusas da gravação da chave local inválida do restore (Rust, lib.rs,
// `IMPORT_LOCAL_WALLET_*`, P123 7 e 8): textos fixos, sem eco de chave. Sem entrada aqui
// elas cairiam em `describeSystemError`, que casa "keyring" e mostra "keyring indisponível",
// contradizendo o texto. A frase inteira de cada uma.
const RESTORE_REFUSED_LOCAL_KEY_CHANGED =
  /the local wallet key on this device is not one this backup can replace/;
const RESTORE_REFUSED_LOCAL_KEY_NOT_APPLIED =
  /the OS keyring kept the invalid local wallet key, so the key in this backup was not applied/;
const RESTORE_REFUSED_LOCAL_KEY_NOT_CONFIRMED =
  /the local wallet key was written but could not be read back to confirm it/;

export function restoreRefusalKey(
  message: string,
):
  | "keyringResponded"
  | "fileExists"
  | "invalidArweaveWallet"
  | "localKeyChanged"
  | "localKeyNotApplied"
  | "localKeyNotConfirmed"
  | "localKeyInvalid"
  | null {
  if (RESTORE_REFUSED_KEYRING_RESPONDED.test(message)) return "keyringResponded";
  if (RESTORE_REFUSED_FILE_EXISTS.test(message)) return "fileExists";
  if (RESTORE_REFUSED_INVALID_ARWEAVE.test(message)) return "invalidArweaveWallet";
  if (RESTORE_REFUSED_LOCAL_KEY_CHANGED.test(message)) return "localKeyChanged";
  if (RESTORE_REFUSED_LOCAL_KEY_NOT_APPLIED.test(message)) return "localKeyNotApplied";
  if (RESTORE_REFUSED_LOCAL_KEY_NOT_CONFIRMED.test(message)) return "localKeyNotConfirmed";
  // A recusa mais comum da tela "chave inválida": o import aborta no plano com o erro de
  // `derive_address` da chave guardada (outra chave) ou da do backup, sem prefixo.
  if (isInvalidLocalWalletKeyError(message)) return "localKeyInvalid";
  return null;
}

// Recusa da derivação da vault key (Rust, `DERIVED_KEY_DOES_NOT_OPEN_VAULT`, vault.rs, P123 11c6):
// a chave derivada desta carteira não abre o vault guardado neste computador. Texto fixo; só ela
// ganha texto próprio na tela de criar identidade.
const VAULT_KEY_REFUSED = /does not open the vault stored on this computer/;

export function isVaultKeyRefusedError(message: string): boolean {
  return VAULT_KEY_REFUSED.test(message);
}

// A vault key guardada (keyring ou `vault.key`) não é hex (Rust, `INVALID_VAULT_KEY_HEX`, lib.rs,
// P123 11c5). Texto fixo; `get_current_vault_key_strict` só lê a chave (cria a pasta `.truthid`,
// mas não grava a chave), então o pareamento não a alterou. Outro fluxo que reuse isto confere a frase.
const VAULT_KEY_INVALID = /the vault key is not valid hex/;

export function isVaultKeyInvalidError(message: string): boolean {
  return VAULT_KEY_INVALID.test(message);
}

// A chave de criptografia do APARELHO (a que se cola na tela de pareamento) foi recusada por
// `encrypt_bytes_for_device` (Rust, lib.rs, P123 11c5 a'2): não é hex (`INVALID_DEVICE_PUBKEY_HEX`),
// tem tamanho errado (`DEVICE_PUBKEY_LENGTH_ERROR`) ou está fora da curva (`INVALID_DEVICE_PUBKEY_POINT`).
// Textos fixos; um teste lê as 3 constantes de lib.rs e confere que esta regex as reconhece. Fora da
// regra de propósito: "ECIES encrypt failed" (falha da cifra, não da chave), os erros de leitura da vault
// key e `the device key is not valid hex` (a chave do PRÓPRIO device, que oferece o reset).
const DEVICE_PUBKEY_INVALID =
  /the device encryption key is not valid hex|device_pubkey must be 33-byte \(compressed\) or 65-byte \(uncompressed\) secp256k1 key|invalid public key/;

export function isDevicePubkeyInvalidError(message: string): boolean {
  return DEVICE_PUBKEY_INVALID.test(message);
}
