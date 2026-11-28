export interface HeaderRule {
  source: string;
  headers: { key: string; value: string }[];
}

export function contentSecurityPolicy(options: {
  isDev: boolean;
  selfHostConnectSrc: string[];
  selfHostMediaSrc: string[];
}): string;

export function securityHeaderRules(csp: string, options?: { selfHost?: boolean }): HeaderRule[];

/** The header rules a build ships, from `process.env` alone. */
export function securityHeadersFromEnv(env: Record<string, string | undefined>): HeaderRule[];
