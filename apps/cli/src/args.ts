import { homedir } from "node:os";

export type ParsedFlags = {
  flags: Record<string, string | boolean>;
  positional: string[];
};

export function expandHome(p: string): string {
  return p.startsWith("~/") ? `${homedir()}/${p.slice(2)}` : p;
}

const DEFAULT_BOOL_FLAGS = new Set(["repin", "force", "global", "dry-run"]);

export function parseFlags(
  argv: string[],
  boolFlags: Set<string> = DEFAULT_BOOL_FLAGS,
): ParsedFlags {
  const flags: Record<string, string | boolean> = {};
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i] as string;
    if (!token.startsWith("--")) {
      positional.push(token);
      continue;
    }
    const eq = token.indexOf("=");
    if (eq > 2) {
      flags[token.slice(2, eq)] = token.slice(eq + 1);
      continue;
    }
    const name = token.slice(2);
    if (boolFlags.has(name)) {
      flags[name] = true;
      continue;
    }
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      flags[name] = next;
      i++;
    } else {
      flags[name] = true;
    }
  }
  return { flags, positional };
}

export function getStringFlag(
  flags: Record<string, string | boolean>,
  name: string,
): string | undefined {
  const v = flags[name];
  return typeof v === "string" ? v : undefined;
}

export function requireStringFlag(flags: Record<string, string | boolean>, name: string): string {
  const v = getStringFlag(flags, name);
  if (!v) throw new Error(`Missing required flag --${name}`);
  return v;
}

export function getBoolFlag(flags: Record<string, string | boolean>, name: string): boolean {
  return flags[name] === true;
}
