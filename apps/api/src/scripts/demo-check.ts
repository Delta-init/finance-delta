/**
 * The demo inside this server, end to end (src/demo). Run by demo-check.sh; scratch database only.
 *
 *   1 only a pass from Root's demo opens it, once, and it never opens the live server;
 *   2 every page's data loads as the demo's super admin, none of it is the live database's, and the books agree;
 *   3 changes are kept in the demo and never reach the live database;
 *   4 the demo cannot connect to anything, is given no live setting, and goes when the live server goes.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import jwt from "jsonwebtoken";
import mongoose from "mongoose";
import { demoEnv, launchKey } from "../demo/inside";
import { DEMO_ADMIN } from "../demo/people";

const uri = process.env.MONGODB_URI ?? "";
if (!/^mongodb:\/\/127\.0\.0\.1:\d+\/finance-scratch$/.test(uri)) { console.error("Refusing to run: not a scratch database"); process.exit(1); }
let failures = 0, checks = 0;
const check = (label: string, ok: unknown, detail = "") => { checks++; if (ok) console.log(`  ✓ ${label}`); else { failures++; console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`); } };
const section = (s: string) => console.log(`\n${s}`);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

const MARK = "LIVE-ONLY-MARK";
// A trap on this machine: anything the demo manages to call is counted here.
let trapped = 0;
const trap = createServer((_q, s) => { trapped++; s.end("{}"); }); await new Promise<void>((r) => trap.listen(0, "127.0.0.1", r));
const trapUrl = `http://127.0.0.1:${(trap.address() as { port: number }).port}`;
const PORT = Number(process.env.DEMO_CHECK_PORT ?? 5421), BASE = `http://127.0.0.1:${PORT}/api/v1`, DEMO = `${BASE}/in-demo`;
const live: Record<string, string> = {
  PATH: process.env.PATH!, HOME: process.env.HOME!, TMPDIR: process.env.TMPDIR ?? "/tmp", NODE_ENV: "production", API_PORT: String(PORT), MONGODB_URI: uri, RUN_SCHEDULERS: "false", WEB_ORIGIN: "http://localhost:3421", REDIS_URL: "redis://127.0.0.1:9",
  JWT_ACCESS_SECRET: `${MARK}-access-secret`, JWT_REFRESH_SECRET: `${MARK}-refresh-secret`, ROOT_ERP_SECRET: `${MARK}-root-secret`, ROOT_ERP_API_URL: trapUrl, HRMS_API_URL: trapUrl, HRMS_INTEGRATION_SECRET: `${MARK}-hrms-secret`, LMS_API_URL: trapUrl, LMS_SERVICE_SECRET: `${MARK}-lms-secret`,
  COMMISSION_API_URL: trapUrl, COMMISSION_SECRET: `${MARK}-commission`, RESEND_API_KEY: MARK, SMTP_HOST: "127.0.0.1", SMTP_USER: MARK, SMTP_PASS: MARK, FROM_EMAIL: "live@real.example", R2_ACCOUNT_ID: MARK, R2_ACCESS_KEY_ID: MARK, R2_SECRET_ACCESS_KEY: MARK, R2_BUCKET_NAME: MARK, R2_PUBLIC_URL: trapUrl,
};

// ── The live database, with somebody and something of its own ──
await mongoose.connect(uri); const db = mongoose.connection.db!;
const org = (await db.collection("organizations").insertOne({ name: MARK, baseCurrency: "AED" })).insertedId;
const role = (await db.collection("roles").insertOne({ organizationId: org, key: "admin", name: "Admin", permissions: ["*"], isSystem: true })).insertedId;
const liveUser = (await db.collection("users").insertOne({ name: MARK, email: "live@real.example", passwordHash: "x", isSuperAdmin: true, memberships: [{ organizationId: org, roleId: role, status: "active" }] })).insertedId;
await db.collection("customers").insertOne({ organizationId: org, name: MARK, email: "client@real.example", createdAt: new Date() });
const contents = async () => { const out: string[] = []; for (const c of await db.listCollections().toArray()) { const docs = await db.collection(c.name).find().sort({ _id: 1 }).toArray(); if (docs.length) out.push(`${c.name}:${JSON.stringify(docs)}`); } return out.sort().join("\n"); };

const folders = () => readdirSync(tmpdir()).filter((f) => /^demo-(db|finance)-/.test(f));
const before = new Set(folders());
let server: ChildProcess;
process.once("exit", () => server?.kill("SIGKILL"));
const boot = async (extra: Record<string, string> = {}) => {
  server = spawn(process.execPath, ["--no-env-file", "src/index.ts"], { env: { ...live, ...extra }, stdio: ["ignore", process.env.SHOW ? "inherit" : "ignore", process.env.SHOW ? "inherit" : "ignore"] });
  for (let i = 0; i < 300; i++) { if (await fetch(`http://127.0.0.1:${PORT}/health`).then((r) => r.ok, () => false)) return; await wait(100); }
  throw new Error("the server did not start");
};
const kids = () => spawnSync("pgrep", ["-P", String(server.pid)]).stdout.toString().trim().split("\n").filter(Boolean);
const pass = (over: object = {}, key = launchKey(live)) => jwt.sign({ aud: "portal-demo", jti: randomUUID(), ...over }, key, { algorithm: "HS256", expiresIn: "5m" });
const ask = async (url: string, o: { method?: string; token?: string; body?: unknown } = {}) => {
  const r = await fetch(url, { signal: AbortSignal.timeout(30_000), method: o.method ?? "GET", headers: { "content-type": "application/json", ...(o.token ? { authorization: `Bearer ${o.token}` } : {}) }, ...(o.body !== undefined ? { body: JSON.stringify(o.body) } : {}) });
  const text = await r.text(); let json: any = null; try { json = JSON.parse(text); } catch { /* a file */ }
  return { status: r.status, text, json };
};
const signIn = (p: string) => ask(`${DEMO}/auth/sso-login`, { method: "POST", token: p, body: { ssoToken: p } });
const isDemo = (t?: string) => (jwt.decode(t ?? "") as { demo?: boolean } | null)?.demo === true;

