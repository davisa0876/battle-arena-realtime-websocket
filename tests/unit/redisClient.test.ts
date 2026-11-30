import { describe, expect, it } from "vitest";

import { assertRedisUrl, RedisConfigError } from "../../src/redis/client.js";

describe("assertRedisUrl", () => {
  it("accepts redis:// when TLS is not required", () => {
    expect(() => assertRedisUrl("redis://127.0.0.1:6379", false)).not.toThrow();
  });

  it("requires rediss:// when TLS is required", () => {
    expect(() => assertRedisUrl("redis://127.0.0.1:6379", true)).toThrow(RedisConfigError);
    expect(() => assertRedisUrl("rediss://example:6379", true)).not.toThrow();
  });
});
