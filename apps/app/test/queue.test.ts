import { describe, expect, it } from "vitest";
import { KeyedQueue } from "../src/queue.ts";

const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("KeyedQueue", () => {
  it("runs tasks for one key in order and other keys in parallel", async () => {
    const log: string[] = [];
    const q = new KeyedQueue(() => {});
    q.enqueue("pr1", async () => {
      await tick(20);
      log.push("pr1-a");
    });
    q.enqueue("pr1", async () => {
      log.push("pr1-b");
    });
    q.enqueue("pr2", async () => {
      log.push("pr2");
    });
    await q.idle();
    expect(log).toEqual(["pr2", "pr1-a", "pr1-b"]);
  });

  it("reports a failure and keeps going", async () => {
    const errors: string[] = [];
    const log: string[] = [];
    const q = new KeyedQueue((key, err) => errors.push(`${key}: ${(err as Error).message}`));
    q.enqueue("pr1", async () => {
      throw new Error("boom");
    });
    q.enqueue("pr1", async () => {
      log.push("after");
    });
    await q.idle();
    expect(errors).toEqual(["pr1: boom"]);
    expect(log).toEqual(["after"]);
  });
});
