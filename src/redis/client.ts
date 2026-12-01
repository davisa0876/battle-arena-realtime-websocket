import { createClient, type RedisClientType } from "redis";

import type { RedisTicketClient } from "../auth/ticketStore.js";

export type RedisHandle = {
  client: RedisClientType;
  ticketClient: RedisTicketClient;
  connect: () => Promise<void>;
  disconnect: () => Promise<void>;
  /** Force-close without waiting for a clean QUIT (failed bootstrap / leak prevention). */
  destroy: () => Promise<void>;
  ping: () => Promise<boolean>;
};

export type RedisHandleOptions = {
  url: string;
  /** Fail the first connect attempt after this many ms (default 5s). */
  connectTimeoutMs?: number;
  /** Max reconnect attempts before giving up (default 20 local / tighter for Lambda). */
  maxReconnectAttempts?: number;
  /**
   * When true, reject commands while disconnected instead of queuing them unboundedly.
   * Required for Lambda so a failed init cannot accumulate a backlog.
   */
  disableOfflineQueue?: boolean;
  /**
   * When true, reject non-TLS URLs (`redis://`). Production Lambda must use `rediss://`.
   * Local Compose keeps `redis://redis:6379`.
   */
  requireTls?: boolean;
  onError?: (error: Error) => void;
};

export class RedisConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RedisConfigError";
  }
}

export function assertRedisUrl(url: string, requireTls: boolean): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new RedisConfigError("REDIS_URL is not a valid URL");
  }
  if (parsed.protocol !== "redis:" && parsed.protocol !== "rediss:") {
    throw new RedisConfigError("REDIS_URL must use redis:// or rediss://");
  }
  if (requireTls && parsed.protocol !== "rediss:") {
    throw new RedisConfigError("REDIS_URL must use rediss:// (TLS) in this environment");
  }
}

export function createRedisHandle(options: RedisHandleOptions): RedisHandle {
  const connectTimeoutMs = options.connectTimeoutMs ?? 5_000;
  const maxReconnectAttempts = options.maxReconnectAttempts ?? 20;
  const requireTls = options.requireTls ?? false;
  const disableOfflineQueue = options.disableOfflineQueue ?? false;

  assertRedisUrl(options.url, requireTls);

  const client: RedisClientType = createClient({
    url: options.url,
    disableOfflineQueue,
    socket: {
      connectTimeout: connectTimeoutMs,
      reconnectStrategy(retries) {
        if (retries > maxReconnectAttempts) {
          return new Error("Redis reconnect limit exceeded");
        }
        return Math.min(retries * 100, 2_000);
      },
    },
  });

  client.on("error", (error: Error) => {
    options.onError?.(error);
  });

  const ticketClient: RedisTicketClient = {
    async getDel(key: string): Promise<string | null> {
      const value = await client.getDel(key);
      if (value === null || value === undefined) {
        return null;
      }
      return typeof value === "string" ? value : String(value);
    },
    isReady(): boolean {
      return client.isReady;
    },
  };

  return {
    client,
    ticketClient,
    async connect() {
      if (!client.isOpen) {
        await client.connect();
      }
    },
    async disconnect() {
      if (client.isOpen) {
        await client.quit();
      }
    },
    async destroy() {
      try {
        client.removeAllListeners();
        if (client.isOpen) {
          await client.disconnect();
        }
      } catch {
        // Best-effort cleanup after a failed bootstrap.
      }
    },
    async ping() {
      if (!client.isReady) {
        return false;
      }
      try {
        const result = await client.ping();
        return result === "PONG";
      } catch {
        return false;
      }
    },
  };
}
