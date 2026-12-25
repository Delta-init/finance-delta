/**
 * GET /api/v1/service/reports/refund-facts, on a scratch database. Run through scripts/refund-facts-e2e.sh.
 */
import express from "express";
import mongoose, { Types } from "mongoose";

const uri = process.env.MONGODB_URI ?? "";
if (!/^mongodb:\/\/127\.0\.0\.1:\d+\//.test(uri) || !/e2e/i.test(uri)) { console.error("Refusing: a scratch e2e database on 127.0.0.1 only"); process.exit(1); }
const router = (await import("../modules/integrations/portal.routes")).default;
let checks = 0, failures = 0;
const check = (l: string, ok: boolean, d: unknown = "") => { checks++; if (!ok) failures++; console.log(`  ${ok ? "✓" : "✗"} ${l}${ok ? "" : ` — ${JSON.stringify(d)?.slice(0, 500)}`}`); };
await mongoose.connect(uri);
const db = mongoose.connection.db!;
await db.dropDatabase();
const A = new Types.ObjectId(), B = new Types.ObjectId();
await db.collection("organizations").insertMany([{ _id: A, name: "A", baseCurrency: "AED" }, { _id: B, name: "B", baseCurrency: "INR" }]);
const v = (o: Types.ObjectId, status: string, day: string, amountMinor: number, currency = "AED") => ({ organizationId: o, voucherNumber: `${status}${day}${amountMinor}`, status, invoiceId: new Types.ObjectId(), invoiceNumber: "SECRET", customerName: "SECRET", payeeName: "SECRET", notes: "SECRET", bankAccountName: "SECRET", paidOn: new Date(`${day}T00:00:00Z`), paymentMethod: "cash", currency, amountMinor, updatedAt: new Date() });
await db.collection("customerrefunds").insertMany([v(A, "paid", "2026-09-01", 1000), v(A, "pending", "2026-09-30", 2000), v(A, "paid", "2026-10-01", 3000), v(B, "paid", "2026-09-05", 4000, "INR")]);
const app = express();
app.use("/s", router);
app.use((e: any, _q: any, r: any, _n: any) => r.status(e.status ?? e.statusCode ?? 500).json({ error: { code: e.code } }));
const server = app.listen(0, "127.0.0.1");
await new Promise((r) => server.once("listening", r));
const call = async (q: string, secret = process.env.ROOT_ERP_SECRET!, method = "GET") => { const r = await fetch(`http://127.0.0.1:${(server.address() as any).port}/s/reports/refund-facts?${q}`, { method, headers: { "x-portal-secret": secret } }); return { status: r.status, body: (await r.json().catch(() => null)) as any }; };
const w = "from=2026-09-01&to=2026-09-30", before = JSON.stringify(await db.collection("customerrefunds").find().toArray());
const a = await call(`org=${A}&${w}`);
check("this organization's vouchers of the days, each with its state", a.status === 200 && a.body.data.rows.map((r: any) => `${r.status} ${r.amountMinor} ${r.currency}`).join() === "paid 1000 AED,pending 2000 AED", a);
check("another organization's stay in their own currency", (await call(`org=${B}&${w}`)).body.data.rows[0].currency === "INR");
check("no customer, payee, note or bank", !JSON.stringify(a.body).includes("SECRET"));
const p = await call(`org=${A}&${w}&limit=1`), p2 = await call(`org=${A}&${w}&limit=1&cursor=${p.body.data.nextCursor}`);
check("two pages, none twice", p.body.data.rows[0].id !== p2.body.data.rows[0].id && p2.body.data.nextCursor === null);
check("a wrong secret is refused", (await call(`org=${A}&${w}`, "nope")).status === 401);
check("no organization, a bad day or over 93 days is refused", (await Promise.all([w, `org=${A}&from=2026-02-30&to=2026-03-01`, `org=${A}&from=2026-01-01&to=2026-12-31`].map((q) => call(q)))).every((r) => r.status >= 400 && r.status < 500));
check("only GET is there", (await Promise.all(["POST", "PUT", "DELETE"].map((m) => call(`org=${A}&${w}`, undefined, m)))).every((r) => r.status === 404));
let last = 0; for (let i = 0; i < 61 && last !== 429; i++) last = (await call(`org=${A}&${w}`)).status;
check("more than 60 a minute: told to wait", last === 429, last);
check("nothing was written", before === JSON.stringify(await db.collection("customerrefunds").find().toArray()));
console.log(`\n${checks - failures} passed, ${failures} failed`);
server.close(); await mongoose.disconnect(); process.exit(failures ? 1 : 0);