try {
  section("1 Who gets in");
  await boot();
  const start = await contents();
  check("nothing runs until somebody asks", kids().length === 0);
  check("no pass: refused", (await ask(`${DEMO}/invoices`)).status === 401);
  check("a pass signed with another key: refused", (await signIn(pass({}, "other"))).status === 401);
  const liveToken = jwt.sign({ sub: String(liveUser), org: String(org), role: "admin", perms: ["*"], superAdmin: true }, live.JWT_ACCESS_SECRET!);
  check("the live sign-in used here works on the live server", (await ask(`${BASE}/customers`, { token: liveToken })).text.includes(MARK));
  check("a live sign-in does not start it", (await ask(`${DEMO}/invoices`, { token: liveToken })).status === 401);
  check("still nothing running", kids().length === 0);
  const p = pass(), t0 = Date.now(); let first = await signIn(p), waits = 0;
  while (first.status === 503 && waits++ < 60) { await wait(1000); first = await signIn(p); }
  const token = first.json?.data?.accessToken as string;
  check(`a pass opens it (${((Date.now() - t0) / 1000).toFixed(1)} s from cold, ${waits} times "starting")`, first.status === 200 && token, `${first.status} ${first.text.slice(0, 200)}`);
  check("as the demo's platform super admin, in its own company", first.json?.data?.user?.id === DEMO_ADMIN.id && first.json?.data?.user?.isSuperAdmin === true && first.json?.data?.user?.organizationId === DEMO_ADMIN.orgId);
  check("the sign-in says it is a demo's", isDemo(token));
  check("the same pass a second time: refused", (await signIn(p)).status === 401);
  check("a pass for something else: refused", (await signIn(pass({ aud: "portal" }))).status === 401);
  check("the live server refuses a demo sign-in", (await ask(`${BASE}/invoices`, { token })).status === 401);
  const n = trapped, onLive = await ask(`${BASE}/auth/sso-login`, { method: "POST", body: { ssoToken: pass() } });
  check("the live server refuses a demo pass", onLive.status !== 200 && !onLive.json?.data?.accessToken, String(onLive.status)); trapped = n;
  check("the demo refuses a live sign-in", (await ask(`${DEMO}/invoices`, { token: liveToken })).status === 401);
  check("a refresh gives another demo sign-in", isDemo((await ask(`${DEMO}/auth/refresh`, { method: "POST", body: { refreshToken: first.json.data.refreshToken } })).json?.data?.accessToken));
  for (const x of ["service/users", "integrations/hrms/x", "lms/x", "%73ervice/users", "/service/users", "SERVICE/users", "service%2Fusers", "%zz/users"]) check(`/${x} is not there`, (await ask(`${DEMO}/${x}`, { token })).status === 404);

  section("2 What it shows");
  // Every address the routes answer: their files are named in index.ts, and only their list is read here.
  Object.assign(process.env, { ...live, MONGODB_URI: "mongodb://127.0.0.1:9/none" });
  const index = readFileSync("src/index.ts", "utf8"), file = new Map([...index.matchAll(/import (\w+) from "(\.\/modules\/[^"]+)";/g)].map((m) => [m[1]!, m[2]!]));
  const paths: string[] = [];
  const walk = (stack: any[], base: string) => { for (const l of stack) {
    if (l.route) { if (l.route.methods.get) for (const x of [l.route.path].flat()) paths.push(base + (x === "/" ? "" : x)); }
    else if (l.handle?.stack) walk(l.handle.stack, base + (l.regexp.source === "^\\/?(?=\\/|$)" ? "" : l.regexp.source.replace("^\\/", "/").replace("\\/?(?=\\/|$)", "").replace(/\\\//g, "/")));
  } };
  let mounts = 0;
  for (const [, at, name] of index.matchAll(/api\.use\("([^"]+)", (\w+)\)/g)) { mounts++; walk(((await import(file.get(name!)!.replace("./", "../"))).default as { stack: any[] }).stack, at!); }
  const day = new Date().toISOString().slice(0, 10), from = new Date(Date.now() - 100 * 86_400_000).toISOString().slice(0, 10), month = day.slice(0, 7);
  const firstOf = async (list: string) => { const d = (await ask(`${DEMO}${list}`, { token })).json?.data, rows = Array.isArray(d) ? d : d?.items ?? d?.rows ?? d?.data ?? []; return String(rows[0]?.id ?? rows[0]?._id ?? ""); };
  const named: Record<string, string> = { orgId: DEMO_ADMIN.orgId, invoiceId: await firstOf("/invoices"), customerId: await firstOf("/customers"), employeeId: await firstOf("/payroll/people-report"), txId: "", sessionId: "" };
  const bankId = (await ask(`${DEMO}/bank-accounts`, { token })).json?.data?.find((a: any) => a.accountName === "Main Current Account")?.id; named.txId = await firstOf(`/bank-accounts/${bankId}/transactions`); named.sessionId = await firstOf(`/bank-accounts/${bankId}/reconciliations`);
  const bad: string[] = [], empty: string[] = []; let loaded = 0, leaked = "";
  // The addresses that answer several questions are asked each of them.
  const kinds: Record<string, string[]> = {
    "/reports/controls": ["overview", "approvals", "risks", "liquidity", "expenses", "payroll", "vat", "closing", "audit"].map((x) => `report=${x}`),
    "/reports/financial": ["cashflow", "cash", "receivables", "obligations", "advances", "position"].map((x) => `report=${x}`),
    "/reports/reconciliation": ["bank", "psp", "invoices", "expenses", "payroll", "advances", "historical", "exceptions", "summary"].map((x) => `report=${x}`),
    "/reports/profit-loss/lines": ["income", "invoices", "credit-notes", "bills", "expenses"].map((x) => `line=${x}`), "/reports/management-profit/lines": ["income", "payroll", "expenses"].map((x) => `line=${x}`), "/reports/daily/breakdown": ["income", "expense", "revenue"].map((x) => `kind=${x}`),
    "/dashboard/breakdown": ["revenue", "expenses", "cash_in", "cash_out", "receivables", "overdue"].map((x) => `kind=${x}`), "/approvals/list": ["status=pending", "status=approved"], "/cs-commission": ["kind=bonus", "kind=deposit"], "/tetra-deposits/list": ["status=pending"],
  };
  kinds["/reports/controls/lines"] = kinds["/reports/controls"]!; kinds["/reports/financial/lines"] = kinds["/reports/financial"]!; kinds["/reports/reconciliation/lines"] = kinds["/reports/reconciliation"]!;
  const todo = paths.filter((x) => !/^\/(service|lms|integrations)\b/.test(x)).flatMap((x) => kinds[x]?.map((k) => `${x}?${k}`) ?? [x]), total = todo.length;
  const one = async (asked: string) => {
    const [raw, more] = asked.split("?") as [string, string | undefined];
    let path = raw;
    for (const m of raw.match(/:\w+/g) ?? []) {
      const name = m.slice(1), list = path.slice(0, path.indexOf(m) - 1), special = list === "/crm-commission/invoices" || list === "/cs-commission/invoices" ? named.invoiceId : list === "/bank-accounts" ? bankId : named[name];
      path = path.replace(m, special || (await firstOf(list)) || DEMO_ADMIN.id);
    }
    if (raw === "/search") path += "?q=ma"; else if (raw === "/suggestions") path += "?field=customerName&q=ma";
    const r = await ask(`${DEMO}${path}${path.includes("?") ? "&" : "?"}${more ? `${more}&` : ""}period=${month}&month=${month}&year=${day.slice(0, 4)}&date=${day}${/^\/(approvals|tetra-deposits)\/list/.test(raw) ? "" : `&from=${from}&to=${day}`}&asOf=${day}&asOfDate=${day}&openingDate=${from}&amountMinor=100&currency=AED`, { token }).catch((e: Error) => ({ status: 599, text: "", json: { error: { message: e.message } } }));
    if (r.text.includes(MARK) || r.text.includes("real.example")) leaked = path;
    if (r.status < 300) { loaded++; const d = r.json?.data; if (d === null || (Array.isArray(d) && !d.length) || (Array.isArray(d?.rows) && !d.rows.length) || (Array.isArray(d?.items) && !d.items.length)) empty.push(asked); }
    else bad.push(`${r.status} ${asked} ${r.json?.error?.message ?? r.text.slice(0, 80)}`);
  };
  await Promise.all(Array.from({ length: 6 }, async () => { for (let x = todo.pop(); x; x = todo.pop()) await one(x); }));
  check(`${loaded} of ${total} addresses in ${mounts} areas answer with data`, mounts > 50 && loaded > total * 0.7);
  check("none of it is from the live database", !leaked, leaked);
  console.log(`      not answered:\n${bad.sort().map((b) => `        ${b}`).join("\n")}\n      answered, nothing in it: ${empty.sort().join("  ")}`);
  // 502 and 503 here are another system it is not connected to, said by the page itself.
  check("nothing breaks or hangs", !bad.some((b) => /^(500|599)/.test(b)));
  const accounts = (await ask(`${DEMO}/bank-accounts`, { token })).json?.data as any[];
  let agree = accounts.length === 5;
  for (const a of accounts) { let sum = 0, page = 1, pages = 1; do { const r = (await ask(`${DEMO}/bank-accounts/${a.id}/transactions?page=${page}&pageSize=100`, { token })).json; for (const l of r.data) sum += l.amountMinor; pages = r.meta.pageCount; } while (page++ < pages); if (a.openingBalanceMinor + sum !== a.currentBalanceMinor) agree = false; }
  check("every account's balance is its opening balance and its lines", agree, JSON.stringify(accounts.map((a) => [a.accountName, a.currentBalanceMinor])));
  const invoices: any[] = []; for (let page = 1, pages = 1; page <= pages; page++) { const r = (await ask(`${DEMO}/invoices?page=${page}&pageSize=100`, { token })).json; invoices.push(...r.data); pages = r.meta.pageCount; }
  check(`${invoices.length} invoices: what is paid and what is owed make the total`, invoices.length > 100 && invoices.every((i) => i.amountPaidMinor + i.balanceMinor === i.totalMinor));
  const waiting = (await ask(`${DEMO}/approvals/summary`, { token })).json?.data; 
  check("approvals of several kinds are waiting", waiting?.groups?.filter((g: any) => g.count > 0).length >= 6, JSON.stringify(waiting?.groups?.map((g: any) => [g.type, g.count])));

  section("3 What it changes");
  const made = await ask(`${DEMO}/customers`, { method: "POST", token, body: { name: "Added In Demo", email: "added@client.example", phone: "+971 50 000 9999" } });
  check("a customer can be added", made.status === 201, `${made.status} ${made.text.slice(0, 200)}`);
  check("and is there afterwards", (await ask(`${DEMO}/customers?search=Added%20In%20Demo`, { token })).text.includes("added@client.example"));
  const pending = invoices.find((i) => i.approval?.state === "pending");
  const approved = await ask(`${DEMO}/invoices/${pending?.id}/approval/approve`, { method: "POST", token, body: { references: ["CHECK-1", "CHECK-2"] } });
  check("a sale can be approved, its letter going nowhere", approved.status === 200, `${approved.status} ${approved.text.slice(0, 200)}`);
  const refused = async (path: string, method = "PATCH") => (await ask(`${DEMO}/${path}`, { method, token, body: {} })).status;
  const hex = (id: string) => `%${id.charCodeAt(0).toString(16)}${id.slice(1)}`;
  check("the demo's own account, role and seat cannot be changed", (await Promise.all([refused(`users/${DEMO_ADMIN.id}`), refused(`users/${DEMO_ADMIN.id}`, "DELETE"), refused(`users/${DEMO_ADMIN.id.toUpperCase()}/`), refused(`roles/${DEMO_ADMIN.roleId}`), refused(`roles/${DEMO_ADMIN.roleId}`, "DELETE"), refused(`platform/organizations/${DEMO_ADMIN.orgId}/members/${DEMO_ADMIN.id}`, "DELETE"), refused("auth/reset-password", "POST")])).every((s) => s === 403));
  check("nor with its id written in %-codes", (await Promise.all([refused(`users/${hex(DEMO_ADMIN.id)}`), refused(`users/${hex(DEMO_ADMIN.id)}`, "DELETE"), refused(`roles/${hex(DEMO_ADMIN.roleId)}`, "DELETE"), refused(`platform/organizations/${DEMO_ADMIN.orgId}/members/${hex(DEMO_ADMIN.id)}`, "DELETE")])).every((s) => s === 403));
  const unread = await refused(`users/${DEMO_ADMIN.id}%zz`); check("an address that cannot be read goes nowhere", unread === 404 || unread === 400, String(unread));
  const again = await signIn(pass()); check("the next visitor still gets in", again.json?.data?.user?.isSuperAdmin === true, again.text.slice(0, 200));
  check("the live database is exactly as it was", (await contents()) === start);

  section("4 What it can reach");
  check("nothing was called", trapped === 0, String(trapped));
  const given = demoEnv(1, 2, live);
  check("it is given no live setting", !JSON.stringify(given).includes(MARK) && !JSON.stringify(given).includes(trapUrl));
  const probe = spawn(process.execPath, ["--no-env-file", "-e", `
    await import(${JSON.stringify(`${process.cwd()}/src/demo/child.ts`)});
    const out = [], t = ${JSON.stringify(trapUrl)}, port = Number(new URL(t).port);
    const http = (await import("http")).default, net = (await import("net")).default, tls = (await import("tls")).default, https = await import("https"), http2 = await import("http2");
    const { request } = await import("http"), mailer = (await import("nodemailer")).default, { S3Client, PutObjectCommand } = await import("@aws-sdk/client-s3"), { Resend } = await import("resend"), { Queue } = await import("bullmq");
    const no = (e) => { throw e; };
    const tries = { fetch: () => fetch(t), out: () => fetch("https://example.com"), http: () => new Promise((r, j) => http.get(t, r).on("error", j)), named: () => new Promise((r, j) => request(t, r).on("error", j).end()),
      https: () => new Promise((r, j) => https.get("https://example.com", r).on("error", j)), http2: () => new Promise((r, j) => http2.connect(t, r).on("error", j)), net: () => new Promise((r, j) => net.connect(port, "127.0.0.1", r).on("error", j)), socket: () => new Promise((r, j) => new net.Socket().connect({ port, host: "127.0.0.1" }, r).on("error", j)), tls: () => new Promise((r, j) => tls.connect(443, "example.com", r).on("error", j)), ws: () => new Promise((r, j) => { const w = new WebSocket(t.replace("http", "ws")); w.onopen = r; w.onerror = j; }),
      mail: () => mailer.createTransport({ host: "127.0.0.1", port, connectionTimeout: 3000, greetingTimeout: 3000 }).sendMail({ from: "a@b.example", to: "c@d.example", text: "x" }), files: () => new S3Client({ region: "auto", endpoint: t, forcePathStyle: true, maxAttempts: 1, credentials: { accessKeyId: "a", secretAccessKey: "b" } }).send(new PutObjectCommand({ Bucket: "b", Key: "k", Body: "x" })), resend: () => new Resend("re_x").emails.send({ from: "a@b.example", to: "c@d.example", subject: "x", text: "x" }).then((r) => r.error ? no(r.error) : r),
      queue: () => { const q = new Queue("x", { connection: { host: "127.0.0.1", port, maxRetriesPerRequest: 1, retryStrategy: () => null } }); q.on("error", () => {}); return q.waitUntilReady(); } };
    process.on("uncaughtException", () => {}); process.on("unhandledRejection", () => {});
    for (const [k, f] of Object.entries(tries)) out.push(k + "=" + (await Promise.race([Promise.resolve().then(f).then(() => "WENT", () => "refused"), new Promise((r) => setTimeout(r, 6000, "refused(waited)"))])));
    console.log(out.join(" ")); process.exit(0);`], { env: demoEnv(1, 2, live), stdio: ["pipe", "pipe", "inherit"] });
  const said = await new Promise<string>((r) => { let out = ""; probe.stdout!.on("data", (d) => { out += d; }); probe.once("exit", () => r(out.trim())); setTimeout(() => probe.kill(), 60_000).unref(); });
  check(`every way of calling out is refused: ${said}`, said.split(" ").length === 14 && !said.includes("WENT") && trapped === 0, String(trapped));
  const wrong = spawnSync(process.execPath, ["--no-env-file", "src/index.ts"], { env: { ...given, MONGODB_URI: uri }, timeout: 15_000 });
  check("given another database, it does not start", wrong.status === 1);
  const all = kids(); check("it is running beside the server", all.length >= 2);
  server!.kill("SIGKILL"); await wait(5000);
  check("the server killed outright: the demo and its database go too", all.every((k) => spawnSync("kill", ["-0", k]).status !== 0));
  const kept = folders().filter((f) => !before.has(f) && /^demo-db-/.test(f)); check("its data is gone", kept.length === 0, kept.join(" "));
  await boot({ DEMO_INSIDE: "off" });
  check("DEMO_INSIDE=off: not there", (await signIn(pass())).status === 404);
  check("and the live server is there without it", (await ask(`${BASE}/customers`, { token: liveToken })).status === 200);
} catch (err) { failures++; console.error(err); } finally { server!.kill("SIGKILL"); trap.close(); await mongoose.disconnect(); }
console.log(`\n${checks - failures}/${checks} passed`);
process.exit(failures ? 1 : 0);
