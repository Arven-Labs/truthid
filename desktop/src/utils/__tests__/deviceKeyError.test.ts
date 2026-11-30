import { describe, it, expect } from "vitest";
import { isInvalidDeviceKeyError } from "../deviceKeyError";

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
