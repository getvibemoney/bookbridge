// Platform-agnostic RealtimeAdapter port & Cloudflare Durable Object implementation.
// Can be backed by Durable Objects (Cloudflare) or in-memory/Redis WebSocket hub (VPS).

import type { SyncPushEvent, UserSyncDO } from "../do/user-sync";

export interface RealtimeAdapter {
  handleWebSocketUpgrade(userId: string, request: Request): Promise<Response>;
  notifyUser(userId: string, event: SyncPushEvent): Promise<void>;
}

export function createDurableObjectRealtimeAdapter(
  ns: DurableObjectNamespace<UserSyncDO>,
): RealtimeAdapter {
  return {
    handleWebSocketUpgrade(userId: string, request: Request): Promise<Response> {
      return ns.getByName(userId).fetch(request);
    },
    async notifyUser(userId: string, event: SyncPushEvent): Promise<void> {
      await ns.getByName(userId).notify(event);
    },
  };
}
