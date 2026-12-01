# Serverless deployment definition (AWS SAM + Node.js 22)

Status: **CP-06 artifact validation complete (zip packaging). CP-07 workflows prepared; never deployed.** Plan: `battle-arena-infra/docs/aws/AWS_DEPLOYMENT_CHECKPOINT.md`. Owner checklist: `battle-arena-infra/docs/aws/OWNER_MANUAL_AWS_CHECKLIST.md`.

## Decision D2

- Compose keeps the **Lambda adapter + Gateway Emulator** as the single default Docker environment.
- The persistent WebSocket server remains for standalone execution and tests.
- No parallel Docker environments. Laravel stays authoritative.

## Decision D5

**Zip packaging** via `scripts/build-lambda.sh` → `.aws-build/realtime` (`CodeUri`). Production `npm ci --omit=dev` + `dist/`. Measured (2026-12-01): **23 MB** unzipped, **6 MB** zip.

## Files

| File | Purpose |
|---|---|
| `template.yaml` | WebSocket API, realtime Lambda, role, 7-day log group |
| `samconfig.toml` | region (`us-east-1`); no secrets |
| `scripts/build-lambda.sh` | production package + size budgets |
| `.github/workflows/ci.yml` | includes `lambda-artifact` job |
| `.github/workflows/deploy-aws.yml` | manual OIDC `sam deploy` from `main` |
| `src/lambda/secrets.ts` | async SSM SecureString load |
| `src/lambda/handler.ts` | cold-start bootstrap |

## Function

| Function | Runtime | Timeout | Secret | Permissions |
|---|---|---|---|---|
| `realtime` | `nodejs22.x` | 29 s | realtime Redis URL via parameter name | logs, SSM GetParameter, ManageConnections, self-invoke |

## Build and validate

```bash
bash scripts/build-lambda.sh
sam validate --lint
```

Budgets (defaults): unzipped ≤ 80 MB, zip ≤ 40 MB.

## Deploy (CP-07 — owner)

1. Create OIDC role + set `AWS_REALTIME_DEPLOY_ROLE_ARN` and `AWS_REALTIME_SAM_PARAMETER_OVERRIDES`.
2. Deploy **before** API so `WebSocketUri` / function name can be passed into the API stack.
