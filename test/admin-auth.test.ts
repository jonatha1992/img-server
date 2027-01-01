import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import sharp from "sharp";
import { buildApp } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";

type Call = { url: string; body: Record<string, string> };
type Responder = (call: Call) => Response | Promise<Response>;

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const ENV = {
  PUBLIC_URL: "https://img.test",
  API_KEY_PROYA: "key-a",
  API_KEY_PROYB: "key-b",
  ADMIN_KEY: "admin-local",
  SSO_ISSUER: "https://control.test/",
  SSO_CLIENT_ID: "img-server",
  SSO_CLIENT_SECRET: "shh",
};

let dir: string;
let clock: number;
let calls: Call[];
let responder: Responder;
const apps: ReturnType<typeof buildApp>[] = [];

const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
  const call = { url: String(url), body: JSON.parse(String(init?.body)) as Record<string, string> };
  calls.push(call);
  return responder(call);
}) as typeof fetch;

function makeApp(env: Record<string, string> = ENV) {
  const app = buildApp(loadConfig({ DATA_DIR: dir, ...env }), { fetchFn: fakeFetch, now: () => clock });
  apps.push(app);
  return app;
}

async function login(app: ReturnType<typeof buildApp>, password = "pw", usuario = "Ana@Example.com") {
  const res = await app.inject({ method: "POST", url: "/admin/login", payload: { usuario, password } });
  const cookie = String(res.headers["set-cookie"] ?? "").split(";")[0] ?? "";
  return { res, cookie, csrf: res.statusCode === 200 ? (res.json().csrf as string) : "" };
}

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "img-admin-"));
});
after(async () => {
  await Promise.all(apps.map((a) => a.close()));
  await rm(dir, { recursive: true, force: true });
});
beforeEach(() => {
  clock = 1_000_000;
  calls = [];
  responder = (call) => {
    if (call.url.endsWith("/sso/password")) return json(200, { session_id: "sess-1", user: { email: "ana@example.com" } });
    if (call.url.endsWith("/sso/introspect")) return json(200, { active: true });
    return json(200, { ok: true });
  };
});

describe("login SSO", () => {
  it("valida contra /sso/password con las credenciales del cliente y abre sesión", async () => {
    const app = makeApp();
    const { res, cookie } = await login(app);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(calls, [{
      url: "https://control.test/sso/password",
      body: { client_id: "img-server", client_secret: "shh", email: "ana@example.com", password: "pw" },
    }]);
    assert.match(String(res.headers["set-cookie"]), /HttpOnly; SameSite=Strict; Path=\/; Max-Age=43200; Secure/);
    assert.deepEqual(res.json().projects, ["proya", "proyb"]);
    const stats = await app.inject({ method: "GET", url: "/admin/s/stats", headers: { cookie } });
    assert.equal(stats.statusCode, 200);
  });

  it("401 y 403 explícitos no caen al login local aunque la clave local sea válida", async () => {
    const app = makeApp();
    responder = () => json(401, { error: "invalid_credentials" });
    assert.equal((await login(app, "admin-local")).res.statusCode, 401);
    responder = () => json(403, { error: "no_access" });
    assert.equal((await login(app, "admin-local")).res.statusCode, 403);
  });

  it("un 200 malformado o un estado inesperado dan 503 sin fallback", async () => {
    const app = makeApp();
    for (const reply of [() => json(200, { user: {} }), () => new Response("<html>", { status: 200 }), () => json(500, {})]) {
      responder = reply;
      assert.equal((await login(app, "admin-local")).res.statusCode, 503);
    }
  });

  it("ante caída de red usa el login local, y rechaza claves malas", async () => {
    const app = makeApp();
    responder = () => {
      throw new TypeError("fetch failed");
    };
    const ok = await login(app, "admin-local");
    assert.equal(ok.res.statusCode, 200);
    assert.equal((await login(app, "mala")).res.statusCode, 401);
  });

  it("un timeout (AbortError) cuenta como caída", async () => {
    const app = makeApp();
    responder = () => {
      throw new DOMException("timeout", "TimeoutError");
    };
    assert.equal((await login(app, "admin-local")).res.statusCode, 200);
  });

  it("con configuración incompleta o ausente funciona solo con claves locales", async () => {
    for (const { SSO_CLIENT_SECRET: _omit, ...partial } of [ENV, { ...ENV, SSO_ISSUER: "" }]) {
      const app = makeApp(partial);
      assert.equal((await login(app, "admin-local")).res.statusCode, 200);
      assert.equal((await login(app, "otra")).res.statusCode, 401);
    }
    assert.equal(calls.length, 0);
  });

  it("la clave de proyecto limita el alcance a ese proyecto", async () => {
    const app = makeApp({ API_KEY_PROYA: "key-a", API_KEY_PROYB: "key-b" });
    const { res, cookie } = await login(app, "key-a");
    assert.deepEqual(res.json().projects, ["proya"]);
    assert.equal((await app.inject({ method: "GET", url: "/admin/s/v1/proya/list", headers: { cookie } })).statusCode, 200);
    assert.equal((await app.inject({ method: "GET", url: "/admin/s/v1/proyb/list", headers: { cookie } })).statusCode, 404);
  });

  it("limita los intentos de login por IP", async () => {
    const app = makeApp();
    responder = () => json(401, {});
    let last = 0;
    for (let i = 0; i < 21; i++) last = (await login(app, "x")).res.statusCode;
    assert.equal(last, 429);
  });
});

