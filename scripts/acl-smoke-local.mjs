#!/usr/bin/env node
/**
 * Prefer the shell smoke against Compose Redis:
 *   docker cp scripts/acl-smoke-local.sh battle-arena-infra-redis-1:/tmp/acl-smoke.sh
 *   docker compose -f ../battle-arena-infra/compose.yaml exec -T redis sh /tmp/acl-smoke.sh
 *
 * Inventory: docs/REDIS_ACL_CP04.md
 */
console.error(
  "Use scripts/acl-smoke-local.sh via docker compose exec redis (see docs/REDIS_ACL_CP04.md).",
);
process.exit(2);
