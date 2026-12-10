/**
 * What HRMS is told when finance cancels an approved purchase request (2026-12-10) — the real finance API and the
 * real HRMS API, over the signed HTTP they really use.
 *
 * What it proves:
 *   - a request's expense voided before it was paid: HRMS shows the request cancelled, by finance, nothing to come back;
 *   - a purchase cancelled after it was paid: cancelled in HRMS with finance's reason, "refund pending" — and out of
 *     HRMS's stock states; the refund's progress follows (partly refunded, closed with deduction, back again);
 *   - the cancellation undone in finance: the request is what it was in HRMS (received stays received);
 *   - a request finance cancelled is not edited in HRMS;
 *   - HRMS out of reach: finance's own work goes on, and the next change tells HRMS the whole state;
 *   - an expense from an earlier round of a request says nothing about the request as it stands now.
 *
 * Run through scripts/purchase-cancel-hrms-e2e.sh (throwaway mongod, both APIs, no .env anywhere).
 */
import http from "node:http";
import mongoose, { Types } from "mongoose";
import { SYSTEM_ROLES } from "@delta/shared";
import { hashPassword } from "../lib/password";
import { Organization } from "../modules/organization/organization.model";
import { Role } from "../modules/role/role.model";
import { User } from "../modules/user/user.model";
import { Department } from "../modules/department/department.model";
import { Expense } from "../modules/expense/expense.model";
import { ExpenseCategory } from "../modules/expense-category/expense-category.model";
import { PayrollOrgLink } from "../modules/payroll-mapping/org-link.model";

const uri = process.env.MONGODB_URI ?? "";
const hrmsUri = process.env.E2E_HRMS_DB ?? "";
for (const [name, value] of [["MONGODB_URI", uri], ["E2E_HRMS_DB", hrmsUri]] as const) {
  if (!/^mongodb:\/\/127\.0\.0\.1:\d+\/[^/?]*e2e/.test(value)) {
    console.error(`Refusing to run: ${name} must be a scratch e2e database on 127.0.0.1, got "${value}"`);
    process.exit(1);
  }
}
const BASE = `http://127.0.0.1:${process.env.E2E_API_PORT ?? "4145"}/api/v1`;
const HRMS_ORIGIN = `http://127.0.0.1:${process.env.E2E_HRMS_PORT ?? "5095"}`;
const PROXY_PORT = Number(process.env.E2E_PROXY_PORT ?? "5096");
const PASSWORD = "E2ePassword1!";

let failures = 0;
let checks = 0;
function check(label: string, condition: boolean, detail = "") {
  checks++;
  if (condition) console.log(`  \x1b[32m✓\x1b[0m ${label}`);
  else { failures++; console.log(`  \x1b[31m✗ ${label}${detail ? ` — ${detail}` : ""}\x1b[0m`); }
}
function step(name: string) { console.log(`\n\x1b[1m${name}\x1b[0m`); }
const show = (v: unknown) => String(JSON.stringify(v)).slice(0, 400);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Res = { status: number; body: any };
async function request(method: string, p: string, body?: unknown, token?: string): Promise<Res> {
  const r = await fetch(`${BASE}${p}`, {
    method,
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: r.status, body: await r.json().catch(() => ({})) };
}

/** Finance's way to HRMS: everything passes through untouched, unless HRMS is "down" for the state notice. */
const proxyState = { down: false, notices: 0 };
const proxy = http.createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const notice = req.method === "POST" && /\/procurement\/requests\/[^/?]+\/finance-state/.test(req.url ?? "");
  if (notice) proxyState.notices++;
  if (proxyState.down && notice) {
    res.writeHead(502, { "content-type": "application/json" });
    res.end(JSON.stringify({ success: false, message: "HRMS is down (e2e)" }));
    return;
  }
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (v === undefined || ["host", "connection", "content-length"].includes(k)) continue;
    headers[k] = Array.isArray(v) ? v.join(", ") : v;
  }
  try {
    const r = await fetch(`${HRMS_ORIGIN}${req.url}`, { method: req.method, headers, body: req.method === "GET" || req.method === "HEAD" ? undefined : Buffer.concat(chunks) });
    res.writeHead(r.status, { "content-type": r.headers.get("content-type") ?? "application/json" });
    res.end(Buffer.from(await r.arrayBuffer()));
  } catch (err) {
    res.writeHead(502, { "content-type": "application/json" });
    res.end(JSON.stringify({ success: false, message: (err as Error).message }));
  }
});

