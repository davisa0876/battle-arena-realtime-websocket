# Serverless deployment definition (AWS SAM + Node.js 22)

Status: **CP-04 production readiness implemented; never deployed.** Plan: `battle-arena-infra/docs/aws/AWS_DEPLOYMENT_CHECKPOINT.md`.

## Decision D2

- Compose keeps the **Lambda adapter + Gateway Emulator** as the single default Docker environment.
- The persistent WebSocket server (`src/index.ts`, repository `Dockerfile`) remains for standalone execution and tests.
- No parallel Docker environments.
- Laravel remains authoritative for all business logic; this function is transport only.

## Files

| File | Purpose |
|---|---|
| `template.yaml` | WebSocket API, realtime Lambda, role, 7-day log group |
| `samconfig.toml` | region (`us-east-1`); no secrets |
| `src/lambda/secrets.ts` | async Parameter Store SecureString load (cached per execution environment) |
| `src/lambda/handler.ts` | cold-start bootstrap; rejects missing Redis configuration |

## Function

| Function | Runtime | Timeout | Secret | AWS permissions |
|---|---|---|---|---|
| `realtime` | `nodejs22.x` | 29 s | realtime Redis URL via `REDIS_URL_PARAMETER_NAME` | own log group, `ssm:GetParameter` on that one parameter, `execute-api:ManageConnections` on this API, `lambda:InvokeFunction` on itself (connection.ready) |

- No Redis Pub/Sub subscriber in production. Laravel invokes the function asynchronously (`PVP_REALTIME_DRIVER=lambda`).
- Log group retention is 7 days. API Gateway access logs are off (query-string tickets must never be logged).
- Secrets are loaded at cold start with the AWS SDK (`GetParameter` + decrypt). Never `${ssm:…}` at deploy time.
- Production requires `rediss://` (TLS). Local Compose keeps `redis://redis:6379` and sets `REDIS_URL` directly (no SSM).

## Parameters supplied at deploy time

| Parameter | Meaning |
|---|---|
| `RedisRealtimeUrlParameterName` | SSM SecureString **name** for the realtime Redis URL |
| `AllowedOrigins` | Comma-separated `https://…` browser origins |
| `AllowMissingOrigin` | `true` (default) for native clients without Origin |

## Build and validate (no AWS credentials needed)

```bash
npm ci
npm run build
sam validate --lint
```

Deployment (`sam deploy`) waits for checkpoint CP-07.

## Local compatibility

- Compose (`battle-arena-infra`): Lambda container image + gateway emulator; `REDIS_URL` in the environment.
- Standalone persistent server: `npm run dev` / repository `Dockerfile`; Pub/Sub notifications still work locally only.

## Still later

Redis ACL application (CP-05), production artifact size CI (CP-06), deploy/CI (CP-07).
