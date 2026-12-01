import { describe, expect, it, vi } from "vitest";

import { createRedisUrlResolver, RedisSecretError } from "../../src/lambda/secrets.js";

describe("createRedisUrlResolver", () => {
  it("returns REDIS_URL from the environment and caches it", async () => {
    const getParameter = vi.fn();
    const resolver = createRedisUrlResolver({
      env: { REDIS_URL: "rediss://user:token@example:6379" },
      getParameter,
    });
    await expect(resolver.resolve()).resolves.toBe("rediss://user:token@example:6379");
    await expect(resolver.resolve()).resolves.toBe("rediss://user:token@example:6379");
    expect(getParameter).not.toHaveBeenCalled();
  });

  it("loads and caches a SecureString from Parameter Store", async () => {
    const getParameter = vi.fn().mockResolvedValue("rediss://cached.example:6379");
    const resolver = createRedisUrlResolver({
      env: { REDIS_URL_PARAMETER_NAME: "/battle-arena/redis/realtime/url" },
      getParameter,
    });
    await expect(resolver.resolve()).resolves.toBe("rediss://cached.example:6379");
    await expect(resolver.resolve()).resolves.toBe("rediss://cached.example:6379");
    expect(getParameter).toHaveBeenCalledTimes(1);
    expect(getParameter).toHaveBeenCalledWith("/battle-arena/redis/realtime/url");
  });

  it("rejects missing production configuration instead of localhost", async () => {
    const resolver = createRedisUrlResolver({ env: {}, getParameter: vi.fn() });
    await expect(resolver.resolve()).rejects.toBeInstanceOf(RedisSecretError);
  });
});
