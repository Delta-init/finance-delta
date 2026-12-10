/**
 * The Logs page (the user, 2026-12-10): the request logger (activity-log.middleware) on a small server of its own,
 * and the list the page reads (activity-log.service), against a scratch database.
 *
 * What it proves:
 *   - a change is a line — who, type, action, the record's number and name off the answer — and a read is none;
 *   - a refusal is a line too, with what the server said; what was typed (a password) is never kept;
 *   - a decision is filed by what was decided; a portal's call is filed under the portal;
 *   - a refused sign-in keeps the address tried; a stranger's unsigned call is no line;
 *   - a line that cannot be written never fails the request;
 *   - the list: one organization never sees another's; each filter; search by number, name and person.
 *
 * Run through scripts/activity-log-e2e.sh (throwaway mongod, no .env anywhere).
 */
import express from "express";
import mongoose, { Types } from "mongoose";

const uri = process.env.MONGODB_URI ?? "";
if (!/^mongodb:\/\/127\.0\.0\.1:\d+\//.test(uri) || !/e2e/i.test(uri)) {
  console.error(`Refusing to run: MONGODB_URI must be a scratch e2e database on 127.0.0.1, got "${uri}"`);
  process.exit(1);
}
const { ActivityLog } = await import("../modules/activity-log/activity-log.model");
const { activityLogger } = await import("../modules/activity-log/activity-log.middleware");
const svc = await import("../modules/activity-log/activity-log.service");
const { User } = await import("../modules/user/user.model");

let failures = 0, checks = 0;
function check(label: string, ok: boolean, detail = "") {
  checks++;
  if (ok) console.log(`  \x1b[32m✓\x1b[0m ${label}`);
  else { failures++; console.log(`  \x1b[31m✗ ${label}${detail ? ` — ${detail}` : ""}\x1b[0m`); }
}
const step = (s: string) => console.log(`\n\x1b[1m${s}\x1b[0m`);

await mongoose.connect(uri);
if (mongoose.connection.host !== "127.0.0.1") { console.error("Refusing: not 127.0.0.1"); process.exit(1); }
await mongoose.connection.db!.dropDatabase();
await ActivityLog.init();

const ORG = new Types.ObjectId(), OTHER_ORG = new Types.ObjectId();
const ANNA = new Types.ObjectId(), BEN = new Types.ObjectId();
await User.collection.insertMany([
  { _id: ANNA, name: "Anna Accounts", email: "anna@example.test" },
  { _id: BEN, name: "Ben Books", email: "ben@example.test" },
]);
const ID = String(new Types.ObjectId());

// A small server: the logger before every route, as in index.ts; "x-user" stands in for the session.
const app = express();
app.use(express.json());
const api = express.Router();
api.use(activityLogger);
api.use((req, _res, next) => {
  const who = String(req.headers["x-user"] ?? "");
  if (who) req.auth = { userId: who, organizationId: String(req.headers["x-org"] ?? ORG), role: "admin", permissions: ["*"], isSuperAdmin: false };
  next();
});
const needUser: express.RequestHandler = (req, res, next) => (req.auth ? next() : void res.status(401).json({ error: { code: "UNAUTHENTICATED", message: "Missing token" } }));
api.get("/invoices", needUser, (_req, res) => void res.json({ data: [] }));
api.post("/invoices", needUser, (_req, res) => void res.status(201).json({ data: { id: ID, invoiceNumber: "IN-00001", customerName: "Client One" } }));
api.patch("/invoices/:id", needUser, (_req, res) => void res.json({ data: { invoice: { invoiceNumber: "IN-00001", customerName: "Client One" } } }));
api.post("/invoices/:id/payments", needUser, (_req, res) => void res.status(422).json({ error: { code: "VALIDATION_ERROR", message: "A reference is needed" } }));
api.delete("/expenses/:id", needUser, (_req, res) => void res.json({ data: { ok: true } }));
api.post("/tetra-deposits/:id/decision", needUser, (_req, res) => void res.json({ data: { number: "FR-7" } }));
api.post("/auth/login", (req, res) =>
  req.body.password === "right"
    ? void res.json({ data: { user: { id: String(ANNA), name: "Anna Accounts", organizationId: String(ORG) }, accessToken: "t" } })
    : void res.status(401).json({ error: { code: "UNAUTHENTICATED", message: "Wrong email or password" } }));
api.post("/integrations/enrolments", (req, res) =>
  req.headers["x-signed"] ? void res.json({ data: { invoiceNumber: "IN-00002", customerName: "Client Two", organizationId: String(ORG) } }) : void res.status(401).json({ error: { code: "UNAUTHENTICATED", message: "Unauthorized" } }));
