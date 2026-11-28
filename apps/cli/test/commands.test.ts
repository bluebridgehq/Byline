import { describe, expect, it } from "vitest";
import { COMMANDS, helpText, isCommand } from "../src/commands.ts";

describe("cli commands", () => {
  it("lists every command in the help text", () => {
    const help = helpText();
    for (const c of Object.keys(COMMANDS)) expect(help).toContain(c);
  });

  it("recognises known commands only", () => {
    expect(isCommand("bind")).toBe(true);
    expect(isCommand("toString")).toBe(false);
    expect(isCommand(undefined)).toBe(false);
  });
});
