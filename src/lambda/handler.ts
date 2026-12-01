import { createRoomGrantStore } from "../auth/roomGrantStore.js";
import { createTicketStore } from "../auth/ticketStore.js";
import { createLogger } from "../observability/logger.js";
import { createOnlinePresenceStore } from "../presence/onlineStore.js";
import { ErrorCode } from "../protocol/schemas.js";
import { createRedisHandle, type RedisHandle } from "../redis/client.js";
import { loadLambdaConfig, type LambdaConfig } from "./config.js";
import {
  createRealtimeLambdaCore,
  isApiGatewayWebSocketEvent,
  type RealtimeLambdaCore,
} from "./core.js";
import { createRedisConnectionRegistry } from "./registry.js";
import { createRedisUrlResolver } from "./secrets.js";
import { createAsyncInvoker, createManagementApiPoster } from "./transport.js";

/**
 * AWS Lambda entry point for API Gateway WebSocket routes ($connect, $disconnect, $default),
 * the deferred connection.ready delivery, and Laravel-initiated notification fan-out.
 *
 * Module scope is reused across warm invocations of one execution environment only.
 * Nothing here is shared between environments; all shared state lives in Redis.
 *
 * REDIS_URL is resolved asynchronously (env or SSM SecureString) and cached here.
 *
 * Init budget (must stay below the 29s function / API Gateway limit with margin):
 * SSM ≤ 3s + Redis connect ≤ 3s + ready wait ≤ 2s ≈ 8s worst case on a cold start.
 */

/** Hard ceiling for Parameter Store GetParameter during cold start. */
export const SSM_RESOLVE_TIMEOUT_MS = 3_000;
/** First TCP/TLS connect attempt. */
export const REDIS_CONNECT_TIMEOUT_MS = 3_000;
/** Wait for a thawed environment's reconnect after connect already succeeded once. */
export const REDIS_READY_TIMEOUT_MS = 2_000;
/** No automatic reconnect storm during Lambda init; warm path still uses a small budget. */
export const REDIS_MAX_RECONNECT_ATTEMPTS = 2;

type BootState = {
  config: LambdaConfig;
  redis: RedisHandle;
  core: RealtimeLambdaCore;
};

let boot: Promise<BootState> | null = null;
const logger = createLogger({ level: process.env.LOG_LEVEL ?? "info" });

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

async function ensureRedisReady(handle: RedisHandle, timeoutMs: number): Promise<void> {
  if (!handle.client.isOpen) {
    await withTimeout(handle.connect(), timeoutMs, "redis connect");
    return;
  }
  if (handle.client.isReady) {
    return;
  }
  // A thawed environment may hold a socket that died while frozen; wait for reconnect.
  await withTimeout(
    new Promise<void>((resolve, reject) => {
      const onReady = (): void => {
        handle.client.off("error", onError);
        resolve();
      };
      const onError = (error: Error): void => {
        handle.client.off("ready", onReady);
        reject(error);
      };
      handle.client.once("ready", onReady);
      handle.client.once("error", onError);
    }),
    timeoutMs,
    "redis ready",
  );
}

async function bootstrap(): Promise<BootState> {
  // Resolve the Redis URL before loadLambdaConfig so missing production secrets fail closed
  // instead of falling back to the persistent-server localhost default.
  const redisUrl = await withTimeout(
    createRedisUrlResolver({ env: process.env }).resolve(),
    SSM_RESOLVE_TIMEOUT_MS,
    "redis url resolve",
  );
  process.env.REDIS_URL = redisUrl;

  const config = loadLambdaConfig();
  const requireTls = config.NODE_ENV === "production" && !process.env.LAMBDA_ENDPOINT;

  const redis = createRedisHandle({
    url: config.REDIS_URL,
    connectTimeoutMs: REDIS_CONNECT_TIMEOUT_MS,
    maxReconnectAttempts: REDIS_MAX_RECONNECT_ATTEMPTS,
    disableOfflineQueue: true,
    requireTls,
    onError: (error) => logger.warn({ err: error.message }, "redis client error"),
  });

  try {
    await ensureRedisReady(redis, REDIS_READY_TIMEOUT_MS);
  } catch (error) {
    await redis.destroy();
    throw error;
  }

  const core = createRealtimeLambdaCore({
    settings: {
      allowedOrigins: config.WS_ALLOWED_ORIGINS,
      allowMissingOrigin: config.WS_ALLOW_MISSING_ORIGIN,
      heartbeatIntervalMs: config.WS_HEARTBEAT_INTERVAL_MS,
      maxPayloadBytes: config.WS_MAX_PAYLOAD_BYTES,
      maxRoomsPerConnection: config.WS_MAX_ROOMS_PER_CONNECTION,
      maxConnections: config.WS_MAX_CONNECTIONS,
      maxConnectionsPerUser: config.WS_MAX_CONNECTIONS_PER_USER,
      maxConnectionsPerIp: config.WS_MAX_CONNECTIONS_PER_IP,
      readyDeliveryAttempts: config.WS_READY_DELIVERY_ATTEMPTS,
      readyDeliveryBaseDelayMs: config.WS_READY_DELIVERY_BASE_DELAY_MS,
    },
    logger: createLogger({ level: config.LOG_LEVEL }),
    registry: createRedisConnectionRegistry({
      redis: redis.client,
      prefix: config.WS_REGISTRY_PREFIX,
      ttlSeconds: config.WS_REGISTRY_TTL_SECONDS,
    }),
    tickets: createTicketStore({
      redis: redis.ticketClient,
      keyPrefix: config.WS_TICKET_REDIS_PREFIX,
    }),
    grants: createRoomGrantStore({
      redis: redis.ticketClient,
      keyPrefix: config.WS_ROOM_GRANT_REDIS_PREFIX,
    }),
    presence: createOnlinePresenceStore({
      redis: redis.client,
      onlineSetKey: config.PRESENCE_ONLINE_SET_KEY,
      connHashKey: config.PRESENCE_CONN_HASH_KEY,
      expiryZSetKey: config.PRESENCE_EXPIRY_ZSET_KEY,
      ttlSeconds: config.PRESENCE_TTL_SECONDS,
      logger: createLogger({ level: config.LOG_LEVEL }),
    }),
    poster: createManagementApiPoster({
      endpoint: config.WS_MANAGEMENT_ENDPOINT,
      region: config.AWS_REGION,
    }),
    invokeReady: createAsyncInvoker({
      functionName: config.readyFunctionName,
      region: config.AWS_REGION,
      endpoint: config.LAMBDA_ENDPOINT,
    }),
  });

  return { config, redis, core };
}

async function getCore(): Promise<RealtimeLambdaCore> {
  if (!boot) {
    boot = bootstrap().catch((error: unknown) => {
      // Allow the next invocation to retry initialisation after a transient failure.
      boot = null;
      throw error;
    });
  }
  const state = await boot;
  await ensureRedisReady(state.redis, REDIS_READY_TIMEOUT_MS);
  return state.core;
}

export const handler = async (event: unknown): Promise<unknown> => {
  let instance: RealtimeLambdaCore;
  try {
    instance = await getCore();
  } catch (error) {
    logger.error({ err: error instanceof Error ? error.message : String(error) }, "init failed");
    if (isApiGatewayWebSocketEvent(event) && event.requestContext.eventType === "CONNECT") {
      // Fail closed: no ticket redemption without Redis.
      return {
        statusCode: 503,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ error: ErrorCode.REDIS_UNAVAILABLE }),
      };
    }
    throw error;
  }
  return instance.dispatch(event);
};