api.post("/integrations/enrolments/status", (_req, res) => void res.json({ data: [] }));
app.use("/api/v1", api);
const server = app.listen(0);
const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/v1`;

const call = (method: string, path: string, headers: Record<string, string> = {}, body?: unknown) =>
  fetch(base + path, { method, headers: { "content-type": "application/json", ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) });
const anna = { "x-user": String(ANNA) }, ben = { "x-user": String(BEN) };
/** The line is written after the answer has gone: wait for the count to get there. */
async function lines(n: number) {
  for (let i = 0; i < 100; i++) {
    if ((await ActivityLog.countDocuments()) >= n) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  await new Promise((r) => setTimeout(r, 60));
  return ActivityLog.find().sort({ _id: 1 }).lean();
}

step("1. A change is a line; a read is none");
await call("GET", "/invoices", anna);
await call("POST", "/invoices", anna, { customerName: "Client One" });
let all = await lines(1);
check("one line, for the add", all.length === 1, `${all.length}`);
check("who, type, action", String(all[0]?.actorId) === String(ANNA) && all[0]?.type === "invoices" && all[0]?.action === "added" && all[0]?.actorKind === "user");
check("the record's number and name off the answer", all[0]?.ref === "IN-00001" && all[0]?.about === "Client One");
check("its organization; it went through", String(all[0]?.organizationId) === String(ORG) && all[0]?.ok === true && all[0]?.status === 201);

step("2. A change by id, a refusal, a deletion, a decision");
await call("PATCH", `/invoices/${ID}`, anna, { notes: "x" });
await call("POST", `/invoices/${ID}/payments`, ben, { amount: 1 });
await call("DELETE", `/expenses/${ID}`, ben);
await call("POST", `/tetra-deposits/${ID}/decision`, anna, { decision: "rejected", reason: "wrong receipt" });
all = await lines(5);
check("five lines", all.length === 5, `${all.length}`);
check("the change: ids out of the route, the record kept, number from inside the answer", all[1]?.path === "invoices/:id" && all[1]?.recordId === ID && all[1]?.action === "changed" && all[1]?.ref === "IN-00001");
check("the refusal: kept, with what the server said", all[2]?.ok === false && all[2]?.status === 422 && all[2]?.error === "A reference is needed" && all[2]?.action === "paid");
check("the deletion", all[3]?.type === "expenses" && all[3]?.action === "deleted" && String(all[3]?.actorId) === String(BEN));
check("the decision, by what was decided", all[4]?.type === "cs_portal" && all[4]?.action === "rejected" && all[4]?.ref === "FR-7");

step("3. Signing in; the portals; strangers");
await call("POST", "/auth/login", {}, { email: "Anna@Example.test", password: "right" });
await call("POST", "/auth/login", {}, { email: "anna@example.test", password: "wrong-secret" });
await call("POST", "/integrations/enrolments", { "x-signed": "1" }, { source: "Sales CRM" });
await call("POST", "/integrations/enrolments", {}, { source: "Sales CRM" });
await call("POST", "/integrations/enrolments/status", { "x-signed": "1" }, { ids: [] });
await call("POST", "/invoices", {}, {});
all = await lines(8);
check("eight lines: the unsigned portal call, the portal's question and the stranger's are none", all.length === 8, `${all.length}`);
check("a sign-in is the person's, in their organization", all[5]?.type === "sign_in" && all[5]?.action === "signed_in" && String(all[5]?.actorId) === String(ANNA) && String(all[5]?.organizationId) === String(ORG));
check("a refused sign-in keeps the address tried", all[6]?.ok === false && all[6]?.actorKind === "unknown" && all[6]?.actorName === "anna@example.test" && all[6]?.organizationId === null);
check("the portal's call, under its name, in the organization it landed in", all[7]?.actorKind === "portal" && all[7]?.actorName === "Sales CRM" && all[7]?.type === "portals" && all[7]?.ref === "IN-00002" && String(all[7]?.organizationId) === String(ORG));
check("nothing typed is kept anywhere", !JSON.stringify(all).includes("wrong-secret") && !JSON.stringify(all).includes("wrong receipt"));

step("4. A line that cannot be written never fails the request");
const create = ActivityLog.create.bind(ActivityLog);
(ActivityLog as unknown as { create: unknown }).create = () => Promise.reject(new Error("database away"));
const res = await call("POST", "/invoices", anna, {});
(ActivityLog as unknown as { create: unknown }).create = create;
check("the add still answers 201", res.status === 201);
check("and no line was written", (await lines(8)).length === 8);

step("5. The list the page reads");
await call("POST", "/invoices", { ...ben, "x-org": String(OTHER_ORG) }, {});
await lines(9);
const q = { page: 1, pageSize: 25 };
const mine = await svc.listActivityLogs(String(ORG), q);
const theirs = await svc.listActivityLogs(String(OTHER_ORG), q);
check("mine: my eight, newest first — never the other organization's", mine.meta.total === 8 && mine.rows[0]?.actorName === "Sales CRM", `${mine.meta.total}`);
check("theirs: their one and the refused sign-in that belongs to nobody", theirs.meta.total === 2, `${theirs.meta.total}`);
check("a person's name is read from the user", mine.rows.some((r) => r.actorName === "Anna Accounts") && mine.rows.some((r) => r.actorName === "Ben Books"));
const total = async (f: Record<string, unknown>) => (await svc.listActivityLogs(String(ORG), { ...q, ...f } as never)).meta.total;
check("by type", (await total({ type: "invoices" })) === 3 && (await total({ type: "sign_in" })) === 2);
check("by action", (await total({ action: "deleted" })) === 1 && (await total({ action: "rejected" })) === 1);
check("by person, and the portals", (await total({ actor: String(BEN) })) === 2 && (await total({ actor: "portal" })) === 1);
check("by result", (await total({ result: "refused" })) === 2 && (await total({ result: "ok" })) === 6);
check("together", (await total({ type: "invoices", actor: String(ANNA) })) === 2 && (await total({ type: "invoices", result: "refused" })) === 1);
const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Dubai" }).format(new Date());
check("by day (Dubai)", (await total({ from: today, to: today })) === 8 && (await total({ to: "2020-01-01" })) === 0);
check("search: a number, a client, a person", (await total({ search: "IN-00002" })) === 1 && (await total({ search: "client one" })) === 2 && (await total({ search: "ben" })) === 2);
const people = await svc.activityLogPeople(String(ORG));
check("the By filter's people: those with a line here", people.map((p) => p.name).join() === "Anna Accounts,Ben Books", people.map((p) => p.name).join());

server.close();
await mongoose.disconnect();
console.log(`\n${failures ? "\x1b[31m" : "\x1b[32m"}${checks - failures}/${checks} checks passed\x1b[0m`);
process.exit(failures ? 1 : 0);
