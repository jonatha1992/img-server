import { readFileSync } from "node:fs";

const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };

export type BuildInfo = { version: string; sha: string; fecha: string; commit: string; builtAt: string };

// GIT_SHA y BUILD_DATE llegan como build args; sin ellos es un entorno de desarrollo.
export function loadBuildInfo(env: NodeJS.ProcessEnv = process.env): BuildInfo {
  const raw = env.GIT_SHA?.trim() ?? "";
  const sha = /^[0-9a-f]{7,40}$/i.test(raw) ? raw.slice(0, 7) : "dev";
  const fecha = env.BUILD_DATE?.trim() || "dev";
  return { version, sha, fecha, commit: sha, builtAt: fecha };
}
