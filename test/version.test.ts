import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { buildApp } from "../src/app.ts";
import { VERSION_WATCH_JS } from "../src/version-watch.ts";
import { loadBuildInfo } from "../src/version.ts";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };

describe("versión del build", () => {
  let tmp: string;
  let app: ReturnType<typeof buildApp>;

  before(async () => {
    tmp = await mkdtemp(join(tmpdir(), "img-version-"));
    app = buildApp(
      { dataDir: tmp, publicUrl: "http://localhost", keys: new Map([["p", "k"]]), extraOrigins: [], maxBytes: 1024 },
      { build: loadBuildInfo({ GIT_SHA: "abcdef1234567890", BUILD_DATE: "2026-12-31T10:00:00+00:00" }) },
    );
  });

  after(async () => {
    await app.close();
    await rm(tmp, { recursive: true, force: true });
  });

  it("GET /version.json responde sin caché y con las cinco claves", async () => {
    const res = await app.inject({ method: "GET", url: "/version.json" });
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers["cache-control"], "no-store");
    assert.deepEqual(res.json(), {
      version: pkg.version,
      sha: "abcdef1",
      fecha: "2026-12-31T10:00:00+00:00",
      commit: "abcdef1",
      builtAt: "2026-12-31T10:00:00+00:00",
    });
  });

  it("el panel muestra versión y sha, con el aviso oculto al cargar", async () => {
    const { body } = await app.inject({ method: "GET", url: "/admin" });
    assert.ok(body.includes(`data-sha="abcdef1">v${pkg.version} · abcdef1</footer>`));
    assert.match(body, /id="update-box" hidden/);
    assert.doesNotMatch(body, /__APP_/);
    const script = /<script[^>]*>([\s\S]*)<\/script>/.exec(body)?.[1] ?? "";
    assert.ok(script.includes("watchVersion("));
    assert.doesNotThrow(() => new Function(script));
  });

  it("sin GIT_SHA el build queda como desarrollo", () => {
    assert.equal(loadBuildInfo({}).sha, "dev");
    assert.equal(loadBuildInfo({ GIT_SHA: "<script>" }).sha, "dev");
  });
});

describe("aviso de versión nueva", () => {
  type Reply = { ok: boolean; sha?: string } | "sin red";

  function harness(sha: string, replies: Reply[]) {
    const listeners = new Map<string, () => unknown>();
    const target = { addEventListener: (type: string, fn: () => unknown) => void listeners.set(type, fn) };
    const doc = { ...target, visibilityState: "visible" };
    const calls: [string, unknown][] = [];
    const state = { time: 0, notices: 0 };
    const fetchFn = async (url: string, options: unknown) => {
      calls.push([url, options]);
      const reply = replies.shift() ?? "sin red";
      if (reply === "sin red") throw new TypeError("fetch failed");
      return { ok: reply.ok, json: async () => ({ sha: reply.sha }) };
    };
    const watchVersion = new Function(`${VERSION_WATCH_JS}; return watchVersion;`)();
    const check = watchVersion({
      sha, fetchFn, doc, win: target, now: () => state.time, onNew: () => state.notices++,
    });
    const focus = async (atMs: number) => {
      state.time = atMs;
      await listeners.get("focus")?.();
      await new Promise((resolve) => setImmediate(resolve));
    };
    return { calls, state, focus, check, listeners };
  }

  it("consulta al abrir sin caché y no avisa si el sha es el mismo", async () => {
    const h = harness("aaaaaaa", [{ ok: true, sha: "aaaaaaa" }]);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(h.calls, [["/version.json", { cache: "no-store" }]]);
    assert.equal(h.state.notices, 0);
  });

  it("avisa una sola vez cuando cambia el sha al recuperar el foco", async () => {
    const h = harness("aaaaaaa", [{ ok: true, sha: "aaaaaaa" }, { ok: true, sha: "bbbbbbb" }]);
    await h.focus(60_000);
    assert.equal(h.state.notices, 1);
    await h.focus(200_000);
    assert.equal(h.state.notices, 1);
    assert.equal(h.calls.length, 2);
  });

  it("respeta el mínimo entre consultas", async () => {
    const h = harness("aaaaaaa", [{ ok: true, sha: "aaaaaaa" }]);
    await h.focus(59_999);
    assert.equal(h.calls.length, 1);
  });

  it("no muestra nada ante fallo de red, error HTTP o respuesta de desarrollo", async () => {
    const h = harness("aaaaaaa", ["sin red", { ok: false, sha: "bbbbbbb" }, { ok: true, sha: "dev" }, { ok: true }]);
    for (const atMs of [60_000, 120_000, 180_000]) await h.focus(atMs);
    assert.equal(h.calls.length, 4);
    assert.equal(h.state.notices, 0);
  });

  it("en desarrollo no consulta ni escucha el foco", () => {
    const h = harness("dev", []);
    assert.equal(h.check, null);
    assert.equal(h.calls.length, 0);
    assert.equal(h.listeners.size, 0);
  });
});