describe("sesión", () => {
  it("introspecta cada operación y comparte pedidos simultáneos", async () => {
    const app = makeApp();
    const { cookie } = await login(app);
    calls = [];
    await app.inject({ method: "GET", url: "/admin/session", headers: { cookie } });
    await Promise.all([1, 2, 3].map(() => app.inject({ method: "GET", url: "/admin/session", headers: { cookie } })));
    assert.equal(calls.filter((call) => call.url.endsWith("/sso/introspect")).length, 2);
  });

  it("con el SSO caído no ejecuta el borrado, responde 503 y se recupera sin volver a ingresar", async () => {
    const app = makeApp();
    const { cookie, csrf } = await login(app);
    const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: "#123456" } }).png().toBuffer();
    const form = new FormData();
    form.append("file", new Blob([new Uint8Array(png)], { type: "image/png" }), "a.png");
    const encoded = new Response(form);
    const up = await app.inject({
      method: "POST", url: "/v1/proya/upload", payload: Buffer.from(await encoded.arrayBuffer()),
      headers: { "x-api-key": "key-a", "content-type": encoded.headers.get("content-type") ?? "" },
    });
    assert.equal(up.statusCode, 201, up.body);
    const url = `/admin/s/v1/proya/${up.json().public_id as string}`;
    const headers = { cookie, "x-csrf-token": csrf };

    responder = () => { throw new Error("sin red"); };
    const down = await app.inject({ method: "DELETE", url, headers });
    assert.equal(down.statusCode, 503);
    assert.deepEqual(down.json(), { error: "no se pudo verificar el acceso, probá de nuevo" });

    responder = () => json(200, { active: true });
    const list = await app.inject({ method: "GET", url: "/admin/s/v1/proya/list?limit=10", headers: { cookie } });
    assert.ok(list.body.includes(up.json().public_id as string), "la imagen sigue estando");
    assert.ok((await app.inject({ method: "DELETE", url, headers })).statusCode < 300);
  });

  it("valida el CSRF antes de consultar el SSO", async () => {
    const app = makeApp();
    const { cookie } = await login(app);
    calls = [];
    assert.equal((await app.inject({ method: "DELETE", url: "/admin/s/v1/proya/x", headers: { cookie } })).statusCode, 403);
    assert.equal(calls.length, 0);
  });

  it("cierra la sesión aunque el SSO esté caído, siempre con CSRF", async () => {
    const app = makeApp();
    const { cookie, csrf } = await login(app);
    responder = () => { throw new Error("sin red"); };
    assert.equal((await app.inject({ method: "POST", url: "/admin/logout", headers: { cookie } })).statusCode, 403);
    assert.equal((await app.inject({ method: "POST", url: "/admin/logout", headers: { cookie, "x-csrf-token": csrf } })).statusCode, 200);
    responder = () => json(200, { active: true });
    assert.equal((await app.inject({ method: "GET", url: "/admin/session", headers: { cookie } })).statusCode, 401);
  });

  it("la sesión local de respaldo no consulta el SSO", async () => {
    const app = makeApp();
    responder = () => { throw new Error("sin red"); };
    const { res, cookie } = await login(app, "admin-local");
    assert.equal(res.statusCode, 200, res.body);
    calls = [];
    assert.equal((await app.inject({ method: "GET", url: "/admin/session", headers: { cookie } })).statusCode, 200);
    assert.equal(calls.length, 0);
  });

  it("active:false borra la sesión y null da 503 sin borrarla", async () => {
    const app = makeApp();
    const { cookie } = await login(app);
    responder = () => json(500, {});
    assert.equal((await app.inject({ method: "GET", url: "/admin/session", headers: { cookie } })).statusCode, 503);
    responder = () => json(200, { active: false });
    assert.equal((await app.inject({ method: "GET", url: "/admin/session", headers: { cookie } })).statusCode, 401);
    responder = () => json(200, { active: true });
    assert.equal((await app.inject({ method: "GET", url: "/admin/session", headers: { cookie } })).statusCode, 401);
  });

  it("la sesión vence a las 12 horas", async () => {
    const app = makeApp({ ...ENV, SSO_ISSUER: "" });
    const { cookie } = await login(app, "admin-local");
    clock += 12 * 3600_000 - 1;
    assert.equal((await app.inject({ method: "GET", url: "/admin/session", headers: { cookie } })).statusCode, 200);
    clock += 1;
    assert.equal((await app.inject({ method: "GET", url: "/admin/session", headers: { cookie } })).statusCode, 401);
  });

  it("logout exige CSRF, avisa al SSO y borra la sesión", async () => {
    const app = makeApp();
    const { cookie, csrf } = await login(app);
    calls = [];
    assert.equal((await app.inject({ method: "POST", url: "/admin/logout", headers: { cookie } })).statusCode, 403);
    const out = await app.inject({ method: "POST", url: "/admin/logout", headers: { cookie, "x-csrf-token": csrf } });
    assert.equal(out.statusCode, 200);
    assert.equal(calls[0]?.url, "https://control.test/sso/logout");
    assert.equal((await app.inject({ method: "GET", url: "/admin/session", headers: { cookie } })).statusCode, 401);
  });

  it("sin cookie no hay acceso a stats ni al proxy", async () => {
    const app = makeApp();
    assert.equal((await app.inject({ method: "GET", url: "/admin/s/stats" })).statusCode, 401);
    assert.equal((await app.inject({ method: "GET", url: "/admin/s/v1/proya/list" })).statusCode, 401);
  });
});

