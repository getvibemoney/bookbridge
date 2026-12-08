import { DurableObject } from "cloudflare:workers";
import type { AppEnv } from "../env";

export interface SyncPushEvent {
  seq: number;
  entity: string;
  entityId: string;
  bookId?: string | null;
  ts: number;
}

/**
 * Lightweight stateless WebSocket Hibernation push hub per userId.
 * D1 remains the single source of truth; this DO only notifies connected
 * devices immediately so they fetch /api/sync/delta?afterSeq=... without polling.
 */
export class UserSyncDO extends DurableObject<AppEnv> {
  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Upgrade required", { status: 426 });
    }
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.ctx.acceptWebSocket(server);
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== "string") return;
    if (message === "ping") {
      ws.send(JSON.stringify({ type: "pong", ts: Date.now() }));
      return;
    }
    try {
      const parsed = JSON.parse(message) as { type?: string };
      if (parsed?.type === "ping") {
        ws.send(JSON.stringify({ type: "pong", ts: Date.now() }));
      }
    } catch {
      // Ignore malformed client frames.
    }
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    try {
      ws.close(code, reason);
    } catch {
      // Already closed.
    }
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    try {
      ws.close(1011, "socket error");
    } catch {
      // Already closed.
    }
  }

  async notify(event: SyncPushEvent): Promise<void> {
    const payload = JSON.stringify({ type: "sync", ...event });
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(payload);
      } catch {
        try {
          ws.close(1011, "send failed");
        } catch {
          // Ignore closed socket.
        }
      }
    }
  }
}
