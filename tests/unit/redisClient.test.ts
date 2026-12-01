import { describe, expect, it } from "vitest";

import { assertRedisUrl, createRedisHandle, RedisConfigError } from "../../src/redis/client.js";

describe("assertRedisUrl", () => {
  it("accepts redis:// when TLS is not required", () => {
    expect(() => assertRedisUrl("redis://127.0.0.1:6379", false)).not.toThrow();
  });

  it("requires rediss:// when TLS is required", () => {
    expect(() => assertRedisUrl("redis://127.0.0.1:6379", true)).toThrow(RedisConfigError);
    expect(() => assertRedisUrl("rediss://example:6379", true)).not.toThrow();
  });
});

describe("createRedisHandle options", () => {
  it("exposes destroy for failed-init cleanup", () => {
    const handle = createRedisHandle({
      url: "redis://127.0.0.1:6379",
      disableOfflineQueue: true,
      maxReconnectAttempts: 0,
    });
    expect(typeof handle.destroy).toBe("function");
  });
});
