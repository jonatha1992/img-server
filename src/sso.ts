export type SsoConfig = { issuer: string; clientId: string; clientSecret: string; redirectUri?: string };
export type SsoLog = { warn: (msg: string) => void };

const TIMEOUT_MS = 5000;

export class SsoRejected extends Error {
  readonly status: 401 | 403 | 503;
  constructor(status: 401 | 403 | 503) {
    super(`SSO rechazó el login (${status})`);
    this.status = status;
  }
}

type Reply = { status: number; body: unknown };

// Cliente server-to-server del SSO de Control Apps. Devuelve null ante caída de red o timeout;
// un 401/403 explícito o un 200 malformado nunca se confunde con una caída.
export class ControlAppsSso {
  private readonly cfg: SsoConfig;
  private readonly log: SsoLog;
  private readonly fetchFn: typeof fetch;

  constructor(cfg: SsoConfig, log: SsoLog, fetchFn: typeof fetch = fetch) {
    this.cfg = cfg;
    this.log = log;
    this.fetchFn = fetchFn;
  }

  private async post(endpoint: string, fields: Record<string, string>): Promise<Reply | null> {
    let text: string;
    let status: number;
    try {
      // La señal cubre conexión, cabeceras y lectura del cuerpo: es el tope total.
      const signal = AbortSignal.timeout(TIMEOUT_MS);
      const res = await this.fetchFn(`${this.cfg.issuer}/sso/${endpoint}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ client_id: this.cfg.clientId, client_secret: this.cfg.clientSecret, ...fields }),
        signal,
      });
      status = res.status;
      text = await res.text();
    } catch (err) {
      this.log.warn(`SSO ${endpoint}: proveedor sin respuesta (${err instanceof Error ? err.name : "error"})`);
      return null;
    }
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      body = undefined;
    }
    return { status, body };
  }

  async login(email: string, password: string): Promise<{ sessionId: string } | null> {
    const reply = await this.post("password", { email: email.trim().toLowerCase(), password });
    if (!reply) return null;
    if (reply.status === 401 || reply.status === 403) throw new SsoRejected(reply.status);
    const body = reply.body as { session_id?: unknown } | null | undefined;
    if (reply.status === 200 && typeof body?.session_id === "string" && body.session_id) {
      return { sessionId: body.session_id };
    }
    this.log.warn(`SSO password: respuesta inválida (estado ${reply.status})`);
    throw new SsoRejected(503);
  }

  authorizeUrl(state: string): string | undefined {
    if (!this.cfg.redirectUri) return undefined;
    const q = new URLSearchParams({ client_id: this.cfg.clientId, redirect_uri: this.cfg.redirectUri, state, response_type: "code" });
    return `${this.cfg.issuer}/sso/authorize?${q}`;
  }

  // Canjea el code del redirect. null = proveedor caído o sin redirect_uri; SsoRejected = code inválido o respuesta malformada.
  async exchangeCode(code: string): Promise<{ sessionId: string } | null> {
    if (!this.cfg.redirectUri) return null;
    const reply = await this.post("token", { grant_type: "authorization_code", code, redirect_uri: this.cfg.redirectUri });
    if (!reply) return null;
    const body = reply.body as { session_id?: unknown } | null | undefined;
    if (reply.status === 200 && typeof body?.session_id === "string" && body.session_id) return { sessionId: body.session_id };
    this.log.warn(`SSO token: respuesta inválida (estado ${reply.status})`);
    throw new SsoRejected(reply.status === 403 ? 403 : 401);
  }

  // true/false si el proveedor lo afirma; null ante cualquier otra cosa (se conserva la sesión).
  async introspect(sessionId: string): Promise<boolean | null> {
    const reply = await this.post("introspect", { session_id: sessionId });
    if (!reply) return null;
    const body = reply.body as { active?: unknown } | null | undefined;
    if (reply.status === 200 && typeof body?.active === "boolean") return body.active;
    this.log.warn(`SSO introspect: respuesta inválida (estado ${reply.status})`);
    return null;
  }

  async logout(sessionId: string): Promise<void> {
    const reply = await this.post("logout", { session_id: sessionId });
    if (reply && reply.status !== 200) this.log.warn(`SSO logout: estado inesperado ${reply.status}`);
  }
}

export function ssoFromConfig(cfg: Partial<SsoConfig>, log: SsoLog, fetchFn?: typeof fetch): ControlAppsSso | undefined {
  if (!cfg.issuer || !cfg.clientId || !cfg.clientSecret) {
    if (cfg.issuer || cfg.clientId || cfg.clientSecret) log.warn("SSO: configuración incompleta, se usa solo el login local");
    return undefined;
  }
  return new ControlAppsSso({ issuer: cfg.issuer, clientId: cfg.clientId, clientSecret: cfg.clientSecret, redirectUri: cfg.redirectUri }, log, fetchFn);
}
