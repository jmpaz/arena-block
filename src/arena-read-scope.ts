import { AsyncLocalStorage } from "node:async_hooks";

type Resource = Record<string, unknown>;
type ChannelLabel = { ref: string; id: number; title: string; slug: string };
type Reads = { pending: Map<string, Promise<Resource>>; labels: Map<string, ChannelLabel> };
const scopes = new AsyncLocalStorage<WeakMap<object, Reads>>();

export function withArenaReads<T>(action: () => T): T {
  return scopes.getStore() ? action() : scopes.run(new WeakMap(), action);
}

export function arenaReads(client: object): Reads | undefined {
  const scope = scopes.getStore();
  if (!scope) return;
  let reads = scope.get(client);
  if (!reads) {
    reads = { pending: new Map(), labels: new Map() };
    scope.set(client, reads);
  }
  return reads;
}
