import type { SsoConfig } from "./sso.ts";

export type Config = {
  dataDir: string;
  publicUrl: string;
  keys: Map<string, string>;
  adminKey?: string;
  extraOrigins: string[];
  maxBytes: number;
  sso?: Partial<SsoConfig>;
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const keys = new Map<string, string>();
  for (const [name, value] of Object.entries(env)) {
    const m = /^API_KEY_([A-Z0-9_]+)$/.exec(name);
    if (m && m[1] && value && m[1] !== "ADMIN") keys.set(m[1].toLowerCase(), value);
  }
  return {
    dataDir: env.DATA_DIR ?? "./data",
    publicUrl: (env.PUBLIC_URL ?? "http://localhost:3000").replace(/\/$/, ""),
    keys,
    adminKey: env.ADMIN_KEY || env.API_KEY_ADMIN || undefined,
    extraOrigins: (env.CORS_ORIGINS ?? "").split(",").map((s) => s.trim()).filter(Boolean),
    maxBytes: 10 * 1024 * 1024,
    sso: {
      issuer: env.SSO_ISSUER?.trim().replace(/\/$/, "") || undefined,
      clientId: env.SSO_CLIENT_ID?.trim() || undefined,
      clientSecret: env.SSO_CLIENT_SECRET || undefined,
      redirectUri: env.SSO_REDIRECT_URI?.trim() || undefined,
    },
  };
}
