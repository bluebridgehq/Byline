import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadWalletFile } from "../src/submit.ts";

const ADDRESS = "4AyviNdwpaUvdaRNVenfK1kEFk1vm2oWcZSqyrE6LRbMBBdg9v";
const EXPORT = JSON.stringify({
  type: "concordium-browser-wallet-account",
  v: 0,
  environment: "testnet",
  value: {
    accountKeys: {
      keys: {
        0: { keys: { 0: { signKey: "01".repeat(32), verifyKey: "02".repeat(32) } }, threshold: 1 },
      },
      threshold: 1,
    },
    address: ADDRESS,
    credentials: { 0: "00" },
  },
});

describe("loadWalletFile", () => {
  it("reads a wallet export from a file", () => {
    const path = join(mkdtempSync(join(tmpdir(), "byline-wallet-")), "w.export");
    writeFileSync(path, EXPORT);
    expect(loadWalletFile(path).address).toBe(ADDRESS);
  });

  it("takes the export's JSON itself, as a host secret would hold it", () => {
    expect(loadWalletFile(`\n  ${EXPORT}`).address).toBe(ADDRESS);
  });
});
