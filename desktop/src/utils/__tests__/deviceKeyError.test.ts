import { describe, it, expect } from "vitest";
import {
  isAppLockConflictError,
  isInvalidDeviceKeyError,
  isKeyringUnavailableError,
  isRestoreWalletUnreadableError,
} from "../deviceKeyError";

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
  ])("reconhece %j como chave do device inválida", (message) => {
    expect(isInvalidDeviceKeyError(message)).toBe(true);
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
