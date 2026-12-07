import { readFileSync } from "node:fs";

const CSS = readFileSync(new URL("./web/theme.css", import.meta.url), "utf8");
const JS = readFileSync(new URL("./web/theme.js", import.meta.url), "utf8");

/** Puts the shared design 1 theme into a page: its CSS and the script that picks light or dark. */
export function themed(page: string): string {
  return page.replace("/*__THEME_CSS__*/", () => CSS).replace("/*__THEME_JS__*/", () => JS);
}
