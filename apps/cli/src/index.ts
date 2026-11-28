import { helpText, isCommand } from "./commands.ts";

export async function main(argv: string[]): Promise<number> {
  const [cmd] = argv;
  if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") {
    console.log(helpText());
    return 0;
  }
  if (!isCommand(cmd)) {
    console.error(`Unknown command "${cmd}"\n\n${helpText()}`);
    return 1;
  }
  console.error(`"byline ${cmd}" is not implemented yet`);
  return 2;
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2));
}