describe("proxy del panel hacia la API con token", () => {
  it("sube, lista y borra con la clave del proyecto inyectada, exigiendo CSRF en escrituras", async () => {
    const app = makeApp();
    const { cookie, csrf } = await login(app);
    const png = await sharp({ create: { width: 20, height: 10, channels: 3, background: "#369" } }).png().toBuffer();
    const fd = new Response((() => {
      const f = new FormData();
      f.append("file", new Blob([new Uint8Array(png)], { type: "image/png" }), "x.png");
      return f;
    })());
    const payload = Buffer.from(await fd.arrayBuffer());
    const headers = { cookie, "content-type": fd.headers.get("content-type") ?? "" };

    assert.equal((await app.inject({ method: "POST", url: "/admin/s/v1/proya/upload", headers, payload })).statusCode, 403);
    const up = await app.inject({ method: "POST", url: "/admin/s/v1/proya/upload", headers: { ...headers, "x-csrf-token": csrf }, payload });
    assert.equal(up.statusCode, 201);
    const id = up.json().public_id as string;

    const list = await app.inject({ method: "GET", url: "/admin/s/v1/proya/list?limit=10", headers: { cookie } });
    assert.equal(list.json().resources.some((r: { public_id: string }) => r.public_id === id), true);

    const del = await app.inject({ method: "DELETE", url: `/admin/s/v1/proya/${id}`, headers: { cookie, "x-csrf-token": csrf } });
    assert.equal(del.statusCode, 200);
  });

  it("la API con token sigue exigiendo su clave aunque haya sesión", async () => {
    const app = makeApp();
    const { cookie } = await login(app);
    assert.equal((await app.inject({ method: "GET", url: "/v1/proya/list", headers: { cookie } })).statusCode, 401);
  });
});

describe("sesión sin cookie", () => {
  it("GET /admin/session responde 200 sin csrf para no generar un 401 en la carga del panel", async () => {
    const app = makeApp();
    const res = await app.inject({ method: "GET", url: "/admin/session" });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { csrf: null, projects: [] });
  });
});

