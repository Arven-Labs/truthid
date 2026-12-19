import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const readContractMock = vi.fn();
const recoverMessageAddressMock = vi.fn();

vi.mock("viem", async (importOriginal) => {
  const actual = await importOriginal<typeof import("viem")>();
  return {
    ...actual,
    createPublicClient: () => ({ readContract: readContractMock }),
    recoverMessageAddress: (...args: unknown[]) =>
      recoverMessageAddressMock(...args),
  };
});

const { TruthIDClient } = await import("../client.js");

const DEVICE_ADDRESS = "0x1111111111111111111111111111111111111a";

function makeChallenge(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    type: "challenge" as const,
    nonce: "nonce-1",
    issuedAt: Date.now(),
    origin: "https://example.com",
    ...overrides,
  };
}

describe("TruthIDClient", () => {
  let client: InstanceType<typeof TruthIDClient>;

  beforeEach(() => {
    readContractMock.mockReset();
    recoverMessageAddressMock.mockReset();
    client = new TruthIDClient({ network: "base-sepolia" });
  });

  describe("createChallenge", () => {
    it("returns the exact shape the mobile expects", () => {
      const challenge = client.createChallenge("https://example.com");
      expect(challenge.type).toBe("challenge");
      expect(challenge.origin).toBe("https://example.com");
      expect(typeof challenge.nonce).toBe("string");
      expect(typeof challenge.issuedAt).toBe("number");
    });

    it("generates a different nonce on every call", () => {
      const a = client.createChallenge("https://example.com");
      const b = client.createChallenge("https://example.com");
      expect(a.nonce).not.toBe(b.nonce);
    });
  });

  describe("verifyAuthResponse", () => {
    it("rejects when the user declined", async () => {
      const challenge = makeChallenge();
      const result = await client.verifyAuthResponse({
        challenge,
        response: {
          approved: false,
          nonce: challenge.nonce,
          signature: "0x",
          deviceAddress: DEVICE_ADDRESS,
        },
      });
      expect(result).toEqual({
        valid: false,
        reason: "User rejected the login request",
      });
    });

    it("rejects an expired challenge", async () => {
      const challenge = makeChallenge({
        issuedAt: Date.now() - 60_000,
      });
      const result = await client.verifyAuthResponse({
        challenge,
        response: {
          approved: true,
          nonce: challenge.nonce,
          signature: "0x",
          deviceAddress: DEVICE_ADDRESS,
        },
        ttlMs: 30_000,
      });
      expect(result).toEqual({ valid: false, reason: "Challenge expired" });
    });

    it("rejects a challenge issued too far in the future", async () => {
      const challenge = makeChallenge({ issuedAt: Date.now() + 60_000 });
      const result = await client.verifyAuthResponse({
        challenge,
        response: {
          approved: true,
          nonce: challenge.nonce,
          signature: "0x",
          deviceAddress: DEVICE_ADDRESS,
        },
        ttlMs: 30_000,
      });
      expect(result).toEqual({
        valid: false,
        reason: "Challenge issuedAt is in the future",
      });
    });

    it("accepts a challenge issued within the future tolerance", async () => {
      recoverMessageAddressMock.mockResolvedValue(DEVICE_ADDRESS);
      readContractMock.mockImplementation(async ({ functionName }) => {
        if (functionName === "isDeviceActive") return true;
        if (functionName === "getDevice") {
          return {
            identityId: 42n,
            pubKey: DEVICE_ADDRESS,
            label: "",
            addedAt: 0n,
            revoked: false,
            exists: true,
          };
        }
        throw new Error(`unexpected call: ${functionName}`);
      });
      const challenge = makeChallenge({ issuedAt: Date.now() + 60_000 });
      const result = await client.verifyAuthResponse({
        challenge,
        response: {
          approved: true,
          nonce: challenge.nonce,
          signature: "0xgood",
          deviceAddress: DEVICE_ADDRESS,
        },
        ttlMs: 120_000,
      });
      expect(result).toEqual({
        valid: true,
        identityId: 42n,
        deviceAddress: DEVICE_ADDRESS,
      });
    });

    describe("issuedAt that is not a finite number", () => {
      // Without the validation, NaN / undefined / a non-numeric string make
      // `age` NaN, so both TTL comparisons are false and the challenge passes
      // the TTL check; a numeric string is coerced and ends in "expired",
      // ±Infinity in "future"/"expired". The response nonce differs on
      // purpose: the NaN cases then end in "Nonce mismatch".
      const cases: Array<[string, unknown]> = [
        ["NaN", NaN],
        ["undefined", undefined],
        ["a non-numeric string", "abc"],
        ["a numeric string", "1734000000000"],
        ["Infinity", Infinity],
        ["-Infinity", -Infinity],
      ];

      it("rejects each of them as invalid", async () => {
        const wrong: string[] = [];
        for (const [label, issuedAt] of cases) {
          const challenge = makeChallenge({ issuedAt });
          const result = await client.verifyAuthResponse({
            challenge,
            response: {
              approved: true,
              nonce: "different-nonce",
              signature: "0x",
              deviceAddress: DEVICE_ADDRESS,
            },
            ttlMs: 30_000,
          });
          if (
            result.valid !== false ||
            result.reason !== "Challenge issuedAt is invalid"
          ) {
            wrong.push(`${label}: ${JSON.stringify(result)}`);
          }
        }
        expect(wrong).toEqual([]);
      });

      it("a finite non-integer issuedAt is still a finite number (passes the check)", async () => {
        const challenge = makeChallenge({ issuedAt: Date.now() + 0.5 });
        const result = await client.verifyAuthResponse({
          challenge,
          response: {
            approved: true,
            nonce: "different-nonce",
            signature: "0x",
            deviceAddress: DEVICE_ADDRESS,
          },
          ttlMs: 30_000,
        });
        expect(result).toEqual({ valid: false, reason: "Nonce mismatch" });
      });

      it("reports the user declining before an invalid issuedAt", async () => {
        const challenge = makeChallenge({ issuedAt: NaN });
        const result = await client.verifyAuthResponse({
          challenge,
          response: {
            approved: false,
            nonce: challenge.nonce,
            signature: "0x",
            deviceAddress: DEVICE_ADDRESS,
          },
        });
        expect(result).toEqual({
          valid: false,
          reason: "User rejected the login request",
        });
      });
    });

    describe("exact TTL boundary (frozen clock, ttlMs = 30_000)", () => {
      const NOW = 1_800_000_000_000;
      const TTL = 30_000;

      beforeEach(() => {
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(NOW);
      });

      afterEach(() => {
        vi.useRealTimers();
      });

      // A response with a different nonce only reaches "Nonce mismatch" if the
      // TTL / future checks let the challenge through (step 3 comes after them).
      async function verifyAt(age: number) {
        expect(Date.now()).toBe(NOW);
        const challenge = makeChallenge({ issuedAt: NOW - age });
        return client.verifyAuthResponse({
          challenge,
          response: {
            approved: true,
            nonce: "different-nonce",
            signature: "0x",
            deviceAddress: DEVICE_ADDRESS,
          },
          ttlMs: TTL,
        });
      }

      it("accepts age == ttl (passes the TTL check)", async () => {
        expect(await verifyAt(TTL)).toEqual({
          valid: false,
          reason: "Nonce mismatch",
        });
      });

      it("rejects age == ttl + 1 as expired", async () => {
        expect(await verifyAt(TTL + 1)).toEqual({
          valid: false,
          reason: "Challenge expired",
        });
      });

      it("accepts age == -ttl (passes the future check)", async () => {
        expect(await verifyAt(-TTL)).toEqual({
          valid: false,
          reason: "Nonce mismatch",
        });
      });

      it("rejects age == -ttl - 1 as issued in the future", async () => {
        expect(await verifyAt(-TTL - 1)).toEqual({
          valid: false,
          reason: "Challenge issuedAt is in the future",
        });
      });
    });

    it("rejects a nonce mismatch", async () => {
      const challenge = makeChallenge();
      const result = await client.verifyAuthResponse({
        challenge,
        response: {
          approved: true,
          nonce: "different-nonce",
          signature: "0x",
          deviceAddress: DEVICE_ADDRESS,
        },
      });
      expect(result).toEqual({ valid: false, reason: "Nonce mismatch" });
    });

    it("rejects a signature that fails to recover", async () => {
      recoverMessageAddressMock.mockRejectedValue(new Error("bad sig"));
      const challenge = makeChallenge();
      const result = await client.verifyAuthResponse({
        challenge,
        response: {
          approved: true,
          nonce: challenge.nonce,
          signature: "0xbad",
          deviceAddress: DEVICE_ADDRESS,
        },
      });
      expect(result).toEqual({
        valid: false,
        reason: "Invalid signature format",
      });
    });

    it("rejects a signature that recovers to a different address", async () => {
      recoverMessageAddressMock.mockResolvedValue(
        "0x9999999999999999999999999999999999999999",
      );
      const challenge = makeChallenge();
      const result = await client.verifyAuthResponse({
        challenge,
        response: {
          approved: true,
          nonce: challenge.nonce,
          signature: "0xgood",
          deviceAddress: DEVICE_ADDRESS,
        },
      });
      expect(result).toEqual({
        valid: false,
        reason: "Signature does not match device address",
      });
    });

    it("rejects a device that is not active", async () => {
      recoverMessageAddressMock.mockResolvedValue(DEVICE_ADDRESS);
      readContractMock.mockImplementation(async ({ functionName }) => {
        if (functionName === "isDeviceActive") return false;
        throw new Error(`unexpected call: ${functionName}`);
      });
      const challenge = makeChallenge();
      const result = await client.verifyAuthResponse({
        challenge,
        response: {
          approved: true,
          nonce: challenge.nonce,
          signature: "0xgood",
          deviceAddress: DEVICE_ADDRESS,
        },
      });
      expect(result).toEqual({
        valid: false,
        reason: "Device is not active or has been revoked",
      });
    });

    it("succeeds and returns the identityId for a valid, active device", async () => {
      recoverMessageAddressMock.mockResolvedValue(DEVICE_ADDRESS);
      readContractMock.mockImplementation(async ({ functionName }) => {
        if (functionName === "isDeviceActive") return true;
        if (functionName === "getDevice") {
          return {
            identityId: 42n,
            pubKey: DEVICE_ADDRESS,
            label: "",
            addedAt: 0n,
            revoked: false,
            exists: true,
          };
        }
        throw new Error(`unexpected call: ${functionName}`);
      });
      const challenge = makeChallenge();
      const result = await client.verifyAuthResponse({
        challenge,
        response: {
          approved: true,
          nonce: challenge.nonce,
          signature: "0xgood",
          deviceAddress: DEVICE_ADDRESS,
        },
      });
      expect(result).toEqual({
        valid: true,
        identityId: 42n,
        deviceAddress: DEVICE_ADDRESS,
      });
    });
  });

  it("no longer exposes registerSession — the mobile registers sessions on-chain itself", () => {
    expect((client as unknown as Record<string, unknown>).registerSession).toBeUndefined();
  });
});
