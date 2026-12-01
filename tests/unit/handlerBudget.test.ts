import { describe, expect, it } from "vitest";

import {
  REDIS_CONNECT_TIMEOUT_MS,
  REDIS_MAX_RECONNECT_ATTEMPTS,
  REDIS_READY_TIMEOUT_MS,
  SSM_RESOLVE_TIMEOUT_MS,
} from "../../src/lambda/handler.js";

describe("Lambda Redis init budget", () => {
  it("keeps SSM + connect + ready well below the 29s function timeout", () => {
    const worstCase =
      SSM_RESOLVE_TIMEOUT_MS + REDIS_CONNECT_TIMEOUT_MS + REDIS_READY_TIMEOUT_MS;
    expect(worstCase).toBeLessThanOrEqual(10_000);
    expect(REDIS_MAX_RECONNECT_ATTEMPTS).toBeLessThanOrEqual(3);
  });
});
