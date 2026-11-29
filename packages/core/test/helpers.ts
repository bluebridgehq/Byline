import { readFileSync } from "node:fs";

export const fixture = (name: string): string =>
  readFileSync(new URL(`./fixtures/registry/${name}`, import.meta.url), "utf8");

export const fixtureJson = <T = Record<string, unknown>>(name: string): T =>
  JSON.parse(fixture(name)) as T;

export type Call = { url: string; tool?: string; args?: Record<string, unknown> };
type Handler = (call: Call) => Response | Promise<Response>;

/** Wraps an MCP tool result the way the registry server sends it. */
export const mcpResult = (payload: unknown, isError = false): Response =>
  Response.json({
    jsonrpc: "2.0",
    id: 1,
    result: { content: [{ type: "text", text: JSON.stringify(payload) }], isError },
  });

/** A fetch stand-in that records every call and routes it to a handler. */
export function fakeFetch(handler: Handler) {
  const calls: Call[] = [];
  const fn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const call: Call = { url };
    if (url.endsWith("/mcp") && typeof init?.body === "string") {
      const body = JSON.parse(init.body) as {
        params: { name: string; arguments: Record<string, unknown> };
      };
      call.tool = body.params.name;
      call.args = body.params.arguments;
    }
    calls.push(call);
    return handler(call);
  }) as typeof fetch;
  return { fn, calls };
}
