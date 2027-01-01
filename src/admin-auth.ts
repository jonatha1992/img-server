import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Config } from "./config.ts";
import { type ControlAppsSso, SsoRejected } from "./sso.ts";
import type { Storage } from "./storage.ts";

const COOKIE = "img_admin";
const STATE_COOKIE = "img_sso_state";
const STATE_TTL_S = 600;
const GENERIC_ERROR = "No se pudo iniciar sesión.";
const SESSION_TTL_MS = 12 * 3600 * 1000;
const MAX_SESSIONS = 200;
const LOGIN_MAX = 20;
const LOGIN_WINDOW_MS = 60 * 1000;

type Session = {
  id: string;
  csrf: string;
  scope: "all" | string;
  ssoSessionId?: string;
  expiresAt: number;
  check?: Promise<boolean | null>;
};

export type AdminAuthDeps = { sso?: ControlAppsSso; now?: () => number; fetchFn?: typeof fetch };

const digest = (s: string) => createHash("sha256").update(s).digest();
const safeEqual = (a: string, b: string) => timingSafeEqual(digest(a), digest(b));

function readCookie(req: FastifyRequest, name = COOKIE): string | undefined {
  const item = (req.headers.cookie ?? "").split(";").map((p) => p.trim()).find((p) => p.startsWith(`${name}=`));
  return item?.slice(name.length + 1);
}

const text = (v: unknown, max: number): v is string => typeof v === "string" && v.length > 0 && v.length <= max;

