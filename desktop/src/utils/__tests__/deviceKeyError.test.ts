import { describe, it, expect } from "vitest";
import {
  isAppLockConflictError,
  isDevicePubkeyInvalidError,
  isInvalidDeviceKeyError,
  isInvalidLocalWalletKeyError,
  isKeyringUnavailableError,
  isRestoreWalletUnreadableError,
  isVaultKeyInvalidError,
  isVaultKeyRefusedError,
  restoreRefusalKey,
} from "../deviceKeyError";
// O Rust como texto (Vite `?raw`): prende a regex ao literal real de `INVALID_VAULT_KEY_HEX`.
import libRs from "../../../src-tauri/src/lib.rs?raw";

// P123 11c5: a vault key guardada não é hex (`INVALID_VAULT_KEY_HEX`, lib.rs). Texto fixo do Rust.
describe("isVaultKeyInvalidError", () => {
  it("reconhece o literal que o Rust devolve (lido de lib.rs)", () => {
    const literal = /const INVALID_VAULT_KEY_HEX:\s*&(?:'static\s+)?str\s*=\s*"((?:[^"\\]|\\.)+)"\s*;/.exec(
      libRs,
    )?.[1];
    expect(literal, "literal de INVALID_VAULT_KEY_HEX não encontrado em lib.rs").toMatch(/vault key/);
    expect(isVaultKeyInvalidError(literal ?? "")).toBe(true);
  });

  it.each(["the vault key is not valid hex", "Error: the vault key is not valid hex"])(
    "reconhece %j",
    (message) => {
      expect(isVaultKeyInvalidError(message)).toBe(true);
    },
  );

  it.each([
    "the device key is not valid hex",
    "the local wallet key is not valid hex",
    "the key derived from this wallet does not open the vault stored on this computer",
    "no wallet-derived vault key available",
    "Permission denied (os error 13)",
    "",
  ])("não confunde %j", (message) => {
    expect(isVaultKeyInvalidError(message)).toBe(false);
  });
});

// P123 11c5 (a'2): a chave de criptografia do APARELHO recusada por `encrypt_bytes_for_device`. Os 3 textos
// são constantes do `lib.rs` (lidas como texto, ancoradas na declaração: o módulo de testes do Rust tem
// cópias dos mesmos literais, e `libRs.includes(frase)` daria verde mesmo se a constante mudasse).
describe("isDevicePubkeyInvalidError", () => {
  const NAMES = ["INVALID_DEVICE_PUBKEY_HEX", "DEVICE_PUBKEY_LENGTH_ERROR", "INVALID_DEVICE_PUBKEY_POINT"];

  function rustConst(name: string): string | undefined {
    return new RegExp(
      `const ${name}:\\s*&(?:'static\\s+)?str\\s*=\\s*"((?:[^"\\\\]|\\\\.)+)"\\s*;`,
    ).exec(libRs)?.[1];
  }

  it.each(NAMES)("reconhece o literal de %s lido de lib.rs (com e sem o prefixo 'Error: ')", (name) => {
    const literal = rustConst(name);
    expect(literal, `literal de ${name} não encontrado em lib.rs`).toMatch(/\w/);
    expect(isDevicePubkeyInvalidError(literal ?? "")).toBe(true);
    expect(isDevicePubkeyInvalidError(`Error: ${literal}`)).toBe(true);
  });

  it.each([
    "the vault key is not valid hex",
    "the device key is not valid hex",
    "the local wallet key is not valid hex",
    "no wallet-derived vault key available",
    "ECIES encrypt failed",
    "invalid ephemeral public key",
    "Permission denied (os error 13)",
    "Invalid character 'g' at position 5",
    "",
  ])("não confunde %j com a chave do aparelho inválida", (message) => {
    expect(isDevicePubkeyInvalidError(message)).toBe(false);
  });

  // As duas frases parecidas não se cruzam: a do aparelho (device key, que oferece o reset
  // destrutivo) e a chave de criptografia do aparelho que se pareia.
  it("a chave de criptografia do aparelho não abre o reset da device key", () => {
    expect(isInvalidDeviceKeyError(rustConst("INVALID_DEVICE_PUBKEY_HEX") ?? "")).toBe(false);
  });
});

