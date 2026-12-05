import { run } from "probot";
import app from "./app.ts";

// The host stops the old container on every deploy. Exit cleanly so that is not reported as a crash.
for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => process.exit(0));

await run(app);
