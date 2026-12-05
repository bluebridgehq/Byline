import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolvePath } from "../src/args.ts";
import { main } from "../src/index.ts";

const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), "byline-cli-")));
const gitConfig = (repo: string, key: string) =>
  execFileSync("git", ["-C", repo, "config", "--local", "--get", key], { encoding: "utf8" }).trim();

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("resolvePath", () => {
  it("resolves relative paths from the folder the command was run in", () => {
    vi.stubEnv("INIT_CWD", "/home/agent/repo");
    expect(resolvePath("wallets/a.export")).toBe("/home/agent/repo/wallets/a.export");
    expect(resolvePath("/abs/a.export")).toBe("/abs/a.export");
  });
});

describe("byline git-setup", () => {
  const setup = () => {
    const repo = tmp();
    execFileSync("git", ["init", "-q", repo]);
    writeFileSync(join(repo, "agent.pub"), "ssh-ed25519 AAAA test\n");
    vi.spyOn(console, "log").mockImplementation(() => {});
    return repo;
  };

  it("configures the repo the user ran it from, not apps/cli", async () => {
    const repo = setup();
    vi.stubEnv("INIT_CWD", repo);

    expect(await main(["git-setup", "--key", "agent.pub"])).toBe(0);
    expect(gitConfig(repo, "commit.gpgsign")).toBe("true");
    expect(gitConfig(repo, "gpg.format")).toBe("ssh");
    expect(gitConfig(repo, "user.signingkey")).toBe(join(repo, "agent.pub"));
  });

  it("accepts an explicit --repo", async () => {
    const repo = setup();
    vi.stubEnv("INIT_CWD", tmp());
    expect(await main(["git-setup", "--key", join(repo, "agent.pub"), "--repo", repo])).toBe(0);
    expect(gitConfig(repo, "commit.gpgsign")).toBe("true");
  });

  it("refuses a folder that is not a git repo", async () => {
    const dir = tmp();
    writeFileSync(join(dir, "agent.pub"), "ssh-ed25519 AAAA test\n");
    vi.stubEnv("INIT_CWD", dir);
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await main(["git-setup", "--key", "agent.pub"])).toBe(1);
  });
});

describe("byline init --force", () => {
  it("replaces an existing key without an overwrite prompt", async () => {
    const dir = tmp();
    const key = join(dir, "agent_ed25519");
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});

    expect(await main(["init", "--key", key])).toBe(0);
    const first = readFileSync(`${key}.pub`, "utf8");
    expect(await main(["init", "--key", key, "--force"])).toBe(0);
    expect(readFileSync(`${key}.pub`, "utf8")).not.toBe(first);
  });
});

describe("byline deposit", () => {
  it("refuses a PR key Byline would never release, before touching any wallet", async () => {
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((m: string) => {
      errors.push(m);
    });
    const code = await main([
      "deposit",
      "--wallet",
      "/nonexistent/agent.export",
      "--pr",
      "byline-demo#7",
      "--contract",
      "13180,0",
    ]);
    expect(code).toBe(1);
    expect(errors.join("\n")).toMatch(/owner\/repo#number/);
  });
  it("needs the agent token the contract checks against the registry", async () => {
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((m: string) => {
      errors.push(m);
    });
    const code = await main([
      "deposit",
      "--wallet",
      "/nonexistent/agent.export",
      "--pr",
      "bluebridgehq/byline-demo#7",
      "--contract",
      "13180,0",
    ]);
    expect(code).toBe(1);
    expect(errors.join("\n")).toMatch(/--agent/);
  });
});
