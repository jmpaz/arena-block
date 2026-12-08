import { chainPages } from "./threads-chain.ts";
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(String(input)), page = chainPages[url.pathname.split("/").at(-1)!];
  if (url.hostname !== "www.threads.com" || !page || (init?.method ?? "GET") !== "GET") throw new Error(`Unexpected source request: ${input}`);
  return new Response(page);
}) as typeof fetch;