// Login humano del dashboard: SSO de Control Apps con respaldo local (claves) solo si el SSO no está
// disponible. La API con token (/v1, /:project/image) no se toca: el dashboard la usa vía /admin/s.
export function registerAdminAuth(app: FastifyInstance, config: Config, storage: Storage, deps: AdminAuthDeps = {}) {
  const now = deps.now ?? Date.now;
  const sessions = new Map<string, Session>();
  const attempts = new Map<string, { count: number; resetAt: number }>();
  const secure = config.publicUrl.startsWith("https://");

  const cookieHeader = (value: string, maxAgeS: number) =>
    `${COOKIE}=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAgeS}${secure ? "; Secure" : ""}`;

  function allowAttempt(ip: string): boolean {
    const t = now();
    if (attempts.size > 500) for (const [k, v] of attempts) if (v.resetAt <= t) attempts.delete(k);
    const cur = attempts.get(ip);
    if (!cur || cur.resetAt <= t) {
      attempts.set(ip, { count: 1, resetAt: t + LOGIN_WINDOW_MS });
      return true;
    }
    cur.count += 1;
    return cur.count <= LOGIN_MAX;
  }

  function create(scope: string, ssoSessionId?: string): Session {
    const t = now();
    for (const [id, s] of sessions) if (s.expiresAt <= t) sessions.delete(id);
    while (sessions.size >= MAX_SESSIONS) sessions.delete(sessions.keys().next().value as string);
    const session: Session = {
      id: randomBytes(32).toString("hex"), csrf: randomBytes(16).toString("hex"),
      scope, ssoSessionId, expiresAt: t + SESSION_TTL_MS,
    };
    sessions.set(session.id, session);
    return session;
  }

  function localScope(password: string): string | undefined {
    if (config.adminKey && safeEqual(config.adminKey, password)) return "all";
    for (const [project, key] of config.keys) if (safeEqual(key, password)) return project;
    return undefined;
  }

  async function introspect(s: Session): Promise<boolean | null> {
    const active = await deps.sso?.introspect(s.ssoSessionId as string);
    if (active === false) sessions.delete(s.id);
    return active ?? null;
  }

  async function authenticate(req: FastifyRequest, reply: FastifyReply): Promise<Session | undefined> {
    const id = readCookie(req);
    const s = id ? sessions.get(id) : undefined;
    if (!s || s.expiresAt <= now()) {
      if (s) sessions.delete(s.id);
      reply.code(401).send({ error: "sesión inválida" });
      return undefined;
    }
    if (req.method !== "GET" && (typeof req.headers["x-csrf-token"] !== "string" || !safeEqual(s.csrf, req.headers["x-csrf-token"]))) {
      reply.code(403).send({ error: "csrf inválido" });
      return undefined;
    }
    if (s.ssoSessionId) {
      s.check ??= introspect(s).finally(() => { s.check = undefined; });
      const active = await s.check;
      if (active === false) {
        sessions.delete(s.id);
        reply.code(401).send({ error: "sesión revocada" });
        return undefined;
      }
      if (active === null) {
        reply.code(503).send({ error: "no se pudo verificar el acceso, probá de nuevo" });
        return undefined;
      }
    }
    return s;
  }

  const view = (s: Session) => ({ csrf: s.csrf, projects: s.scope === "all" ? [...config.keys.keys()] : [s.scope] });

  app.post("/admin/login", async (req, reply) => {
    const body = (req.body ?? {}) as { usuario?: unknown; password?: unknown };
    if (!text(body.usuario, 254) || !text(body.password, 200)) return reply.code(400).send({ error: "faltan usuario y clave" });
    if (!allowAttempt(req.ip)) return reply.header("Retry-After", "60").code(429).send({ error: "demasiados intentos" });

    let scope: string | undefined;
    let ssoSessionId: string | undefined;
    if (deps.sso) {
      try {
        const grant = await deps.sso.login(body.usuario, body.password);
        if (grant) {
          scope = "all";
          ssoSessionId = grant.sessionId;
        } else {
          app.log.warn("login: SSO caído, se usa el login local");
          scope = localScope(body.password);
        }
      } catch (err) {
        if (!(err instanceof SsoRejected)) throw err;
        const error = err.status === 403 ? "sin acceso a esta app" : err.status === 401 ? "usuario o clave incorrectos" : "No se pudo iniciar sesión.";
        return reply.code(err.status).send({ error });
      }
    } else {
      scope = localScope(body.password);
    }
    if (!scope) return reply.code(401).send({ error: "usuario o clave incorrectos" });

    const session = create(scope, ssoSessionId);
    return reply.header("Set-Cookie", cookieHeader(session.id, SESSION_TTL_MS / 1000)).send(view(session));
  });

  const stateCookie = (value: string, maxAgeS: number) =>
    `${STATE_COOKIE}=${value}; HttpOnly; SameSite=Lax; Path=/admin/sso; Max-Age=${maxAgeS}${secure ? "; Secure" : ""}`;

  // Ingreso directo desde el panel central: redirect con state + code. Crea la misma sesión que /admin/login.
  app.get("/admin/sso/inicio", async (_req, reply) => {
    const state = randomBytes(24).toString("hex");
    const url = deps.sso?.authorizeUrl(state);
    if (!url) return reply.redirect("/admin");
    return reply.header("Set-Cookie", stateCookie(state, STATE_TTL_S)).header("Cache-Control", "no-store").redirect(url);
  });

  app.get("/admin/sso/callback", async (req, reply) => {
    const { code, state } = req.query as { code?: unknown; state?: unknown };
    const expected = readCookie(req, STATE_COOKIE);
    const fail = () => reply.header("Set-Cookie", stateCookie("", 0)).header("Cache-Control", "no-store").code(400).type("text/html; charset=utf-8")
      .send(`<!doctype html><meta charset="utf-8"><title>Imágenes</title><p>${GENERIC_ERROR} <a href="/admin">Volver</a></p>`);
    if (!deps.sso || !expected || !text(state, 200) || !text(code, 500) || !safeEqual(expected, state)) return fail();
    let grant: { sessionId: string } | null;
    try {
      grant = await deps.sso.exchangeCode(code);
    } catch (err) {
      if (err instanceof SsoRejected) return fail();
      throw err;
    }
    if (!grant) return fail();
    const session = create("all", grant.sessionId);
    return reply
      .header("Set-Cookie", [cookieHeader(session.id, SESSION_TTL_MS / 1000), stateCookie("", 0)])
      .header("Cache-Control", "no-store")
      .redirect("/admin");
  });

  app.get("/admin/session", async (req, reply) => {
    if (!readCookie(req)) return { csrf: null, projects: [] };
    const s = await authenticate(req, reply);
    return s ? view(s) : undefined;
  });

  app.post("/admin/logout", async (req, reply) => {
    const id = readCookie(req);
    const s = id ? sessions.get(id) : undefined;
    if (!s || s.expiresAt <= now()) {
      if (s) sessions.delete(s.id);
      return reply.code(401).send({ error: "sesión inválida" });
    }
    if (typeof req.headers["x-csrf-token"] !== "string" || !safeEqual(s.csrf, req.headers["x-csrf-token"])) {
      return reply.code(403).send({ error: "csrf inválido" });
    }
    sessions.delete(s.id);
    if (s.ssoSessionId) {
      try { await deps.sso?.logout(s.ssoSessionId); }
      catch (err) { app.log.warn(`logout SSO falló: ${err instanceof Error ? err.message : "error"}`); }
    }
    return reply.header("Set-Cookie", cookieHeader("", 0)).send({ ok: true });
  });

  app.get("/admin/s/stats", async (req, reply) => {
    const s = await authenticate(req, reply);
    if (!s) return;
    const projects = view(s).projects;
    return { ...(await storage.stats(projects)), projects };
  });

  // Reenvía las llamadas del panel a la API con token inyectando la clave del proyecto en el servidor.
  app.route({
    method: ["GET", "POST", "DELETE"],
    url: "/admin/s/v1/:project/*",
    handler: async (req, reply) => {
      const s = await authenticate(req, reply);
      if (!s) return;
      const { project, "*": rest } = req.params as { project: string; "*": string };
      const key = config.keys.get(project);
      if (!key || (s.scope !== "all" && s.scope !== project) || rest.split("/").includes("..")) {
        return reply.code(404).send({ error: "not found" });
      }
      const query = req.url.includes("?") ? req.url.slice(req.url.indexOf("?")) : "";
      const headers: Record<string, string> = { "x-api-key": key };
      if (req.headers["content-type"]) headers["content-type"] = req.headers["content-type"];
      const res = await app.inject({
        method: req.method as "GET" | "POST" | "DELETE",
        url: `/v1/${project}/${rest}${query}`,
        headers,
        payload: req.method === "POST" ? req.raw : undefined,
      });
      return reply.code(res.statusCode).type(String(res.headers["content-type"] ?? "application/json")).send(res.rawPayload);
    },
  });
}
