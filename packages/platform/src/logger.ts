import { pino } from 'pino';

/** Structured JSON logs. Token-like fields are redacted at the source. */
export const createLogger = (service: string, level = process.env['LOG_LEVEL'] ?? 'info') =>
  pino({
    level,
    base: { service },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: {
      paths: ['*.idTag', '*.idToken', '*.password', '*.authorization', '*.pepper'],
      censor: '[redacted]',
    },
    formatters: { level: (label) => ({ level: label }) },
  });
export type Logger = ReturnType<typeof createLogger>;
