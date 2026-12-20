#!/usr/bin/env node
import { defaultFactoryStorePath } from "../operations.ts";
import { startViewer } from "./server.ts";

function resolveStatePath(env: NodeJS.ProcessEnv): string {
  if (env.FACTORY_STATE_PATH !== undefined) {
    if (!env.FACTORY_STATE_PATH.trim()) {
      throw new Error("FACTORY_STATE_PATH cannot be empty.");
    }
    return env.FACTORY_STATE_PATH;
  }
  return defaultFactoryStorePath(env);
}

function parsePort(raw: string | undefined): number {
  if (raw === undefined) return 0;
  if (!/^\d+$/.test(raw.trim())) {
    throw new Error(`Invalid FACTORY_VIEWER_PORT: ${raw}`);
  }
  return Number(raw);
}

try {
  const statePath = resolveStatePath(process.env);
  const port = parsePort(process.env.FACTORY_VIEWER_PORT);
  const host = process.env.FACTORY_VIEWER_HOST;
  const viewer = await startViewer({
    statePath,
    port,
    ...(host !== undefined ? { host } : {}),
  });
  // Guard detached daemon against EPIPE after parent closes stdout/stderr pipes.
  process.stdout.on("error", () => { /* ignore broken pipe */ });
  process.stderr.on("error", () => { /* ignore broken pipe */ });
  console.log(`Factory Viewer: ${viewer.url}`);
  let closing = false;
  const stop = () => {
    if (closing) {
      process.exit(0);
    }
    closing = true;
    const forceTimer = setTimeout(() => process.exit(0), 2_000);
    forceTimer.unref();
    void viewer.close().catch(() => { /* ignore close error */ }).finally(() => process.exit(0));
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 2;
}
