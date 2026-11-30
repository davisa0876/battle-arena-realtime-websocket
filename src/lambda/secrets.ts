import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";

/**
 * Resolve REDIS_URL for the Lambda adapter.
 *
 * Local Compose / emulator: REDIS_URL is already in the environment.
 * AWS: REDIS_URL is unset; REDIS_URL_PARAMETER_NAME names a SecureString in Parameter Store.
 * The resolved value is cached for the lifetime of the execution environment (cold start only).
 */

export type RedisUrlResolver = {
  resolve: () => Promise<string>;
};

export class RedisSecretError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RedisSecretError";
  }
}

function isNonEmpty(value: string | undefined): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function createRedisUrlResolver(options: {
  env?: NodeJS.ProcessEnv;
  /** Injected for tests; production creates an SSM client lazily. */
  getParameter?: (name: string) => Promise<string>;
  region?: string;
}): RedisUrlResolver {
  const env = options.env ?? process.env;
  let cached: string | undefined;

  const fetchFromSsm =
    options.getParameter ??
    (async (name: string): Promise<string> => {
      const client = new SSMClient({
        region: options.region ?? env.AWS_REGION ?? "us-east-1",
      });
      const result = await client.send(
        new GetParameterCommand({ Name: name, WithDecryption: true }),
      );
      const value = result.Parameter?.Value;
      if (!isNonEmpty(value)) {
        throw new RedisSecretError(`SSM parameter ${name} is empty`);
      }
      return value.trim();
    });

  return {
    async resolve() {
      if (cached !== undefined) {
        return cached;
      }

      if (isNonEmpty(env.REDIS_URL)) {
        cached = env.REDIS_URL.trim();
        return cached;
      }

      const parameterName = env.REDIS_URL_PARAMETER_NAME?.trim();
      if (!isNonEmpty(parameterName)) {
        throw new RedisSecretError(
          "REDIS_URL is required (or REDIS_URL_PARAMETER_NAME for Parameter Store)",
        );
      }

      cached = await fetchFromSsm(parameterName);
      return cached;
    },
  };
}
