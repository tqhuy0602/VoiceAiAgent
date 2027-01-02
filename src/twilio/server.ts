import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";
import type { OnTool } from "../agent/agent.ts";
import { connectLlm, connectLlmStream, type AskLlm, type AskLlmStream } from "../agent/llm.ts";
import { connectDatabase, type Database } from "../tools/database.ts";
import type { SmsSender } from "../tools/tool.ts";
import { attachConversationSession, type SessionLogger } from "./session.ts";
import { resolvePublicUrl, verifyTwilioSignature } from "./signature.ts";
import { conversationRelayTwiml, handoffTwiml, loadSpeechHints } from "./twiml.ts";

const MAX_FORM_BODY_BYTES = 64 * 1024;

export interface VoiceServerOptions {
  db: Database;
  askLlm: AskLlm;
  askLlmStream?: AskLlmStream;
  onTool?: OnTool;
  now?: () => Date;
  sendSms?: SmsSender;
  authToken?: string;
  publicUrl?: string;
  frontDeskPhone?: string;
  welcomeGreeting?: string;
  fillerDelayMs?: number;
  logger?: SessionLogger;
}

export interface VoiceServer {
  server: Server;
  wss: WebSocketServer;
  close: () => Promise<void>;
}

async function readFormBody(req: IncomingMessage): Promise<URLSearchParams | undefined> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk);
    totalBytes += buf.length;
    if (totalBytes > MAX_FORM_BODY_BYTES) return undefined;
    chunks.push(buf);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
}

function getSignatureHeader(req: IncomingMessage): string | undefined {
  const value = req.headers["x-twilio-signature"];
  return Array.isArray(value) ? value[0] : value;
}

function normalizedPath(rawUrl: string | undefined): string {
  const value = rawUrl ?? "/";
  return value.startsWith("/") ? value : `/${value}`;
}

function toWebSocketBase(httpBaseUrl: string): string {
  return httpBaseUrl.replace(/^https:/i, "wss:").replace(/^http:/i, "ws:");
}

/**
 * Creates the public Twilio Voice ConversationRelay HTTP + WebSocket server.
 * Completely separate from the local Live Operations Board (`src/board/server.ts`).
 */
export function createVoiceServer(options: VoiceServerOptions): VoiceServer {
  const authToken = options.authToken?.trim() || undefined;
  const publicUrl = options.publicUrl?.trim() ?? "";
  const frontDeskPhone = options.frontDeskPhone?.trim() || undefined;

  const wss = new WebSocketServer({ noServer: true });
  wss.on("connection", (ws) => {
    attachConversationSession(ws, {
      db: options.db,
      askLlm: options.askLlm,
      ...(options.askLlmStream && { askLlmStream: options.askLlmStream }),
      ...(options.onTool && { onTool: options.onTool }),
      ...(options.now && { now: options.now }),
      ...(options.sendSms && { sendSms: options.sendSms }),
      ...(options.fillerDelayMs !== undefined && { fillerDelayMs: options.fillerDelayMs }),
      ...(options.logger && { logger: options.logger }),
    });
  });

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");

    const rawPath = normalizedPath(req.url);
    const pathname = new URL(rawPath, "http://localhost").pathname;

    if (req.method === "GET" && pathname === "/health") {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: true, service: "hotel-voice-agent" }));
      return;
    }

    if (req.method === "POST" && (pathname === "/voice" || pathname === "/voice/handoff")) {
      const params = await readFormBody(req);
      if (!params) {
        res.writeHead(413, { "Content-Type": "text/plain; charset=utf-8" }).end("Payload Too Large");
        return;
      }

      const baseUrl = resolvePublicUrl(req, publicUrl);
      if (authToken) {
        const fullUrl = `${baseUrl}${rawPath}`;
        const signature = getSignatureHeader(req);
        if (!verifyTwilioSignature(fullUrl, params, signature, authToken)) {
          res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" }).end("Invalid Twilio signature");
          return;
        }
      }

      if (pathname === "/voice") {
        const hints = await loadSpeechHints(options.db);
        const xml = conversationRelayTwiml({
          wsUrl: `${toWebSocketBase(baseUrl)}/ws/conversation`,
          actionUrl: `${baseUrl}/voice/handoff`,
          hints,
          ...(options.welcomeGreeting !== undefined && { welcomeGreeting: options.welcomeGreeting }),
        });
        res.writeHead(200, { "Content-Type": "text/xml; charset=utf-8" }).end(xml);
        return;
      }

      const handoffDataRaw = params.get("HandoffData") ?? params.get("handoffData") ?? undefined;
      const xml = handoffTwiml({
        ...(handoffDataRaw !== undefined && { handoffDataRaw }),
        ...(frontDeskPhone !== undefined && { frontDeskPhone }),
      });
      res.writeHead(200, { "Content-Type": "text/xml; charset=utf-8" }).end(xml);
      return;
    }

    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" }).end("Not Found");
  };

  const server = createServer((req, res) => {
    void handleRequest(req, res).catch((error) => {
      (options.logger?.error ?? console.error)("[voice:http] unhandled request error", error);
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" }).end("Internal Server Error");
      } else {
        res.end();
      }
    });
  });

  server.on("upgrade", (req, socket, head) => {
    const pathname = new URL(normalizedPath(req.url), "http://localhost").pathname;
    if (pathname !== "/ws/conversation") {
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, req);
    });
  });

  const close = (): Promise<void> =>
    new Promise((resolveClose) => {
      for (const client of wss.clients) {
        client.terminate();
      }
      wss.close(() => {
        if (!server.listening) {
          resolveClose();
          return;
        }
        server.close(() => resolveClose());
      });
    });

  return { server, wss, close };
}

const isMain =
  import.meta.main ??
  (typeof process.argv[1] === "string" && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1]));

if (isMain) {
  const port = Number(process.env.VOICE_PORT || process.env.PORT || 3000);
  const authToken = process.env.TWILIO_AUTH_TOKEN?.trim() || undefined;
  if (!authToken) {
    console.warn("TWILIO_AUTH_TOKEN is not set; X-Twilio-Signature verification is disabled.");
  }
  const { server } = createVoiceServer({
    db: connectDatabase(),
    askLlm: connectLlm(),
    askLlmStream: connectLlmStream(),
    ...(authToken && { authToken }),
    ...(process.env.PUBLIC_URL?.trim() && { publicUrl: process.env.PUBLIC_URL.trim() }),
    ...(process.env.FRONT_DESK_PHONE?.trim() && { frontDeskPhone: process.env.FRONT_DESK_PHONE.trim() }),
  });
  server.listen(port, "0.0.0.0", () => {
    console.log(`Harbor Grand voice server listening on http://0.0.0.0:${port}`);
  });
}
