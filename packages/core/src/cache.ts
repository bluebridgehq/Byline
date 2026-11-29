import type { AgentCard, AgentRecord, BadgeCheck, KeyRegistration, Registry } from "./registry.ts";

type Entry = { value: unknown; expires: number };

/**
 * Small TTL cache. Successful answers live for ttlMs, null answers ("not registered") for
 * nullTtlMs so a freshly registered agent shows up quickly. Errors are never stored, and
 * concurrent loads of the same key share one request.
 */
export class TtlCache {
  private readonly entries = new Map<string, Entry>();
  private readonly inflight = new Map<string, Promise<unknown>>();

  constructor(
    private readonly ttlMs = 60_000,
    private readonly nullTtlMs = 15_000,
    private readonly maxEntries = 1000,
    private readonly now: () => number = Date.now,
  ) {}

  async get<T>(key: string, load: () => Promise<T>): Promise<T> {
    const hit = this.entries.get(key);
    if (hit && hit.expires > this.now()) return hit.value as T;
    this.entries.delete(key);

    const pending = this.inflight.get(key);
    if (pending) return pending as Promise<T>;

    const p = load()
      .then((value) => {
        this.set(key, value);
        return value;
      })
      .finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
    return p;
  }

  private set(key: string, value: unknown): void {
    if (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    const ttl = value === null ? this.nullTtlMs : this.ttlMs;
    this.entries.set(key, { value, expires: this.now() + ttl });
  }
}

export function cachedRegistry(inner: Registry, cache = new TtlCache()): Registry {
  return {
    ownerOfKey: (k): Promise<KeyRegistration | null> =>
      cache.get(`key:${k}`, () => inner.ownerOfKey(k)),
    agentByKey: (k): Promise<AgentRecord | null> =>
      cache.get(`agent:${k}`, () => inner.agentByKey(k)),
    checkBadge: (b): Promise<BadgeCheck> => cache.get(`badge:${b}`, () => inner.checkBadge(b)),
    fetchCard: (u): Promise<AgentCard> => cache.get(`card:${u}`, () => inner.fetchCard(u)),
  };
}
