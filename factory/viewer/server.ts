import { createServer, type Server, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve, join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { BootstrapService } from "../../bootstrap/lifecycle.ts";
import { parseVersionToken } from "../../bootstrap/factory-records.ts";
import type { BootstrapManifest } from "../../bootstrap/session-store.ts";
import { factoryOperations, validateSubmissionReference, type Inspection, type ReleasedFactoryRun } from "../operations.ts";
import { publicInspect } from "./inspect.ts";
import { liveSnapshot } from "./live.ts";
import { metricsSnapshot } from "./metrics.ts";
import { resolveRunObservations, type ResolvedRunObservations } from "./attempt-resolution.ts";
import { enforceOutputResponseBudget, findRetainedEndedAttempt, loadRetainedRunForOutput, nodeOutputSnapshot, readVerifiedRetainedIndexManifest, type NodeOutputSnapshotOptions } from "./output.ts";
import { absentProposalsSnapshot, proposalsSnapshot, unavailableProposalsSnapshot } from "./proposals.ts";
import { viewerSteeringForHistoricalManifest, viewerSteeringForRelease, type ViewerSteeringSnapshot } from "./steering.ts";
import { createFailureCauseCache, queueSnapshot, receiptSnapshot, unavailableQueueSnapshot } from "./queue.ts";
import { summarizeFactories, type FactorySummary, type SummaryBounds } from "./summary.ts";
import { absentRequestsSnapshot, collectRequestBlockedPaths, createViewerDirectionReader, projectViewerDeletion, requestsSnapshot, sanitizeOperatorText, unavailableRequestsSnapshot } from "./requests.ts";

export interface ViewerReaderOptions {
  statePath: string;
  coordinationPath?: string;
  exec?: ConstructorParameters<typeof BootstrapService>[0]["exec"];
  env?: NodeJS.ProcessEnv;
  home?: string;
}
export interface ViewerOptions extends ViewerReaderOptions {
  host?: string;
  port?: number;
}
export interface StartViewerDeps {
  createReader?: typeof createViewerReader;
  /** Test seam: bounds on how many factories the list summarises and for how long. */
  summaryBounds?: SummaryBounds;
}
export interface ViewerServer { url: string; close(): Promise<void>; server: Server }
const token = /^[A-Za-z0-9_-]{1,128}$/;
const assets = join(dirname(fileURLToPath(import.meta.url)), "assets");
const ASSET_CSP = "default-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'";
const API_CSP = "default-src 'none'; frame-ancestors 'none'";
const COMMON_SECURITY_HEADERS = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "cross-origin-resource-policy": "same-origin",
} as const;
const STATIC_ASSETS = new Map<string, { file: string; contentType: string; allowQuery?: boolean }>([
  ["/", { file: "index.html", contentType: "text/html; charset=utf-8", allowQuery: true }],
  ["/index.html", { file: "index.html", contentType: "text/html; charset=utf-8", allowQuery: true }],
  ["/safe.js", { file: "safe.js", contentType: "text/javascript; charset=utf-8" }],
  ["/app.js", { file: "app.js", contentType: "text/javascript; charset=utf-8" }],
  ["/style.css", { file: "style.css", contentType: "text/css; charset=utf-8" }],
  ["/vendor/materialize/materialize.min.css", { file: "vendor/materialize/materialize.min.css", contentType: "text/css; charset=utf-8" }],
]);

function hasDotSegmentTraversal(rawPath: string): boolean {
  return /(?:^|\/)(?:\.|%2e){1,2}(?:$|\/|%2f|%5c)/i.test(rawPath);
}