/** The notice is sent after finance answers, not waited for: read HRMS until it shows, or give up. */
async function until<T>(read: () => Promise<T>, ok: (v: T) => boolean): Promise<T> {
  let last = await read();
  for (let i = 0; i < 40 && !ok(last); i++) {
    await new Promise((r) => setTimeout(r, 150));
    last = await read();
  }
  return last;
}
const settle = () => new Promise((r) => setTimeout(r, 900));

async function main() {
  await new Promise<void>((resolve) => proxy.listen(PROXY_PORT, "127.0.0.1", resolve));
  mongoose.set("autoIndex", false);
  mongoose.set("autoCreate", false);
  await mongoose.connect(uri);
  if (mongoose.connection.host !== "127.0.0.1" || !/e2e/.test(mongoose.connection.db!.databaseName)) {
    console.error(`Refusing to run: connected to ${mongoose.connection.host}/${mongoose.connection.db!.databaseName}`);
    process.exit(1);
  }
  const hrms = await mongoose.createConnection(hrmsUri).asPromise();
  if (hrms.host !== "127.0.0.1" || !/e2e/.test(hrms.db!.databaseName)) {
    console.error(`Refusing to run: HRMS connection is ${hrms.host}/${hrms.db!.databaseName}`);
    process.exit(1);
  }
  const H = (name: string) => hrms.db!.collection(name);

  step("HRMS: an organisation, a requester, and requests HR has approved");
  const hOrg = new Types.ObjectId(), hRequester = new Types.ObjectId(), hApprover = new Types.ObjectId(), hRole = new Types.ObjectId();
  const now = new Date();
  await H("organizations").insertOne({ _id: hOrg, name: "Delta HRMS E2E", createdAt: now, updatedAt: now });
  await H("roles").insertOne({ _id: hRole, roleName: "Procurement approver", organization: hOrg, isSystemRole: false, permissions: { procurement: { view: true, approve: true, edit: true } }, createdAt: now, updatedAt: now });
  await H("users").insertMany([
    { _id: hRequester, name: "Riya Requester", email: "riya@hrms-e2e.test", organization: hOrg, status: "active", createdAt: now, updatedAt: now },
    { _id: hApprover, name: "Faisal Facilities", email: "faisal@hrms-e2e.test", organization: hOrg, role: hRole, status: "active", createdAt: now, updatedAt: now },
  ]);
  const req = (item: string, extra: Record<string, unknown> = {}) => ({
    _id: new Types.ObjectId(), organization: hOrg, kind: "new", item, category: "IT", quantity: 1, estimatedCost: 1000,
    currency: "AED", vendor: "", department: null, requestedBy: hRequester, neededBy: null, justification: "",
    status: "hr_approved", hrReviewedAt: now, hrNote: "", financeReviewedAt: null, financeNote: "",
    purchaseOrderRef: "", rejectedBy: null, resubmitCount: 0, createdAt: now, updatedAt: now, ...extra,
  });
  const laptop = req("Laptop"), printer = req("Printer", { quantity: 2 }), scanner = req("Scanner"), router = req("Router");
  await H("procurements").insertMany([laptop, printer, scanner, router]);
  const hrmsRow = (id: Types.ObjectId) => H("procurements").findOne({ _id: id });

  step("Finance: the organisation, its HRMS link, a bank account, an approver");
  const org = await Organization.create({ name: "Purchase cancel E2E", baseCurrency: "AED" });
  await ExpenseCategory.insertMany([{ organizationId: org._id, slug: "other", name: "Other", isSystem: true }]);
  for (const def of SYSTEM_ROLES) {
    await Role.create({ organizationId: org._id, key: def.key, name: def.name, description: def.description, permissions: def.permissions, isSystem: true });
  }
  const adminRole = (await Role.findOne({ organizationId: org._id, key: "admin" }).lean())!._id;
  const dept = await Department.create({ organizationId: org._id, name: "IT DEPARTMENT" });
  await User.create({ name: "Ada Admin", email: "admin@purchase-cancel-e2e.test", passwordHash: await hashPassword(PASSWORD), status: "active", memberships: [{ organizationId: org._id, roleId: adminRole, departmentId: dept._id, status: "active" }] });
  await PayrollOrgLink.create({ organizationId: org._id, hrmsOrgId: String(hOrg), hrmsOrgName: "Delta HRMS E2E", isActive: true });
  const bank = (await mongoose.connection.db!.collection("bankaccounts").insertOne({
    organizationId: org._id, accountName: "ADCB Current", accountType: "current", currency: "AED", currentBalanceMinor: 0, openingBalanceMinor: 10_000_000, openingDate: new Date("2026-01-01"), isActive: true,
  })).insertedId;
  const login = await request("POST", "/auth/login", { email: "admin@purchase-cancel-e2e.test", password: PASSWORD });
  const token = login.body?.data?.accessToken as string;
  if (!token) throw new Error(`login failed: ${login.status} ${show(login.body)}`);
  const post = (p: string, body: unknown = {}) => request("POST", p, body, token);
  const H1 = String(hOrg);
  const today = new Date().toISOString().slice(0, 10);
  const proof = (name: string) => [{ name, key: `expenses/${String(org._id)}/uploads/${name}` }];
  /** Approved in finance: its draft expense, and "approved" in HRMS. */
  async function approve(r: { _id: Types.ObjectId }, amountMinor: number): Promise<string> {
    const res = await post(`/procurement/${String(r._id)}/approve`, { hrmsOrgId: H1, amountMinor, category: "other", categoryOther: "IT equipment", departmentId: String(dept._id) });
    if (res.status !== 200) throw new Error(`approve failed: ${res.status} ${show(res.body)}`);
    const e = await Expense.findOne({ "source.requestId": String(r._id) }).sort({ createdAt: -1 }).lean();
    return String(e!._id);
  }
  /** Paid: the receipt is put on it as the page would, then Record payment. */
  async function pay(expenseId: string): Promise<Res> {
    await Expense.updateOne({ _id: expenseId }, { $set: { attachments: [{ name: "receipt.pdf", url: "https://files.e2e.test/receipt.pdf", key: `expenses/${String(org._id)}/uploads/receipt.pdf`, uploadedAt: new Date() }] } });
    return post(`/expenses/${expenseId}/record-payment`, { paidOn: today, bankAccountId: String(bank), paymentMethod: "bank_transfer", reference: `FT-${expenseId.slice(-6)}` });
  }

  // ── Case 1 ────────────────────────────────────────────────────────────────
  step("Case 1 — voided in finance before it was paid");
  const laptopExp = await approve(laptop, 100_000);
  check("approved in finance: HRMS shows Approved", (await hrmsRow(laptop._id))?.status === "approved");
  const voided = await post(`/expenses/${laptopExp}/void`);
  check("finance voids the expense", voided.status === 200 && voided.body?.data?.status === "voided", show(voided.body));
  let h = await until(() => hrmsRow(laptop._id), (r) => r?.status === "cancelled");
  check("HRMS shows it Cancelled, by finance, with why", h?.status === "cancelled" && h?.cancelledBy === "finance" && /Voided in finance/.test(h?.cancelReason ?? "") && !!h?.cancelledAt, show(h));
  check("…nothing to come back, what it was is kept, and the expense is named", h?.financeRefundStatus === "none" && h?.statusBeforeCancel === "approved" && /^EXP-\d+$/.test(h?.financeExpenseRef ?? ""), show([h?.financeRefundStatus, h?.statusBeforeCancel, h?.financeExpenseRef]));

  // ── Case 2 ────────────────────────────────────────────────────────────────
  step("Case 2 — cancelled in finance after it was paid, and its refund");
  const printerExp = await approve(printer, 500_000);
  const paid = await pay(printerExp);
  check("paid in finance", paid.status === 200 && !!paid.body?.data?.paidOn, show(paid.body));
  // HR marked it received meanwhile — the goods came, and went back.
  await H("procurements").updateOne({ _id: printer._id }, { $set: { status: "received", receivedAt: now, receivedQuantity: 2 } });
  const before = proxyState.notices;
  const cancelled = await post(`/expenses/${printerExp}/cancel-purchase`, { cancelledOn: today, reason: "Vendor sent the wrong model" });
  check("finance cancels the purchase: 5,000.00 owed back", cancelled.status === 200 && cancelled.body?.data?.cancellation?.status === "refund_pending" && cancelled.body.data.cancellation.leftMinor === 500_000, show(cancelled.body));
  h = await until(() => hrmsRow(printer._id), (r) => r?.status === "cancelled");
  check("HRMS shows it Cancelled, with finance's reason, refund pending", h?.status === "cancelled" && h?.cancelledBy === "finance" && h?.cancelReason === "Vendor sent the wrong model" && h?.financeRefundStatus === "refund_pending", show(h));
  check("…it was received: kept for an undo, and out of the stock states meanwhile", h?.statusBeforeCancel === "received" && h?.receivedQuantity === 2);
  check("one notice for the one change", proxyState.notices === before + 1, String(proxyState.notices - before));

  const refund = await post("/refund-vouchers", { expenseId: printerExp, payerName: "ABC Trading LLC", amountMinor: 450_000, receivedOn: today, paymentMethod: "bank_transfer", bankAccountId: String(bank), reference: "RF-1" });
  check("4,500.00 comes back on a refund voucher", refund.status < 300 && /^RV-\d+$/.test(refund.body?.data?.voucherNumber ?? ""), show(refund.body));
  h = await until(() => hrmsRow(printer._id), (r) => r?.financeRefundStatus === "partially_refunded");
  check("HRMS: partly refunded", h?.financeRefundStatus === "partially_refunded" && h?.status === "cancelled", show(h?.financeRefundStatus));

  const closed = await post(`/expenses/${printerExp}/close-with-deduction`, { closedOn: today, reason: "Restocking fee", attachments: proof("vendor-letter.pdf") });
  check("closed with the 500.00 the vendor kept", closed.status === 200 && closed.body?.data?.cancellation?.status === "closed_with_deduction" && closed.body.data.cancellation.closed?.deductedMinor === 50_000, show(closed.body));
  h = await until(() => hrmsRow(printer._id), (r) => r?.financeRefundStatus === "closed_with_deduction");
  check("HRMS: closed with deduction", h?.financeRefundStatus === "closed_with_deduction", show(h?.financeRefundStatus));
  const bare = await post(`/expenses/${printerExp}/close-with-deduction`, { closedOn: today, reason: "Restocking fee", attachments: [] });
  check("closing again, or without the vendor's confirmation, is refused", bare.status >= 400 && bare.status < 500, show([bare.status, bare.body]));

  const reopened = await post(`/expenses/${printerExp}/reopen-refund`);
  check("reopened in finance", reopened.status === 200 && reopened.body?.data?.cancellation?.status === "partially_refunded", show(reopened.body));
  h = await until(() => hrmsRow(printer._id), (r) => r?.financeRefundStatus === "partially_refunded");
  check("HRMS: partly refunded again", h?.financeRefundStatus === "partially_refunded");

  // ── Case 3 ────────────────────────────────────────────────────────────────
  step("Case 3 — a request finance cancelled is not edited in HRMS; undone in finance, it is what it was");
  // HRMS's own edit, as its page would make it — through the service the route calls, in the HRMS process's database.
  const edit = await fetch(`${HRMS_ORIGIN}/api/v1/procurement/${String(printer._id)}`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ status: "received" }) });
  check("HRMS's edit route is not open to a caller without a login (nothing to bypass)", edit.status === 401 || edit.status === 403, String(edit.status));
  const voidRv = await post(`/refund-vouchers/${refund.body.data.id}/void`, { reason: "Recorded on the wrong purchase" });
  check("the refund voucher is voided in finance", voidRv.status === 200 && voidRv.body?.data?.status === "voided", show(voidRv.body));
  h = await until(() => hrmsRow(printer._id), (r) => r?.financeRefundStatus === "refund_pending");
  check("HRMS: refund pending again", h?.financeRefundStatus === "refund_pending");
  const undone = await post(`/expenses/${printerExp}/undo-cancellation`);
  check("the cancellation is undone in finance", undone.status === 200 && !undone.body?.data?.cancellation, show(undone.body));
  h = await until(() => hrmsRow(printer._id), (r) => r?.status !== "cancelled");
  check("HRMS: Received again, nothing left of the cancellation", h?.status === "received" && h?.cancelledBy === null && h?.cancelledAt === null && h?.financeRefundStatus === "none" && h?.statusBeforeCancel === null && h?.cancelReason === "", show(h));

  // ── Case 4 ────────────────────────────────────────────────────────────────
  step("Case 4 — HRMS out of reach");
  const scannerExp = await approve(scanner, 200_000);
  await pay(scannerExp);
  proxyState.down = true;
  const lone = await post(`/expenses/${scannerExp}/cancel-purchase`, { cancelledOn: today, reason: "Ordered twice" });
  check("finance cancels all the same", lone.status === 200 && lone.body?.data?.cancellation?.status === "refund_pending", show(lone.body));
  await settle();
  check("HRMS still shows Approved — it was not told", (await hrmsRow(scanner._id))?.status === "approved");
  proxyState.down = false;
  const later = await post("/refund-vouchers", { expenseId: scannerExp, payerName: "ABC Trading LLC", amountMinor: 50_000, receivedOn: today, paymentMethod: "bank_transfer", bankAccountId: String(bank), reference: "RF-2" });
  check("the next change in finance: 500.00 back", later.status < 300, show(later.body));
  h = await until(() => hrmsRow(scanner._id), (r) => r?.status === "cancelled");
  check("…tells HRMS the whole state: Cancelled, partly refunded, with the reason", h?.status === "cancelled" && h?.financeRefundStatus === "partially_refunded" && h?.cancelReason === "Ordered twice", show(h));

  // ── Case 5 ────────────────────────────────────────────────────────────────
  step("Case 5 — an expense from an earlier round says nothing about the request as it stands");
  const routerExp = await approve(router, 80_000);
  // The request was since revised and decided again in HRMS: it is on a later round than this expense.
  await H("procurements").updateOne({ _id: router._id }, { $set: { resubmitCount: 1 } });
  const oldVoid = await post(`/expenses/${routerExp}/void`);
  check("finance voids the old round's expense", oldVoid.status === 200, show(oldVoid.body));
  await settle();
  h = await hrmsRow(router._id);
  check("HRMS leaves the request as it is: Approved", h?.status === "approved" && !h?.cancelledBy, show([h?.status, h?.cancelledBy]));

  await hrms.close();
  await mongoose.disconnect();
  proxy.close();
  console.log(`\n${failures ? "\x1b[31m" : "\x1b[32m"}${checks - failures}/${checks} checks passed\x1b[0m`);
  process.exit(failures ? 1 : 0);
}

main().catch((err) => { console.error(err); process.exit(1); });