// Texto de `DERIVED_KEY_DOES_NOT_OPEN_VAULT` (vault.rs:676), copiado do literal.
const VAULT_KEY_REFUSED =
  "the key derived from this wallet does not open the vault stored on this computer; the vault and its key were not changed";

// P123 11c6: a recusa da trava da derivação (#849). Só ela abre o texto próprio na tela de criar
// identidade; qualquer outro erro da derivação mostra o texto dele.
describe("isVaultKeyRefusedError", () => {
  it.each([VAULT_KEY_REFUSED, `Error: ${VAULT_KEY_REFUSED}`, "does not open the vault stored on this computer"])(
    "reconhece %j como a recusa da derivação",
    (message) => {
      expect(isVaultKeyRefusedError(message)).toBe(true);
    },
  );

  it.each([
    "device key must be 32 bytes, got 31",
    "the device key is not valid hex",
    "the vault key is not valid hex",
    "Permission denied (os error 13)",
    "wrong password",
    "",
  ])("não confunde %j com a recusa da derivação", (message) => {
    expect(isVaultKeyRefusedError(message)).toBe(false);
  });
});

// Texto de `APP_LOCK_CONFLICT_ERROR` (app_lock.rs:25-30), copiado do literal
// (a continuacao de linha `\` do Rust remove a indentacao; `\"` vira `"`).
const APP_LOCK_CONFLICT =
  'the app lock is stored in two places that disagree (the secure store and the fallback file hold different values), so it cannot tell which password is current. Close and reopen the app and use "Forgot your password?" to remove the app lock, then turn it on again';

// Texto de `KEYRING_UNAVAILABLE_ERROR` (config.rs), como nos testes vizinhos.
const KEYRING_DOWN =
  "keyring unavailable and no fallback file found: the OS keyring did not respond. Unlock it and try again";

// O conflito do bloqueio (AL12/AL15): keyring e arquivo guardam blobs
// diferentes. So ele abre a tela de gate sem formulario de senha.
describe("isAppLockConflictError", () => {
  it.each([
    APP_LOCK_CONFLICT,
    `Error: ${APP_LOCK_CONFLICT}`,
    "stored in two places that disagree",
  ])("reconhece %j como o conflito do bloqueio", (message) => {
    expect(isAppLockConflictError(message)).toBe(true);
  });

  it.each([
    KEYRING_DOWN,
    "Permission denied (os error 13)",
    "hex decode error",
    "the app lock is stored in two places",
    "two places that disagree about something else",
    "",
  ])("nao confunde %j com o conflito", (message) => {
    expect(isAppLockConflictError(message)).toBe(false);
  });

  // A ordem importa no hook: o texto do conflito nao pode cair em "keyring
  // indisponivel" nem o contrario (o Rust prende isso por teste proprio).
  it("o texto do conflito nao e keyring indisponivel, e o de keyring nao e conflito", () => {
    expect(isKeyringUnavailableError(APP_LOCK_CONFLICT)).toBe(false);
    expect(isAppLockConflictError(KEYRING_DOWN)).toBe(false);
  });
});

describe("isInvalidDeviceKeyError", () => {
  it.each([
    "device key must be 32 bytes, got 31",
    "device key must be 32 bytes, got 0",
    "device key must be 32 bytes, got 33",
    "Error: device key must be 32 bytes, got 16",
    // P123 (11): texto fixo do Rust (`INVALID_DEVICE_KEY_HEX`) para uma chave que não é hex.
    "the device key is not valid hex",
    "Error: the device key is not valid hex",
  ])("reconhece %j como chave do device inválida", (message) => {
    expect(isInvalidDeviceKeyError(message)).toBe(true);
  });

  // Caracterização (verde de primeira): o erro cru do `hex` não casa, e a chave da wallet
  // local, que tem texto parecido (`INVALID_KEY_HEX`), NÃO abre o redefinir da device key.
  it.each([
    "Invalid character 'g' at position 5",
    "Odd number of digits",
    "the local wallet key is not valid hex",
  ])("não confunde %j com chave do device inválida (hex)", (message) => {
    expect(isInvalidDeviceKeyError(message)).toBe(false);
  });

  it.each([
    "hash must be 32 bytes, got 31",
    "Error accessing OS keyring: locked",
    "device key file exists but is empty",
    "",
  ])("não confunde %j com chave do device inválida", (message) => {
    expect(isInvalidDeviceKeyError(message)).toBe(false);
  });
});

