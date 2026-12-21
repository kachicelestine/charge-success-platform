import { readConfig } from '@csp/platform';

export const loadConfig = (env: NodeJS.ProcessEnv = process.env) =>
  readConfig(
    (e) => ({
      port: e.int('GATEWAY_PORT', 9000),
      opsPort: e.int('OPS_PORT', 9464),
      pathPrefix: e.str('GATEWAY_PATH_PREFIX', '/ocpp'),
      upstreamUrl: e.str('UPSTREAM_URL'),
      kafkaBrokers: e.list('KAFKA_BROKERS'),
      topic: e.str('MIRROR_TOPIC', 'ocpp.frames.v1'),
      wal: {
        dir: e.str('WAL_DIR', '/var/lib/csp/wal'),
        maxBytes: e.int('WAL_MAX_BYTES', 1024 * 1024 * 1024),
        segmentBytes: e.int('WAL_SEGMENT_BYTES', 64 * 1024 * 1024),
        groupCommitMs: e.int('WAL_GROUP_COMMIT_MS', 5),
      },
      drainMs: e.int('DRAIN_MS', 20_000),
    }),
    env,
  );
export type GatewayConfig = ReturnType<typeof loadConfig>;