describe("ingreso directo", () => {
  const ENV_REDIR = { ...ENV, SSO_REDIRECT_URI: "https://img.test/admin/sso/callback" };
  const stateOf = (res: { headers: Record<string, unknown> }) => /img_sso_state=([0-9a-f]+)/.exec(String(res.headers["set-cookie"]))?.[1] ?? "";
  const callback = (app: ReturnType<typeof buildApp>, query: string, state?: string) =>
    app.inject({ method: "GET", url: `/admin/sso/callback?${query}`, headers: state ? { cookie: `img_sso_state=${state}` } : {} });

  it("inicio redirige al proveedor con state aleatorio en cookie HttpOnly SameSite=Lax corta", async () => {
    const app = makeApp(ENV_REDIR);
    const a = await app.inject({ method: "GET", url: "/admin/sso/inicio" });
    const state = stateOf(a);
    const url = new URL(String(a.headers.location));
    assert.equal(a.statusCode, 302);
    assert.equal(`${url.origin}${url.pathname}`, "https://control.test/sso/authorize");
    assert.deepEqual(Object.fromEntries(url.searchParams), { client_id: "img-server", redirect_uri: "https://img.test/admin/sso/callback", state, response_type: "code" });
    assert.match(String(a.headers["set-cookie"]), /HttpOnly; SameSite=Lax; Path=\/admin\/sso; Max-Age=600; Secure/);
    assert.notEqual(state, stateOf(await app.inject({ method: "GET", url: "/admin/sso/inicio" })));
  });

  it("callback con code válido crea la misma sesión que el login", async () => {
    const app = makeApp(ENV_REDIR);
    responder = (call) => (call.url.endsWith("/sso/token") ? json(200, { session_id: "sess-9", user: {} }) : json(200, { active: true }));
    const state = stateOf(await app.inject({ method: "GET", url: "/admin/sso/inicio" }));
    const res = await callback(app, `code=c1&state=${state}`, state);
    assert.equal(res.statusCode, 302);
    assert.equal(res.headers.location, "/admin");
    assert.deepEqual(calls[0], {
      url: "https://control.test/sso/token",
      body: { client_id: "img-server", client_secret: "shh", grant_type: "authorization_code", code: "c1", redirect_uri: "https://img.test/admin/sso/callback" },
    });
    const cookie = (res.headers["set-cookie"] as string[]).find((c) => c.startsWith("img_admin="))?.split(";")[0] ?? "";
    assert.match((res.headers["set-cookie"] as string[]).join("|"), /img_admin=[0-9a-f]+; HttpOnly; SameSite=Strict/);
    const session = await app.inject({ method: "GET", url: "/admin/session", headers: { cookie } });
    assert.deepEqual(session.json().projects, ["proya", "proyb"]);
  });

  it("state inválido, ausente o sin code da 400 genérico sin llamar al proveedor", async () => {
    const app = makeApp(ENV_REDIR);
    for (const res of [await callback(app, "code=c1&state=otro", "real"), await callback(app, "code=c1&state=real"), await callback(app, "state=real", "real")]) {
      assert.equal(res.statusCode, 400);
      assert.match(res.body, /No se pudo iniciar sesión\./);
      assert.doesNotMatch(res.body, /Control Apps|TecnoFusion|SSO/i);
    }
    assert.equal(calls.length, 0);
  });

  it("code rechazado o proveedor caído da 400 sin sesión y sin crashear", async () => {
    const app = makeApp(ENV_REDIR);
    for (const reply of [() => json(400, { error: "invalid_grant" }), () => json(200, {}), () => { throw new TypeError("fetch failed"); }]) {
      responder = reply;
      const res = await callback(app, "code=c1&state=s1", "s1");
      assert.equal(res.statusCode, 400);
      assert.doesNotMatch(String(res.headers["set-cookie"]), /img_admin=/);
    }
  });

  it("sin SSO_REDIRECT_URI el inicio vuelve al panel y el callback falla", async () => {
    const app = makeApp();
    assert.equal((await app.inject({ method: "GET", url: "/admin/sso/inicio" })).headers.location, "/admin");
    assert.equal((await callback(app, "code=c1&state=s1", "s1")).statusCode, 400);
  });
});
