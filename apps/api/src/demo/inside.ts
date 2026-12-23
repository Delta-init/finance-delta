import { spawn, type ChildProcess } from "node:child_process";
import { createHmac } from "node:crypto";
import { accessSync, constants, mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { connect, createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import type { Request, Response } from "express";
import jwt from "jsonwebtoken";
import { isDemoChild } from "./child";

/*
 * The demo inside this server (the user, 2026-12-23: "Use the real apps with demo data, as super admin … but demo
 * data only"). A Demo person in Root opens Finance and gets the real app, signed in as the platform's super admin, on
 * the books of a made-up company. Same address, same website, nothing to set up.
 *
 * How: a second copy of this server, started here the first time a demo person opens it and stopped when nobody has
 * used it for a while. It listens on this machine alone, on a MongoDB of its own that is filled with invented books
 * at each start and thrown away with it. It is given only what demoEnv builds — no live database, no key, no other
 * system's address — and cannot connect to anything outside its own database (demo/child.ts). Everything under
 * /api/v1/in-demo is handed to it whole; nothing else ever is.
 *
 * Who gets in: a pass Root's demo signs for one opening, with a key made from the secret Root and this server already
 * share (ROOT_ERP_SECRET). The live sign-in does not take that pass, and the demo does not take a live sign-in.
 *
 * DEMO_INSIDE=off switches it off.
 */
type Env = Record<string, string | undefined>;

export const DEMO_PREFIX = "/api/v1/in-demo";
const MONGO_VERSION = "8.0.4";
const IDLE_MS = 30 * 60_000, DAY_MS = 86_400_000;
/** How long one request waits for the demo to start before the page is told to ask again: short, the website asks from a function with a limit of its own. */
const HOLD_MS = 8_000;

const derive = (secret: string, what: string) => createHmac("sha256", secret).update(what).digest("hex");
/** What Root proves itself with on this server's /service routes. */
const sharedSecret = (e: Env): string => (e.ROOT_ERP_SECRET ?? "").trim();
/** Root's demo makes the same key from its copy of the secret (root-sales-crm, lib/demoApps.ts). */
export const launchKey = (e: Env = process.env): string => derive(sharedSecret(e), "root demo launch");
const accessKey = (e: Env) => derive(e.JWT_ACCESS_SECRET ?? "", "demo inside: access");

export const demoAvailable = (e: Env = process.env): boolean =>
  !isDemoChild() && !!sharedSecret(e) && (e.DEMO_INSIDE ?? "").trim().toLowerCase() !== "off";

/** Everything the demo's process is given, and nothing else is. */
export function demoEnv(port: number, dbPort: number, e: Env = process.env): Record<string, string> {
  // Nobody listens there.
  const nowhere = "http://127.0.0.1:9";
  const out: Record<string, string> = {
    DEMO_CHILD: "on", NODE_ENV: "production", API_PORT: String(port), WEB_ORIGIN: e.WEB_ORIGIN ?? "http://localhost:3000",
    MONGODB_URI: `mongodb://127.0.0.1:${dbPort}/demo-finance`,
    // Half a day, not 15 minutes: the refresh tokens are in its database, so only this outlives a rebuild of it.
    JWT_ACCESS_SECRET: accessKey(e), JWT_REFRESH_SECRET: derive(e.JWT_REFRESH_SECRET ?? "", "demo inside: refresh"), ACCESS_TOKEN_TTL: "12h", REFRESH_TOKEN_TTL_DAYS: "1",
    DEMO_LAUNCH_KEY: launchKey(e), RUN_SCHEDULERS: "false", REDIS_URL: "redis://127.0.0.1:9",
    HTTP_PROXY: nowhere, HTTPS_PROXY: nowhere, http_proxy: nowhere, https_proxy: nowhere, NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost",
  };
  for (const k of ["PATH", "HOME", "TMPDIR", "TZ"]) if (e[k]) out[k] = e[k]!;
  return out;
}

// ─── Its database ─────────────────────────────────────────────────────────────

const freePort = () => new Promise<number>((resolve, reject) => {
  const s = createServer(); s.once("error", reject);
  s.listen(0, "127.0.0.1", () => { const p = (s.address() as { port: number }).port; s.close(() => resolve(p)); });
});
const wait = (ms: number) => new Promise<void>((r) => { setTimeout(r, ms).unref(); });
const answers = (port: number) => new Promise<boolean>((resolve) => {
  const s = connect({ host: "127.0.0.1", port, timeout: 1000 });
  s.once("connect", () => { s.destroy(); resolve(true); });
  for (const ev of ["error", "timeout"]) s.once(ev, () => { s.destroy(); resolve(false); });
});

/** The machine's own mongod, else MongoDB's, fetched once and kept in ~/.cache/mongodb-binaries. */
async function mongod(): Promise<string> {
  for (const folder of (process.env.PATH ?? "").split(delimiter).filter(Boolean)) {
    try { accessSync(join(folder, "mongod"), constants.X_OK); return join(folder, "mongod"); } catch { /* not there */ }
  }
  const { MongoBinary } = await import("mongodb-memory-server-core");
  return MongoBinary.getPath({ version: MONGO_VERSION, downloadDir: join(homedir(), ".cache", "mongodb-binaries") });
}

/*
 * mongod runs under a small shell that stops it when the line to this server closes — however this server ends,
 * killed outright included — clears its folder away, and ends when the program does.
 */
const KEEPER = 'exec 3<&0; "$@" </dev/null 3<&- & p=$!; (cat <&3 >/dev/null; kill "$p" 2>/dev/null) & wait "$p"; rm -rf "$DEMO_DB_DIR"';

async function startDatabase(port: number): Promise<{ ended: Promise<void>; stop: () => void }> {
  const program = await mongod(), dir = mkdtempSync(join(tmpdir(), "demo-db-"));
  const keeper = spawn("/bin/sh", ["-c", KEEPER, "sh", program, "--dbpath", dir, "--port", String(port), "--bind_ip", "127.0.0.1", "--nounixsocket", "--wiredTigerCacheSizeGB", "0.25", "--setParameter", "diagnosticDataCollectionEnabled=false", "--quiet"],
    { stdio: ["pipe", "ignore", "inherit"], env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", DEMO_DB_DIR: dir } });
  keeper.stdin!.on("error", () => undefined);
  let over = false;
  const ended = new Promise<void>((r) => {
    const done = () => { over = true; try { rmSync(dir, { recursive: true, force: true }); } catch { /* the system's own cleaning takes it */ } r(); };
    keeper.once("exit", done); keeper.once("error", done);
  });
  const stop = () => { keeper.stdin!.end(); };
  for (let i = 0; i < 120 && !over; i++) { if (await answers(port)) return { ended, stop }; await wait(250); }
  stop();
  throw new Error("its database program did not start");
}

// ─── Starting and stopping it ─────────────────────────────────────────────────

let entry = "", port = 0, child: ChildProcess | null = null, starting: Promise<void> | null = null, failedAt = 0, lastUsed = 0, builtAt = 0;

/** Said once, by index.ts: the file this server was started from. */
export function demoEntry(file: string): void { entry = file; }

async function start(): Promise<void> {
  const [api, dbPort] = [await freePort(), await freePort()];
  const db = await startDatabase(dbPort);
  try {
    // An empty folder of its own and no .env read: the live settings cannot reach it that way either.
    const cwd = mkdtempSync(join(tmpdir(), "demo-finance-"));
    const me = spawn(process.execPath, ["--no-env-file", entry], { cwd, env: demoEnv(api, dbPort), stdio: ["pipe", "ignore", "inherit"] });
    me.stdin!.on("error", () => undefined);
    let gone = false;
    const over = () => { if (gone) return; gone = true; if (child === me) child = null; db.stop(); try { rmSync(cwd, { recursive: true, force: true }); } catch { /* as above */ } };
    me.once("exit", over); me.once("error", over);
    void db.ended.then(() => me.kill());
    // Writing the books takes ten seconds or so, more on a busy machine.
    for (let i = 0; i < 720 && !gone; i++) {
      if (await fetch(`http://127.0.0.1:${api}/health`, { signal: AbortSignal.timeout(2000) }).then((r) => r.ok, () => false)) {
        child = me; port = api; builtAt = lastUsed = Date.now();
        console.log("Demo: started inside this server — made-up data only");
        return;
      }
      await wait(250);
    }
    me.kill();
    throw new Error("it did not start");
  } catch (err) { db.stop(); throw err; }
}

/** Running, or started now — one start however many ask, and a failed one is not tried again for half a minute. */
function ensure(): Promise<void> {
  if (child) return Promise.resolve();
  if (starting) return starting;
  if (Date.now() - failedAt < 30_000) return Promise.reject(new Error("it could not be started"));
  starting = start().catch((err: Error) => { failedAt = Date.now(); console.error(`Demo: ${err.message}`); throw err; }).finally(() => { starting = null; });
  return starting;
}

export function stopDemo(): void { child?.kill(); child = null; }
process.once("exit", () => child?.kill());
setInterval(() => {
  const idle = Date.now() - lastUsed;
  // Nobody there; or yesterday's data and a quiet moment — the next visit gets today's.
  if (child && (idle > IDLE_MS || (idle > 5 * 60_000 && Date.now() - builtAt > DAY_MS / 2))) { console.log("Demo: stopped, nobody is using it"); stopDemo(); }
}, 60_000).unref();

// ─── The door ─────────────────────────────────────────────────────────────────

/** A pass from Root's demo, or a sign-in the demo itself gave: only those may start it. */
function mayStart(req: Request): boolean {
  const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1];
  if (!token) return false;
  return [launchKey(), accessKey(process.env)].some((k) => { try { jwt.verify(token, k, { algorithms: ["HS256"] }); return true; } catch { return false; } });
}

/** An address as the routes read it, %-codes and all; null when it cannot be. */
export const readPath = (raw: string): string | null => { try { return decodeURIComponent(raw).replace(/\/{2,}/g, "/"); } catch { return null; } };
/** Other systems' ways in. None of them calls a demo. */
const NOT_HERE = /^\/(service|integrations|lms)(\/|$)/i;

const CODE: Record<number, string> = { 401: "UNAUTHENTICATED", 404: "NOT_FOUND", 503: "UNAVAILABLE" };

/** Everything a demo person's app asks (/api/v1/in-demo/…): handed to the demo as it is, and its answer handed back. */
export async function demoDoor(req: Request, res: Response): Promise<void> {
  const refuse = (status: number, message: string) => { if (!res.headersSent) res.status(status).json({ error: { code: CODE[status] ?? "INTERNAL", message } }); else res.destroy(); };
  const path = `/${req.url.replace(/^\/+/, "")}`;
  const asked = readPath(path.split("?")[0]!);
  if (!demoAvailable() || asked === null || NOT_HERE.test(asked)) return refuse(404, "Route not found");
  if (!child) {
    if (!mayStart(req)) return refuse(401, "The demo has closed. Open it again from Root.");
    try { await Promise.race([ensure(), wait(HOLD_MS)]); } catch { return refuse(503, "The demo could not be started just now. Try again in a minute."); }
    if (!child) return refuse(503, "The demo is starting. Try again in a moment.");
  }
  lastUsed = Date.now();
  const headers: Record<string, string | string[] | undefined> = { ...req.headers, host: `127.0.0.1:${port}`, "x-forwarded-for": req.ip ?? "" };
  for (const h of ["origin", "cookie", "connection", "upgrade"]) delete headers[h];
  const up = httpRequest({ host: "127.0.0.1", port, method: req.method, path: `/api/v1${path}`, headers, timeout: 60_000 }, (r) => {
    // Which pages may read the answer is this server's rule, already on it.
    for (const [k, v] of Object.entries(r.headers)) if (v !== undefined && !/^(access-control-|connection$|keep-alive$|transfer-encoding$)/.test(k)) res.setHeader(k, v);
    res.status(r.statusCode ?? 502); r.pipe(res); r.once("error", () => res.destroy());
  });
  up.once("timeout", () => up.destroy(new Error("timeout")));
  up.once("error", () => refuse(502, "The demo did not answer. Try again in a minute."));
  res.once("close", () => { if (!res.writableFinished) up.destroy(); });
  req.pipe(up);
}
