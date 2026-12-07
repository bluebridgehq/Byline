import { appendFileSync, readFileSync } from "node:fs";
import { runCheck } from "./run.ts";

// GitHub passes inputs as INPUT_<NAME> with the name upper cased.
const input = (name: string) => process.env[`INPUT_${name.toUpperCase()}`]?.trim() ?? "";

// Workflow commands take one line; markdown links read badly in an annotation.
const plain = (s: string) => s.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").replace(/[\r\n]+/g, " ");

async function main() {
  const eventPath = process.env.GITHUB_EVENT_PATH;
  if (!eventPath) throw new Error("GITHUB_EVENT_PATH is not set: run this inside GitHub Actions");
  const result = await runCheck({
    event: JSON.parse(readFileSync(eventPath, "utf8")),
    token: input("github-token") || undefined,
    apiUrl: process.env.GITHUB_API_URL,
    onUnverified: input("on-unverified") === "warn" ? "warn" : "fail",
    exemptCollaborators: input("exempt-collaborators") !== "false",
  });

  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${result.summary}\n`);
  }
  if (process.env.GITHUB_OUTPUT) {
    const lines = Object.entries(result.outputs).map(([k, v]) => `${k}=${v}`);
    appendFileSync(process.env.GITHUB_OUTPUT, `${lines.join("\n")}\n`);
  }
  const level = result.failed ? "error" : result.outcome === "verified" ? "notice" : "warning";
  console.log(
    `::${level} title=Byline: ${result.title}::${plain(result.summary.split("\n")[2] ?? "")}`,
  );
  if (result.failed) process.exitCode = 1;
}

main().catch((err: unknown) => {
  console.log(`::error title=Byline::${plain((err as Error).message ?? String(err))}`);
  process.exitCode = 1;
});
