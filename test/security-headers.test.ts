import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import sharp from "sharp";
import { buildApp } from "../src/app.ts";
import { IMAGE_CSP } from "../src/security-headers.ts";

type Headers = Record<string, unknown>;

function assertCommon(headers: Headers) {
  assert.equal(headers["x-frame-options"], "DENY");
  assert.equal(headers["x-content-type-options"], "nosniff");
  assert.equal(headers["referrer-policy"], "strict-origin-when-cross-origin");
  assert.match(String(headers["strict-transport-security"]), /max-age=31536000/);
  assert.match(String(headers["content-security-policy"]), /frame-ancestors 'none'/);
  assert.equal(headers["cross-origin-resource-policy"], undefined);
}

describe("cabeceras de seguridad", () => {
  let tmp: string;
  let app: ReturnType<typeof buildApp>;

  before(async () => {
    tmp = await mkdtemp(join(tmpdir(), "img-sec-"));
    app = buildApp({
      dataDir: tmp, publicUrl: "http://localhost", keys: new Map([["p", "k"]]), extraOrigins: [], maxBytes: 1024 * 1024,
    });
  });

  after(async () => {
    await app.close();
    await rm(tmp, { recursive: true, force: true });
  });

  function upload(data: Buffer) {
    const body = Buffer.concat([
      Buffer.from('--x\r\nContent-Disposition: form-data; name="file"; filename="a"\r\n\r\n'),
      data,
      Buffer.from("\r\n--x--\r\n"),
    ]);
    return app.inject({
      method: "POST", url: "/v1/p/upload", payload: body,
      headers: { "x-api-key": "k", "content-type": "multipart/form-data; boundary=x" },
    });
  }

  it("el panel usa un nonce distinto por respuesta, sin 'unsafe-inline' para scripts", async () => {
    const nonces = new Set<string>();
    for (const url of ["/admin", "/dashboard"]) {
      const res = await app.inject({ method: "GET", url });
      assertCommon(res.headers);
      const csp = String(res.headers["content-security-policy"]);
      const nonce = /script-src 'nonce-([^']+)'/.exec(csp)?.[1] ?? "";
      assert.ok(nonce);
      nonces.add(nonce);
      assert.doesNotMatch(/script-src[^;]*/.exec(csp)?.[0] ?? "", /unsafe/);
      assert.ok(res.body.includes(`<script nonce="${nonce}">`));
      assert.ok(res.body.includes(`<style nonce="${nonce}">`));
      assert.doesNotMatch(res.body, /__CSP_NONCE__|<script>|\son[a-z]+="/);
    }
    assert.equal(nonces.size, 2);
  });

  it("las imágenes públicas llevan CSP sin scripts y conservan caché y CORS", async () => {
    const png = await sharp({ create: { width: 4, height: 4, channels: 3, background: "#123456" } }).png().toBuffer();
    const saved = (await upload(png)).json();
    const path = new URL(saved.secure_url).pathname;
    for (const url of [path, path.replace("/upload/", "/upload/w_2/")]) {
      const res = await app.inject({ method: "GET", url, headers: { origin: "https://otra.tecnofusion.dev" } });
      assert.equal(res.statusCode, 200);
      assertCommon(res.headers);
      assert.equal(res.headers["content-security-policy"], IMAGE_CSP);
      assert.doesNotMatch(IMAGE_CSP, /script-src/);
      assert.equal(res.headers["cache-control"], "public, max-age=31536000, immutable");
      assert.equal(res.headers["access-control-allow-origin"], "https://otra.tecnofusion.dev");
    }
  });

  it("no admite SVG, así que no hay SVG subidos que servir", async () => {
    const res = await upload(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>'));
    assert.equal(res.statusCode, 415);
    assertCommon(res.headers);
  });

  it("también cubre salud, versión, errores, 404, redirecciones, preflight y URL malformada", async () => {
    const cases = [
      { url: "/health", status: 200 },
      { url: "/version.json", status: 200 },
      { url: "/no/existe", status: 404 },
      { url: "/v1/p/list", status: 401 },
      { url: "/p/image/upload/w_x/nada.png", status: 400 },
      { url: "/", status: 302 },
      { url: "/admin/sso/callback", status: 400 },
      { url: "/%", status: 400 },
    ];
    for (const { url, status } of cases) {
      const res = await app.inject({ method: "GET", url });
      assert.equal(res.statusCode, status, url);
      assertCommon(res.headers);
    }
    const preflight = await app.inject({
      method: "OPTIONS", url: "/v1/p/upload",
      headers: { origin: "http://localhost", "access-control-request-method": "POST" },
    });
    assert.equal(preflight.statusCode, 204);
    assertCommon(preflight.headers);
  });
});
