import { describe, it, expect } from "vitest";
import { describeSystemError } from "../systemErrors";

describe("describeSystemError", () => {
  it("explica permissão negada e dá o chown", () => {
    const msg = describeSystemError("Permission denied (os error 13)");
    expect(msg).toContain("sudo chown -R $USER ~/.truthid");
    expect(msg).toContain("os error 13");
  });

  // AL9: o texto vale para leitura e para escrita (enable/disable do app lock) e
  // para telas com "Tentar de novo", então não diz "ler" nem manda reabrir o app.
  it("o texto de permissão não diz 'ler' nem manda reabrir o app, e manda tentar de novo", () => {
    const msg = describeSystemError("Permission denied (os error 13)");
    expect(msg).toContain("permission to access a file in ~/.truthid");
    expect(msg).toContain("then try again");
    expect(msg).not.toContain("can't read");
    expect(msg).not.toContain("reopen the app");
  });

  it("explica keyring indisponível", () => {
    expect(describeSystemError("Platform secure storage failure: DBus error")).toContain("system keyring");
  });

  it("keyring bloqueado (NoStorageAccess) vira keyring, não permissão: 'NoStorageAccess' contém 'eacces'", () => {
    const msg = describeSystemError("NoStorageAccess");
    expect(msg).toContain("system keyring");
    expect(msg).not.toContain("sudo chown");
  });

  it("NoStorageAccess dentro de um erro maior também vira keyring", () => {
    const msg = describeSystemError("Platform secure storage failure: NoStorageAccess(Locked)");
    expect(msg).toContain("system keyring");
    expect(msg).not.toContain("sudo chown");
  });

  it("EACCES isolado continua sendo permissão", () => {
    const msg = describeSystemError("open failed: EACCES");
    expect(msg).toContain("sudo chown -R $USER ~/.truthid");
  });

  it("deixa passar o que não reconhece", () => {
    expect(describeSystemError("outra coisa")).toBe("outra coisa");
  });
});
