import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { connectDatabase } from "../tools/database.ts";
import { liveBoard } from "./store.ts";
import { demoBoard } from "./demo.ts";

const files = [
  ["/board", ["text/html", "index.html"]],
  ["/board/style.css", ["text/css", "style.css"]],
  ["/board/app.js", ["text/javascript", "app.js"]],
] as const;
const assets = new Map<string, { type: string; body: Buffer }>(files.map(([path, [type, file]]) => [path, {
  type: type + "; charset=utf-8", body: readFileSync(new URL(file, import.meta.url)),
}] as const));

export function boardHandler(store: ReturnType<typeof liveBoard> | ReturnType<typeof demoBoard>, demo: boolean) {
  return async (req: IncomingMessage, res: ServerResponse) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Security-Policy", "default-src 'self'; frame-ancestors 'none'; base-uri 'none'");
    res.setHeader("X-Content-Type-Options", "nosniff");
    const host = req.headers.host;
    const path = req.url ?? "";
    if (!host || !["localhost", "127.0.0.1"].includes(host.split(":")[0]!) ||
        (req.headers.origin && req.headers.origin !== "http://" + host)) {
      return res.writeHead(403).end();
    }
    if (req.method === "GET") {
      if (path === "/" || path === "/board/") return res.writeHead(302, { Location: "/board" }).end();
      const asset = assets.get(path);
      if (asset) return res.writeHead(200, { "Content-Type": asset.type }).end(asset.body);
    }
    try {
      if (req.method === "GET" && path === "/board/data") {
        const data = await store.snapshot();
        return res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ demo, ...data }));
      }
      const match = /^\/board\/orders\/(\d+)\/(received|preparing)$/.exec(path);
      if (req.method === "POST" && match && Number.isSafeInteger(Number(match[1]))) {
        if (req.headers["x-board-action"] !== "advance") return res.writeHead(403).end();
        const ok = await store.advance(Number(match[1]), match[2] as "received" | "preparing");
        return res.writeHead(ok ? 204 : 409).end();
      }
      return res.writeHead(404).end();
    } catch (error) {
      console.error("Board database request failed", (error as { code?: string }).code ?? "");
      return res.writeHead(503).end();
    }
  };
}

if (import.meta.main) {
  const demo = process.argv.includes("--demo");
  const port = Number(process.env.BOARD_PORT ?? (demo ? 3211 : 3210));
  const store = demo ? demoBoard() : liveBoard(connectDatabase());
  createServer(boardHandler(store, demo)).listen(port, "127.0.0.1", () => {
    console.log(`Harbor Grand (${demo ? "demo" : "Supabase"}) http://127.0.0.1:${port}/board`);
  });
}
