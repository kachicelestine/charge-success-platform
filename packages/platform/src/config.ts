/**
 * Typed configuration from environment variables. Reads everything, then fails fast listing
 * every problem at once, so a misconfigured container dies at boot with one clear message.
 */
export class ConfigError extends Error {
  override readonly name = 'ConfigError';
}

export const readConfig = <T>(build: (env: EnvReader) => T, source: NodeJS.ProcessEnv = process.env): T => {
  const problems: string[] = [];
  const reader = envReader(source, problems);
  const config = build(reader);
  if (problems.length > 0) throw new ConfigError(`Invalid configuration:\n  - ${problems.join('\n  - ')}`);
  return config;
};

export type EnvReader = ReturnType<typeof envReader>;

const envReader = (source: NodeJS.ProcessEnv, problems: string[]) => {
  const raw = (name: string): string | undefined => {
    const v = source[name];
    return v === undefined || v === '' ? undefined : v;
  };
  return {
    str(name: string, fallback?: string): string {
      const v = raw(name) ?? fallback;
      if (v === undefined) problems.push(`${name} is required`);
      return v ?? '';
    },
    int(name: string, fallback?: number): number {
      const v = raw(name);
      if (v === undefined) {
        if (fallback === undefined) problems.push(`${name} is required`);
        return fallback ?? 0;
      }
      const n = Number(v);
      if (!Number.isInteger(n)) problems.push(`${name} must be an integer, got "${v}"`);
      return n;
    },
    bool(name: string, fallback: boolean): boolean {
      const v = raw(name);
      if (v === undefined) return fallback;
      if (v !== 'true' && v !== 'false') problems.push(`${name} must be true or false, got "${v}"`);
      return v === 'true';
    },
    list(name: string, fallback?: string): string[] {
      return this.str(name, fallback)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    },
    /** A variable no longer read: set, it is a problem naming its replacement, never silently ignored. */
    retired(name: string, instead: string): void {
      if (raw(name) !== undefined) problems.push(`${name} is no longer read; set ${instead} instead`);
    },
    secret(name: string, minLength: number): string {
      const v = raw(name);
      if (v === undefined) problems.push(`${name} is required (secret)`);
      else if (v.length < minLength) problems.push(`${name} must be at least ${minLength} characters`);
      return v ?? '';
    },
  };
};