// P123 (7 e 8): as 3 recusas de gravação da chave local do restore, com o texto exato do
// Rust (`IMPORT_LOCAL_WALLET_*`, lib.rs). Cada uma tem a sua chave de tradução.
describe("restoreRefusalKey (recusas da chave local)", () => {
  const CHANGED =
    "backup restore refused: the local wallet key on this device is not one this backup can replace (another key, an unreadable wallet file, or the OS keyring changed state), so the local wallet key was not written";
  const NOT_APPLIED =
    "backup restore refused: the OS keyring kept the invalid local wallet key, so the key in this backup was not applied";
  const NOT_CONFIRMED =
    "backup restore refused: the local wallet key was written but could not be read back to confirm it; check the wallet and try again";

  it("devolve a chave de cada recusa, como vem do Rust", () => {
    const wrong: string[] = [];
    const cases: [string, string][] = [
      [CHANGED, "localKeyChanged"],
      [NOT_APPLIED, "localKeyNotApplied"],
      [NOT_CONFIRMED, "localKeyNotConfirmed"],
    ];
    for (const [raw, expected] of cases) {
      const got = restoreRefusalKey(raw);
      if (got !== expected) wrong.push(`${raw.slice(0, 60)} -> ${String(got)}`);
    }
    expect(wrong).toEqual([]);
  });

  // Erro de `derive_address` (local_wallet.rs): a recusa mais comum, vem da chave guardada
  // ou da do backup, sem prefixo. Antes aparecia crua, com o tamanho da chave.
  it.each([
    "the local wallet key must be 32 bytes, got 31",
    "the local wallet key must be 32 bytes, got 33",
    "the local wallet key is not valid hex",
  ])("devolve localKeyInvalid para %j", (raw) => {
    expect(restoreRefusalKey(raw)).toBe("localKeyInvalid");
  });

  it.each([
    "backup restore refused: a wallet in this backup could not be restored because the OS keyring did not respond and no wallet file exists",
    "keyring unavailable and no fallback file found: the OS keyring did not respond.",
    "the OS keyring kept something else",
    "the local wallet key must be 32 bytes",
    "wrong password",
    "",
  ])("não confunde %j com uma recusa da chave local", (message) => {
    expect(restoreRefusalKey(message)).toBeNull();
  });
});

// O erro de `derive_address` que decide a tela "chave inválida" (P123 9): só a chave
// inválida, nunca um erro de leitura (keyring que não respondeu).
describe("isInvalidLocalWalletKeyError", () => {
  it.each([
    "the local wallet key must be 32 bytes, got 31",
    "the local wallet key must be 32 bytes, got 16",
    "the local wallet key is not valid hex",
  ])("reconhece %j", (message) => {
    expect(isInvalidLocalWalletKeyError(message)).toBe(true);
  });

  it.each([
    "keyring unavailable and no fallback file found: the OS keyring did not respond.",
    "no local wallet found",
    "the local wallet key must be 32 bytes",
    "boom",
    "",
  ])("não confunde %j com chave inválida", (message) => {
    expect(isInvalidLocalWalletKeyError(message)).toBe(false);
  });
});

// A recusa do restore (Rust, `IMPORT_WALLET_UNREADABLE`) é a única que abre a
// confirmação "restaurar as wallets em arquivo".
describe("isRestoreWalletUnreadableError", () => {
  it("reconhece a recusa do restore, como vem do Rust", () => {
    expect(
      isRestoreWalletUnreadableError(
        "backup restore refused: a wallet in this backup could not be restored because the OS keyring did not respond and no wallet file exists",
      ),
    ).toBe(true);
  });

  it.each([
    "keyring unavailable and no fallback file found: the OS keyring did not respond.",
    "backup export refused: the Arweave wallet could not be read because the OS keyring did not respond",
    "wrong password",
    "Permission denied (os error 13)",
    "",
  ])("não confunde %j com a recusa do restore", (message) => {
    expect(isRestoreWalletUnreadableError(message)).toBe(false);
  });
});
