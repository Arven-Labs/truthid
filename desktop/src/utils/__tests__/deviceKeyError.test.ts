import { describe, it, expect } from "vitest";
import { isInvalidDeviceKeyError, isRestoreWalletUnreadableError } from "../deviceKeyError";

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