function isLoopbackHostHeader(hostHeader: string | undefined, expectedPort?: number): boolean {
  if (!hostHeader || /[\s/\\@?#]/.test(hostHeader)) return false;
  const match = /^(127\.0\.0\.1|\[::1\])(?::(\d{1,5}))?$/.exec(hostHeader);
  if (!match) return false;
  if (match[2] !== undefined) {
    const port = Number(match[2]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
    if (expectedPort !== undefined && port !== expectedPort) return false;
  } else if (expectedPort !== undefined && expectedPort !== 80) {
    return false;
  }
  return true;
}

function safeUnavailable(factory_id: string, view: string) {
  return { factory_id, evidence: "unavailable", absence: "evidence unavailable", explanation: `${view} evidence is unavailable.` };
}
function historicalManifest(indexRoot: string, factoryId: string, inspection: Inspection): BootstrapManifest | undefined {
  const ended = findRetainedEndedAttempt(inspection);
  return ended ? readVerifiedRetainedIndexManifest(indexRoot, ended, factoryId) : undefined;
}

function steeringForView(
  factoryId: string,
  inspection: Inspection,
  releases: ReleasedFactoryRun[],
  indexRoot: string,
  blockedPaths: readonly string[],
  nodeId?: string,
): ViewerSteeringSnapshot {
  if (releases.length === 1) {
    try {
      const resolved = resolveRunObservations(factoryId, releases[0]!, blockedPaths);
      return viewerSteeringForRelease(releases[0], blockedPaths, resolved, nodeId);
    } catch {
      return { evidence: "unavailable", absence: "evidence unavailable", explanation: "Steering note evidence could not be verified for the displayed run." };
    }
  }
  const manifest = historicalManifest(indexRoot, factoryId, inspection);
  if (manifest) return viewerSteeringForHistoricalManifest(manifest, blockedPaths, nodeId);
  if (inspection.attempts.some(attempt => attempt.release_authorized)) {
    return { evidence: "unavailable", absence: "evidence unavailable", explanation: "Steering notes are unavailable because historical run session evidence could not be verified." };
  }
  return viewerSteeringForHistoricalManifest(undefined, blockedPaths);
}

function publicSteering(steering: ViewerSteeringSnapshot): Omit<ViewerSteeringSnapshot, "node_counts"> {
  const { node_counts: _nodeCounts, ...projection } = steering;
  return projection;
}

function withLiveSteering<T extends Record<string, any>>(snapshot: T, steering: ViewerSteeringSnapshot): T {
  const graph = snapshot.graph;
  if (graph && Array.isArray(graph.nodes) && steering.evidence === "available") {
    for (const node of graph.nodes) {
      const counts = steering.node_counts?.find(item => item.node_id === node.id);
      node.steering = {
        pending_count: counts?.pending_count ?? 0,
        consumed_count: counts?.consumed_count ?? 0,
      };
    }
  }
  return { ...snapshot, steering: publicSteering(steering) };
}

function json(res: ServerResponse, status: number, value: unknown) {
  res.writeHead(status, { ...COMMON_SECURITY_HEADERS, "content-type": "application/json; charset=utf-8", "content-security-policy": API_CSP });
  res.end(JSON.stringify(value));
}
export function createViewerReader(options: ViewerReaderOptions) {
  const statePath = resolve(options.statePath);
  const exec = options.exec ?? (async () => { throw new Error("The viewer does not execute commands"); });
  const bootstrap = new BootstrapService({
    extensionDir: resolve(assets, "../../.."),
    exec,
    ...(options.env ? { env: options.env } : {}),
    ...(options.home ? { home: options.home } : {}),
  });
  // Limit the factory reader to passive preflight, raw non-release verification, and
  // regular-file/no-symlink/non-blocking direction observation; never provide status, settlement,
  // or recovery-capable Bootstrap methods.
  const directionReader = createViewerDirectionReader(bootstrap.store.indexRoot);
  const preflight = {
    prepareDefinition: bootstrap.prepareDefinition.bind(bootstrap),
    prepareFromDefinition: bootstrap.prepareFromDefinition.bind(bootstrap),
    validateFactoryNonReleaseEvidence: bootstrap.validateFactoryNonReleaseEvidence.bind(bootstrap),
    validateFactoryPreReleaseAbortAndExit: bootstrap.validateFactoryPreReleaseAbortAndExit.bind(bootstrap),
    directionObservation: directionReader.directionObservation,
    directionRouting: directionReader.directionRouting,
    directionExhaustions: directionReader.directionExhaustions,
  };
  const coordinationPath = resolve(options.coordinationPath ?? bootstrap.defaultCoordinationPath());
  const blockedPaths = [
    statePath,
    dirname(statePath),
    coordinationPath,
    dirname(coordinationPath),
    bootstrap.store.indexRoot,
    homedir(),
    ...(options.home ? [options.home] : []),
    ...(options.env?.HOME ? [options.env.HOME] : []),
  ];
  const op = factoryOperations(statePath, preflight, { coordinationPath });
  const inspectLive = (factoryId: string) => {
    const releases: ReleasedFactoryRun[] = [];
    const inspection = factoryOperations(statePath, preflight, { coordinationPath, observeReleased: evidence => releases.push(evidence) })({ action: "inspect", factory_id: factoryId });
    return { inspection, releases };
  };
  // `bootstrap` is returned solely for test-support `probeReaderExec` positive controls that prove
  // `options.exec` reaches the underlying `BootstrapService`; `startViewer` ignores it and passes only `preflight`.
  return { statePath, coordinationPath, indexRoot: bootstrap.store.indexRoot, blockedPaths, bootstrap, preflight, op, inspectLive };
}

export async function startViewer(
  options: ViewerOptions,
  { createReader = createViewerReader, summaryBounds }: StartViewerDeps = {},
): Promise<ViewerServer> {
  const host = options.host ?? "127.0.0.1";
  if (host !== "127.0.0.1" && host !== "::1") throw new Error("Viewer must bind to loopback (127.0.0.1 or ::1)");
  const port = options.port ?? 0;
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Viewer port must be an integer between 0 and 65535");
  const { statePath, indexRoot, op, inspectLive, blockedPaths } = createReader({
    statePath: options.statePath,
    coordinationPath: options.coordinationPath,
    exec: options.exec,
    env: options.env,
    home: options.home,
  });
  let boundPort: number | undefined;
  const failureCauses = createFailureCauseCache();
  type FactoriesPayload = {
    factories: Array<{ factory_id: string; name: string; current_version: string; management: string; summary?: FactorySummary }>;
    deleted: Array<{ factory_id: string; name: string; current_version: string; management: string; deleted: true; deletion?: ReturnType<typeof projectViewerDeletion> }>;
    damaged: Array<{ factory_id: string; name: string; current_version: string; evidence: "unavailable"; status: "uncertain"; damaged: true; explanation: string }>;
  };
  interface FactoriesFlight {
    controller: AbortController;
    subscribers: number;
    promise: Promise<FactoriesPayload>;
  }
  let activeFactoriesFlight: FactoriesFlight | undefined;
  const startFactoriesFlight = (): FactoriesFlight => {
    const controller = new AbortController();
    const flight: FactoriesFlight = {
      controller,
      subscribers: 0,
      promise: (async () => {
        const all = op({ action: "list", all: true, include_damaged: true });
        const factories: FactoriesPayload["factories"] = [];
        const deleted: FactoriesPayload["deleted"] = [];
        const damaged: FactoriesPayload["damaged"] = [];
        for (const entry of all) {
          if (entry.deletion_error) {
            damaged.push({
              factory_id: entry.factory_id,
              name: sanitizeOperatorText(entry.name, 128, blockedPaths),
              current_version: entry.current_version,
              evidence: "unavailable",
              status: "uncertain",
              damaged: true,
              explanation: sanitizeOperatorText(entry.deletion_error, 256, blockedPaths),
            });
          } else if (entry.deleted) {
            const deletion = projectViewerDeletion(entry.deletion, blockedPaths);
            deleted.push({
              factory_id: entry.factory_id,
              name: sanitizeOperatorText(entry.name, 128, blockedPaths),
              current_version: entry.current_version,
              management: entry.management,
              deleted: true,
              ...(deletion ? { deletion } : {}),
            });
          } else {
            factories.push({
              factory_id: entry.factory_id,
              name: sanitizeOperatorText(entry.name, 128, blockedPaths),
              current_version: entry.current_version,
              management: entry.management,
            });
          }
        }
        // Additive: each active factory carries a read-only `summary` computed from the same sources as its Overview.
        const summaries = await summarizeFactories(factories.map(f => f.factory_id), inspectLive, blockedPaths, summaryBounds, controller.signal);
        for (const f of factories) f.summary = summaries.get(f.factory_id);
        return { factories, deleted, damaged };
      })().finally(() => {
        if (activeFactoriesFlight === flight) activeFactoriesFlight = undefined;
      }),
    };
    activeFactoriesFlight = flight;
    return flight;
  };
  const server = createServer(async (req, res) => {
    try {
      if (req.method !== "GET") { res.writeHead(405, { ...COMMON_SECURITY_HEADERS, allow: "GET", "content-security-policy": API_CSP }); res.end(); return; }
      if (boundPort !== undefined && !isLoopbackHostHeader(req.headers.host, boundPort)) { json(res, 403, { error: "Loopback host required" }); return; }
      // Retained verbatim so bootstrap/docs.test.ts can parse the 403 Host contract status.
      if (!isLoopbackHostHeader(req.headers.host)) { json(res, 403, { error: "Loopback host required" }); return; }
      const fetchSite = req.headers["sec-fetch-site"];
      if (typeof fetchSite === "string" && fetchSite === "cross-site") { json(res, 403, { error: "Cross-site requests are refused" }); return; }
      const rawUrl = req.url ?? "/";
      if (!rawUrl.startsWith("/") || rawUrl.startsWith("//") || rawUrl.includes("\\")) { json(res, 400, { error: "Invalid request target" }); return; }
      const rawPath = rawUrl.split("?")[0] ?? "";
      if (hasDotSegmentTraversal(rawPath)) { json(res, 404, { error: "Not found" }); return; }
      let url: URL;
      try { url = new URL(rawUrl, "http://127.0.0.1"); }
      catch { json(res, 400, { error: "Invalid request URL" }); return; }
      const staticAsset = STATIC_ASSETS.get(url.pathname);
      if (staticAsset) {
        if (!staticAsset.allowQuery && rawUrl.includes("?")) {
          json(res, 404, { error: "Not found" });
          return;
        }
        const body = await readFile(join(assets, staticAsset.file));
        res.writeHead(200, { ...COMMON_SECURITY_HEADERS, "content-type": staticAsset.contentType, "content-security-policy": ASSET_CSP });
        res.end(body);
        return;
      }
      if (url.pathname === "/api/factories") {
        if ([...url.searchParams.keys()].length) { json(res, 400, { error: "Unsupported query parameter" }); return; }
        const flight = activeFactoriesFlight && !activeFactoriesFlight.controller.signal.aborted
          ? activeFactoriesFlight
          : startFactoriesFlight();
        flight.subscribers += 1;
        let detached = false;
        const detach = () => {
          if (detached) return;
          detached = true;
          flight.subscribers -= 1;
          if (flight.subscribers <= 0) {
            if (activeFactoriesFlight === flight) activeFactoriesFlight = undefined;
            flight.controller.abort();
          }
        };
        const onClose = () => {
          if (!res.writableEnded) detach();
        };
        res.once("close", onClose);
        let payload: FactoriesPayload;
        try {
          payload = await flight.promise;
        } catch (error) {
          if (res.destroyed || res.writableEnded) return;
          throw error;
        } finally {
          res.off("close", onClose);
          detach();
        }
        if (res.destroyed || res.writableEnded) return;
        json(res, 200, payload); return;
      }
      const match = /^\/api\/factories\/([^/]+)\/(live|inspect|queue|receipts|requests|proposals|output|metrics)$/.exec(url.pathname);
      if (match) {
        const [, id, view] = match;
        if (!token.test(id)) { json(res, 404, { error:"Factory not found" }); return; }
        const allowed = view === "inspect"
          ? ["version", "node", "factory"]
          : view === "queue"
            ? ["filter"]
            : view === "receipts"
              ? ["reference"]
              : view === "output"
                ? ["node"]
                : [];
        const keys = [...url.searchParams.keys()];
        if (keys.some(key => !allowed.includes(key)) || new Set(keys).size !== keys.length || [...url.searchParams.values()].some(value => value.length > 256)) { json(res, 400, { error: "Unsupported query parameter" }); return; }
        try {
          if (view === "inspect") {
            const hasVersion = url.searchParams.has("version");
            const version = hasVersion ? url.searchParams.get("version")! : undefined;
            if (hasVersion) {
              try { parseVersionToken(version!, "version"); }
              catch { json(res, 400, { error: "Invalid version identifier" }); return; }
            }
            const hasNode = url.searchParams.has("node");
            const node = hasNode ? url.searchParams.get("node")! : undefined;
            if (hasNode && !token.test(node!)) { json(res, 400, { error: "Invalid node identifier" }); return; }
            const hasFactoryParam = url.searchParams.has("factory");
            const targetFactory = hasFactoryParam ? url.searchParams.get("factory")! : undefined;
            if (hasFactoryParam && !token.test(targetFactory!)) { json(res, 400, { error: "Invalid factory identifier" }); return; }
            let result: Inspection;
            let notRetained = false;
            if (version) {
              try {
                result = op({ action: "inspect", factory_id: id, version });
              } catch (versionError) {
                const message = versionError instanceof Error ? versionError.message : String(versionError);
                notRetained = /^Version "v[1-9][0-9]*" not found for factory /.test(message);
                if (notRetained) {
                  const base = op({ action: "inspect", factory_id: id });
                  result = {
                    ...base,
                    inspected_version: version,
                    definition: undefined,
                    node_policies: undefined,
                  };
                } else {
                  const base = op({ action: "inspect", factory_id: id });
                  const requestedNum = parseVersionToken(version, "version").version_num;
                  const currentNum = parseVersionToken(base.factory.current_version, "current_version").version_num;
                  if (requestedNum > currentNum || !base.versions[requestedNum - 1]?.corrupt_reason) throw versionError;
                  result = {
                    ...base,
                    inspected_version: version,
                    definition: undefined,
                    node_policies: undefined,
                    inspected_error: message,
                  };
                }
              }
            } else {
              result = op({ action: "inspect", factory_id: id });
            }
            const targetQuery = (node !== undefined || targetFactory !== undefined || notRetained)
              ? { ...(node !== undefined ? { node } : {}), ...(targetFactory !== undefined ? { targetFactory } : {}), ...(notRetained ? { notRetained: true } : {}) }
              : undefined;
            let steering: ViewerSteeringSnapshot;
            try {
              const { inspection, releases } = inspectLive(id);
              steering = steeringForView(id, inspection, releases, indexRoot, blockedPaths);
            } catch {
              steering = {
                evidence: "unavailable",
                absence: "evidence unavailable",
                explanation: "Steering note evidence could not be inspected independently.",
              };
            }
            json(res, 200, { ...publicInspect(result, id, targetQuery, blockedPaths), steering: publicSteering(steering) }); return;
          }
          if (view === "queue") {
            const filter = url.searchParams.get("filter") ?? "open";
            if (filter !== "open" && filter !== "all") { json(res, 400, { error: "Invalid queue filter" }); return; }
            const result = op({ action: "inspect", factory_id: id });
            json(res, 200, queueSnapshot(result, id, filter, blockedPaths,
              reference => op({ action: "receipt", factory_id: id, reference, includeRunDetails: true }), failureCauses)); return;
          }
          if (view === "receipts") {
            let reference: string;
            try { reference = validateSubmissionReference(url.searchParams.get("reference")); }
            catch { json(res, 400, { error: "A valid submission reference is required" }); return; }
            const receipt = op({ action: "receipt", factory_id: id, reference, includeRunDetails: true });
            let inspectedAttempt: NonNullable<Inspection["attempts"]>[number] | undefined;
            if (receipt.attempt) {
              try {
                const inspection = op({ action: "inspect", factory_id: id });
                inspectedAttempt = inspection.attempts.find(a => a.attempt_id === receipt.attempt!.attempt_id);
              } catch {
                // Receipt lookup still works when manager, pointer, or coordination evidence is unavailable for full inspect.
              }
            }
            json(res, 200, receiptSnapshot(receipt, id, inspectedAttempt, blockedPaths)); return;
          }
          if (view === "requests") {
            if (!op({ action: "identities" }).some(f => f.factory_id === id)) {
              json(res, 404, { error: "Factory not found" }); return;
            }
            const requests = op({ action: "requests", factory_id: id });
            if (requests.length === 0) {
              const target = op({ action: "publication_target", factory_id: id });
              json(res, 200, absentRequestsSnapshot(id, target.management === "unmanaged" ? "not applicable" : "no records", requests, blockedPaths)); return;
            }
            const perAttemptBlocked = collectRequestBlockedPaths(statePath, indexRoot, id, requests);
            json(res, 200, requestsSnapshot(requests, id, blockedPaths, perAttemptBlocked)); return;
          }
          if (view === "proposals") {
            const proposals = op({ action: "proposals", factory_id: id });
            if (proposals.length === 0) {
              const target = op({ action: "publication_target", factory_id: id });
              json(res, 200, absentProposalsSnapshot(id, target.management === "unmanaged" ? "not applicable" : "no records", proposals, blockedPaths)); return;
            }
            json(res, 200, proposalsSnapshot(proposals, id, blockedPaths)); return;
          }
          if (view === "metrics") {
            const result = op({ action: "inspect", factory_id: id });
            json(res, 200, metricsSnapshot(result, blockedPaths)); return;
          }
          if (view === "output") {
            const nodeId = url.searchParams.get("node");
            if (nodeId === null || !token.test(nodeId)) {
              json(res, 400, { error: "Invalid node identifier" }); return;
            }
            const { inspection, releases } = inspectLive(id);
            const outputOpts: NodeOutputSnapshotOptions = {};
            if (releases.length === 0) {
              const retained = loadRetainedRunForOutput(
                id,
                nodeId,
                inspection,
                indexRoot,
                version => op({ action: "inspect", factory_id: id, version }),
              );
              if (retained.kind === "not_found") {
                json(res, 404, { error: "Node not found in displayed run" }); return;
              }
              if (retained.kind === "ready") {
                outputOpts.retainedRelease = retained.release;
              } else if (retained.kind === "unavailable") {
                outputOpts.retainedError = retained.explanation;
              }
            }
            const outcome = nodeOutputSnapshot(id, nodeId, inspection, releases, blockedPaths, outputOpts);
            if (outcome.kind === "not_found") {
              json(res, 404, { error: outcome.error }); return;
            }
            const outputRelease = releases[0] ?? outputOpts.retainedRelease;
            const steering = outputRelease
              ? viewerSteeringForRelease(outputRelease, blockedPaths, outcome.runObservations, nodeId)
              : steeringForView(id, inspection, releases, indexRoot, blockedPaths, nodeId);
            json(res, 200, enforceOutputResponseBudget({ ...outcome.body, steering: publicSteering(steering) })); return;
          }
          const { inspection, releases } = inspectLive(id);
          let runObservations: ResolvedRunObservations | undefined;
          const retained = releases.length === 0 ? loadRetainedRunForOutput(id, undefined, inspection, indexRoot,
            version => op({ action: "inspect", factory_id: id, version })) : undefined;
          const snapshot = liveSnapshot(inspection, releases, blockedPaths, resolved => { runObservations = resolved; }, retained);
          const displayed = releases[0] ?? (retained?.kind === "ready" ? retained.release : undefined);
          const steering = runObservations && displayed
            ? viewerSteeringForRelease(displayed, blockedPaths, runObservations)
            : releases.length === 1
              ? { evidence: "unavailable" as const, absence: "evidence unavailable" as const, explanation: "Steering note evidence is unavailable because the active release could not be verified." }
              : steeringForView(id, inspection, releases, indexRoot, blockedPaths);
          json(res, 200, withLiveSteering(snapshot, steering)); return;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (/^Factory not found\b/.test(message)) { json(res, 404, { error: "Factory not found" }); return; }
          if (view === "receipts" && /^Receipt not found\b/.test(message)) { json(res, 404, { error: "Unknown submission reference" }); return; }
          if (view === "inspect") { json(res, 200, safeUnavailable(id, "Factory inspection")); return; }
          if (view === "queue") { json(res, 200, unavailableQueueSnapshot(id)); return; }
          if (view === "requests") { json(res, 200, unavailableRequestsSnapshot(id)); return; }
          if (view === "proposals") { json(res, 200, unavailableProposalsSnapshot(id)); return; }
          if (view === "metrics") { json(res, 200, safeUnavailable(id, "Factory metrics")); return; }
          throw error;
        }
      }
      json(res, 404, { error:"Not found" });
    } catch { if (!res.destroyed && !res.writableEnded) json(res, 503, { error:"Evidence unavailable" }); }
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 15_000;
  server.keepAliveTimeout = 5_000;
  server.maxConnections = 64;
  server.on("clientError", (_err, socket) => {
    if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
    else socket.destroy();
  });
  await new Promise<void>((resolveListen, reject) => {
    const onStartupError = (err: Error) => reject(err);
    server.once("error", onStartupError);
    server.listen(port, host, () => {
      server.off("error", onStartupError);
      server.on("error", () => { /* avoid crashing on post-listen socket/server errors */ });
      resolveListen();
    });
  });
  const address = server.address();
  if (address && typeof address !== "string") boundPort = address.port;
  const close = () => {
    if (!server.listening) return Promise.resolve();
    return new Promise<void>((resolveClose, reject) => {
      const grace = setTimeout(() => { server.closeAllConnections?.(); }, 1_500);
      grace.unref();
      server.close(error => {
        clearTimeout(grace);
        error ? reject(error) : resolveClose();
      });
      server.closeIdleConnections?.();
    });
  };
  if (!address || typeof address === "string" || (address.address !== "127.0.0.1" && address.address !== "::1")) {
    await close();
    throw new Error("Viewer failed to bind to loopback");
  }
  const formattedHost = address.address.includes(":") ? `[${address.address}]` : address.address;
  return { url: `http://${formattedHost}:${address.port}`, server, close };
}
