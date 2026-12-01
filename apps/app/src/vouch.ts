// Reads and edits a Vouch trust file (https://github.com/mitchellh/vouch). One handle per line,
// optionally `platform:user`, a leading `-` denounces, text after a space is a comment, `#`
// starts a comment line, and entries are sorted by name.

export const VOUCH_FILES = [".github/VOUCHED.td", "VOUCHED.td"];

// GitHub logins: letters, digits and single hyphens, at most 39 characters.
const GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;

export const isGithubLogin = (login: string) => GITHUB_LOGIN.test(login);

type Entry = { platform?: string; user: string; denounced: boolean };

function parseLine(line: string): Entry | null {
  const t = line.trim();
  if (!t || t.startsWith("#")) return null;
  const denounced = t.startsWith("-");
  const handle = (denounced ? t.slice(1) : t).split(/\s/)[0] ?? "";
  const i = handle.indexOf(":");
  return i === -1
    ? { user: handle, denounced }
    : { platform: handle.slice(0, i), user: handle.slice(i + 1), denounced };
}

const sortKey = (e: Entry) => e.user.toLowerCase();

/** The file's entry for a GitHub login, vouched or denounced, if it has one. */
export function findEntry(text: string, login: string): { denounced: boolean } | null {
  const want = login.toLowerCase();
  for (const line of text.split("\n")) {
    const e = parseLine(line);
    if (!e || e.user.toLowerCase() !== want) continue;
    // A bare handle means the default platform, which is GitHub.
    if (e.platform === undefined || e.platform.toLowerCase() === "github") {
      return { denounced: e.denounced };
    }
  }
  return null;
}

/** Adds `github:<login> <comment>` in sorted position, leaving every other line as it was. */
export function addVouch(text: string, login: string, comment: string): string {
  if (!isGithubLogin(login)) throw new Error(`not a GitHub login: ${login}`);
  const entry = `github:${login} ${comment.replace(/\s+/g, " ").trim()}`.trimEnd();
  const key = login.toLowerCase();
  const lines = text === "" ? [] : text.split("\n");
  const trailingNewline = text.endsWith("\n");
  if (trailingNewline) lines.pop();

  let at = -1;
  let lastEntry = -1;
  for (const [i, line] of lines.entries()) {
    const e = parseLine(line);
    if (!e) continue;
    if (sortKey(e) > key) {
      at = i;
      break;
    }
    lastEntry = i;
  }
  if (at === -1) at = lastEntry === -1 ? lines.length : lastEntry + 1;
  lines.splice(at, 0, entry);
  return lines.join("\n") + (trailingNewline || text === "" ? "\n" : "");
}
