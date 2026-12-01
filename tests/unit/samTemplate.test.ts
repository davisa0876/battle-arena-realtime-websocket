import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const template = readFileSync(join(root, "template.yaml"), "utf8");

describe("SAM template", () => {
  it("defines a WebSocket API with least-privilege IAM and 7-day logs", () => {
    expect(template).toContain("AWS::Serverless-2016-10-31");
    expect(template).toContain("ProtocolType: WEBSOCKET");
    expect(template).toContain("RetentionInDays: 7");
    expect(template).toContain("ssm:GetParameter");
    expect(template).toContain("execute-api:ManageConnections");
    expect(template).toContain("lambda:InvokeFunction");
    expect(template).toContain("REDIS_URL_PARAMETER_NAME");
    expect(template).not.toMatch(/\$\{ssm:/);
    expect(template).not.toContain("REDIS_URL: redis://");
    expect(template).toContain("PRESENCE_EXPIRY_ZSET_KEY");
    expect(template).toContain("RouteKey: $connect");
    expect(template).toContain("RouteKey: $disconnect");
    expect(template).toContain("RouteKey: $default");
  });

  it("sets IntegrationMethod POST on the WebSocket Lambda proxy integration", () => {
    expect(template).toMatch(
      /RealtimeIntegration:[\s\S]*?IntegrationType: AWS_PROXY[\s\S]*?IntegrationMethod: POST/,
    );
  });

  it("packages the prebuilt production artifact directory only", () => {
    expect(template).toMatch(/CodeUri:\s*\.aws-build\/realtime/);
    expect(template).toContain("Handler: dist/lambda/handler.handler");
    expect(template).not.toMatch(/CodeUri:\s*\.\s*$/m);
  });
});
