import { randomBytes } from "node:crypto";
import mongoose, { Types } from "mongoose";
import {
  createBankAccountSchema, createBillSchema, createCommissionStructureSchema, createCreditNoteSchema, createCustomerRefundSchema, createCustomerSchema,
  createExpenseSchema, createInvoiceSchema, createItemSchema, createLoanSchema, createPOSchema, createPaymentVoucherSchema, createPriceListSchema,
  createQuotationSchema, createUserSchema, createVendorCreditSchema, createVendorSchema, inboundBalancePaymentSchema, inboundCourseChangeSchema,
  inboundEnrolmentSchema, recordBillPaymentSchema, recordPaymentSchema, updateOrganizationSchema, SYSTEM_ROLES,
} from "@delta/shared";
import { hashPassword } from "../lib/password";
import { logger } from "../lib/logger";
import { publicUrlFor } from "../lib/storage";
import * as banking from "../modules/banking/banking.service";
import { BankTransaction } from "../modules/banking/bank-transaction.model";
import { createTransfer } from "../modules/banking/transfer.service";
import { intakeBalancePayment } from "../modules/balance-payment/balance-payment.service";
import * as bills from "../modules/bill/bill.service";
import * as budget from "../modules/budget/budget.service";
import { upsertCategoryBudget } from "../modules/budget/category-budget.service";
import * as commission from "../modules/commission/commission.service";
import { intakeCourseChange } from "../modules/course-change/course-change.service";
import * as creditNotes from "../modules/credit-note/credit-note.service";
import * as refunds from "../modules/customer-refund/customer-refund.service";
import { createCustomer } from "../modules/customer/customer.service";
import { createDepartment } from "../modules/department/department.service";
import { ensureDefaults } from "../modules/expense-category/expense-category.service";
import * as expenses from "../modules/expense/expense.service";
import { intakeEnrolment } from "../modules/integrations/enrolment-intake.service";
import * as inventory from "../modules/inventory/inventory.service";
import { Invoice } from "../modules/invoice/invoice.model";
import * as invoices from "../modules/invoice/invoice.service";
import * as loans from "../modules/loan/loan.service";
import { Organization } from "../modules/organization/organization.model";
import { updateOrganization, upsertTaxConfig } from "../modules/organization/organization.service";
import { createVoucher } from "../modules/payment-voucher/payment-voucher.service";
import { createManualRun } from "../modules/payroll/manual.service";
import { approveRun, payRun } from "../modules/payroll/payment.service";
import { createSettlement } from "../modules/psp-settlement/psp-settlement.service";
import * as orders from "../modules/purchase-order/purchase-order.service";
import * as quotes from "../modules/quotation/quotation.service";
import { cancelPurchase, createRefundVoucher } from "../modules/refund-voucher/refund-voucher.service";
import { Role } from "../modules/role/role.model";
import { seedDefaultRoles } from "../modules/role/role.service";
import { createTag } from "../modules/tag/tag.service";
import { TetraDepositModel } from "../modules/tetra-deposit/tetra-deposit.model";
import { createReceipt } from "../modules/unidentified-receipt/unidentified-receipt.service";
import { User } from "../modules/user/user.model";
import { createUser } from "../modules/user/user.service";
import { createVendorCredit, issueVendorCredit, applyVendorCredit } from "../modules/vendor-credit/vendor-credit.service";
import { createVendor } from "../modules/vendor/vendor.service";
import { DEMO_ADMIN } from "./people";

/*
 * The demo's books: one invented training company's last hundred days, today included — written through the app's own
 * services, in the order it would have happened, so every balance, bank line, expense and report agrees. Nobody and
 * nothing in it is real: names are made up, addresses end in .example, phone numbers are 050 000 0xxx.
 */
const DAY = 86_400_000, DAYS = 100;
const ORG = DEMO_ADMIN.orgId, ADMIN = DEMO_ADMIN.id;
const ALL = { all: true, userId: ADMIN } as const;
const AED = (n: number) => Math.round(n * 100);

/** The same company at every start: a fixed run of "random" numbers. */
let state = 20_260;
const rnd = () => { state = (state * 1_103_515_245 + 12_345) % 2_147_483_648; return state / 2_147_483_648; };
const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)]!;
const between = (a: number, b: number) => a + Math.floor(rnd() * (b - a + 1));

const start = Date.now();
const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);
/** The day `n` days ago (negative: ahead). */
const ago = (n: number) => iso(start - n * DAY);

const COURSES = [
  { name: "Business English", price: 1_950 }, { name: "Digital Marketing Essentials", price: 3_400 }, { name: "Interior Design Studio", price: 5_250 },
  { name: "Data Skills Bootcamp", price: 6_800 }, { name: "Project Management Practice", price: 4_600 }, { name: "Hospitality Leadership", price: 8_750 },
];
const FIRST = ["Aarna", "Bilal", "Celine", "Dawit", "Elena", "Farouk", "Gia", "Hadi", "Imani", "Jonas", "Kavita", "Lamis", "Marek", "Nadia", "Owen", "Priyanka", "Qasim", "Rosa", "Samir", "Talia", "Usman", "Vera", "Waleed", "Ximena", "Yara", "Zubin"];
const LAST = ["Almora", "Brightwell", "Castellan", "Dunmere", "Eastvale", "Farhaven", "Greystone", "Hollis", "Ivarsen", "Jadewell", "Kestrel", "Larkspur", "Moorfield"];
const TEAM = [
  { key: "manager", name: "Helena Marsh", dept: "Finance", manager: true }, { key: "accountant", name: "Rafi Lindqvist", dept: "Finance" },
  { key: "salesperson", name: "Maya Thornbury", dept: "Sales" }, { key: "salesperson", name: "Idris Calloway", dept: "Sales" },
  { key: "salesperson", name: "Sofia Penhale", dept: "Sales" }, { key: "salesperson", name: "Tomas Wexford", dept: "Sales" },
  { key: "employee", name: "Leena Ashcombe", dept: "Marketing" }, { key: "employee", name: "Karim Oakhurst", dept: "Operations" },
];
const STAFF = [...TEAM.map((t) => ({ name: t.name, dept: t.dept })), { name: "Noor Fairbanks", dept: "Teaching" }, { name: "Peter Quillon", dept: "Teaching" }, { name: "Amina Rosedale", dept: "Teaching" }, { name: "Victor Selwyn", dept: "Operations" }];
const PAY = [16_500, 9_500, 6_000, 6_000, 5_800, 5_800, 7_500, 6_800, 9_000, 9_000, 8_600, 4_500];
const VENDORS = ["Harbourline Properties", "Bluepeak Media", "Cloudrow Hosting", "Paperleaf Supplies", "Northgate Telecom", "Oakframe Interiors", "Swiftwing Travel", "Clearbrook Cleaning"];
const mail = (name: string, at: string) => `${name.toLowerCase().replace(/[^a-z]+/g, ".")}@${at}`;
const phone = (n: number) => `+971 50 000 ${String(n).padStart(4, "0")}`;

export async function seedDemo(): Promise<void> {
  // ─── The company and its people ─────────────────────────────────────────────
  await Organization.create({ _id: ORG, name: "Palm Harbour Learning", baseCurrency: "AED" });
  const adminRole = SYSTEM_ROLES.find((r) => r.key === "admin")!;
  await Role.create({ _id: DEMO_ADMIN.roleId, organizationId: ORG, key: adminRole.key, name: adminRole.name, description: adminRole.description, permissions: [...adminRole.permissions], isSystem: true });
  await seedDefaultRoles(ORG);
  await ensureDefaults(ORG);
  // Nobody signs in to the demo with a password: these are thrown away as they are made.
  const nobody = () => randomBytes(24).toString("base64url");
  await User.create({
    _id: ADMIN, name: DEMO_ADMIN.name, email: DEMO_ADMIN.email, passwordHash: await hashPassword(nobody()), isSuperAdmin: true, lastOrganizationId: ORG,
    memberships: [{ organizationId: ORG, roleId: DEMO_ADMIN.roleId, status: "active", isManager: true }],
  });
  await upsertTaxConfig(ORG, { taxSystem: "vat", taxLabel: "VAT", taxRates: [{ label: "VAT 5%", code: "VAT5", rate: 5, isDefault: true, appliesTo: "both" }, { label: "Zero rated", code: "ZERO", rate: 0, isDefault: false, appliesTo: "both" }] } as never);
  const depts = new Map<string, string>();
  for (const name of ["Finance", "Sales", "Marketing", "Operations", "Teaching"]) depts.set(name, (await createDepartment(ORG, { name, description: "" })).id);
  for (const [name, color] of [["Corporate", "blue"], ["Referral", "green"], ["Priority", "amber"]] as const) await createTag(ORG, { name, color } as never);
  await User.updateOne({ _id: ADMIN, "memberships.organizationId": ORG }, { $set: { "memberships.$.departmentId": depts.get("Finance") } });
  const roles = new Map((await Role.find({ organizationId: ORG }).lean()).map((r) => [r.key, String(r._id)]));
  const people: { id: string; name: string; email: string }[] = [];
  for (const t of TEAM) {
    const u = await createUser(ORG, createUserSchema.parse({ name: t.name, email: mail(t.name, "finance-demo.example"), password: nobody(), roleId: roles.get(t.key), departmentId: depts.get(t.dept), isManager: t.manager ?? false }), { userId: ADMIN, isSuperAdmin: true });
    people.push({ id: u.id, name: t.name, email: mail(t.name, "finance-demo.example") });
  }
  const sales = people.slice(2, 6), manager = people[0]!, staff = people.slice(6);

  // ─── Accounts ───────────────────────────────────────────────────────────────
  const opened = ago(DAYS);
  const account = async (input: object) => (await banking.createBankAccount(ORG, createBankAccountSchema.parse({ currency: "AED", openingDate: opened, ...input }))).id;
  const bank = await account({ accountName: "Main Current Account", bankName: "Demo Bank One", accountType: "current", accountNumber: "0000001001", openingBalanceMinor: AED(286_400) });
  const savings = await account({ accountName: "Reserve Savings", bankName: "Demo Bank One", accountType: "savings", accountNumber: "0000001002", openingBalanceMinor: AED(150_000) });
  const cash = await account({ accountName: "Petty Cash", accountType: "petty_cash", openingBalanceMinor: AED(4_000) });
  const psp = (accountName: string, feeDays: number) => account({ accountName, accountType: "psp", psp: { provider: accountName, settlementAccountId: bank, settlementDays: feeDays, feeVatPct: 5, startDate: opened } });
  const card = await psp("Card Machine", 3), later = await psp("Pay Later Wallet", 7);
  await updateOrganization(ORG, updateOrganizationSchema.parse({
    legalName: "Palm Harbour Learning (made up)", taxRegistrationNumber: "100000000000000", registrationNumber: "DEMO-0001", phone: phone(1), email: "accounts@finance-demo.example", website: "https://finance-demo.example",
    address: { line1: "Office 12, Example Tower", city: "Dubai", country: "United Arab Emirates" }, branding: { primaryColor: "#0a2c4e", footerText: "A made-up company in a demo." },
    payrollMode: "manual", lateEntryDays: 3, invoiceDefaults: { bankAccountId: bank, terms: "Payment within 14 days." },
    paymentAccounts: { cash, bank_transfer: bank, cheque: bank, card, pos: card, tabby: later, tamara: later, other: bank },
  }));

  // ─── What is sold, and to whom ──────────────────────────────────────────────
  const items: { id: string; name: string; price: number }[] = [];
  for (const [i, c] of COURSES.entries()) items.push({ ...c, id: (await inventory.createItem(ORG, createItemSchema.parse({ name: c.name, sku: `CRS-${101 + i}`, type: "service", unitPriceMinor: AED(c.price), trackStock: false }))).id });
  const store = await inventory.createWarehouse(ORG, { name: "Reception Store", location: "Office 12", isDefault: true } as never);
  for (const [name, sku, price, cost, qty, low] of [["Course Workbook", "BK-201", 95, 38, 140, 40], ["Branded Notebook", "BK-202", 35, 12, 18, 30], ["Exam Kit", "KT-203", 180, 82, 46, 15]] as const) {
    const item = await inventory.createItem(ORG, createItemSchema.parse({ name, sku, unitPriceMinor: AED(price), costPriceMinor: AED(cost), reorderPoint: low, reorderQty: 50 }));
    await inventory.adjustStock(ORG, item.id, { warehouseId: store.id, newQuantity: qty, reason: "opening_stock", notes: "", movementDate: ago(90) } as never, DEMO_ADMIN.name);
  }
  await inventory.createPriceList(ORG, createPriceListSchema.parse({ name: "Corporate groups", description: "Ten seats or more", entries: items.slice(0, 4).map((i) => ({ itemId: i.id, itemName: i.name, unitPriceMinor: AED(i.price), discountPct: 10 })) }));
  const companies: string[] = [];
  for (const [i, name] of ["Saffron Quay Hotels", "Tidewater Logistics", "Mosaic Retail Group", "Juniper Health Clinics", "Copperfield Events", "Lanternworks Studio"].entries()) {
    companies.push((await createCustomer(ORG, createCustomerSchema.parse({ name, companyName: name, email: mail(name, "client.example"), phone: phone(100 + i), billingAddress: { street: `${i + 1} Sample Street`, city: "Dubai", country: "United Arab Emirates" } }))).id);
  }
  const vendors: string[] = [];
  for (const [i, name] of VENDORS.entries()) vendors.push((await createVendor(ORG, createVendorSchema.parse({ name, companyName: name, email: mail(name, "supplier.example"), phone: phone(200 + i), vatNumber: `10000000000${String(i).padStart(4, "0")}` }))).id);
  for (const [i, s] of sales.entries()) await commission.createStructure(ORG, createCommissionStructureSchema.parse({ salespersonId: s.id, type: "percentage", percentage: 3 + (i % 2), basis: "payment_received", effectiveFrom: opened }), ADMIN);

  // ─── The hundred days ───────────────────────────────────────────────────────
  let seq = 0, ref = 1000;
  const nextRef = () => `DEMO-${++ref}`;
  const receipt = (name: string) => { const key = `expenses/${ORG}/uploads/${name}`; return { name, key, url: publicUrlFor(key), mimeType: "image/svg+xml", size: 2_048 }; };
  const student = () => { const n = seq, name = `${FIRST[n % FIRST.length]} ${LAST[Math.floor(n / FIRST.length + n * 5) % LAST.length]}`; return { name, email: `${mail(name, "student.example").replace("@", `${n}@`)}`, phone: phone(1000 + n) }; };
  const METHODS = ["bank_transfer", "card", "card", "tabby", "cash", "bank_transfer"] as const;
  const by = { userId: ADMIN, name: DEMO_ADMIN.name };
  const sold: { id: string; external: string; day: number; total: number; paid: number; by: string }[] = [];

  /** A course sold in the sales CRM: it comes in waiting, and accounts approve it with its payment. */
  const enrol = async (day: number, approve: boolean, share = pick([1, 1, 1, 0.5, 0.5, 0.3])) => {
    seq++;
    const c = pick(items), seller = sales[seq % sales.length]!, total = AED(c.price), paid = Math.round(total * share), external = `DEMO-ENR-${seq}`;
    const r = await intakeEnrolment(ORG, inboundEnrolmentSchema.parse({
      externalId: external, source: "crm", crm: "delta", academy: "dubai", team: pick(["Harbour", "Palm"]), customer: student(), course: { name: c.name, itemId: c.id, amountMinor: total },
      salespersonEmail: seller.email, enrolledOn: ago(day), declaredPaidMinor: paid, modeOfStudy: pick(["online", "offline", "hybrid"]), language: pick(["English", "Arabic", "Hindi"]),
      payments: [{ method: pick(METHODS), amountMinor: paid, paidOn: ago(day), receipt: receipt(`receipt-${seq}.svg`) }],
    }));
    if (approve) { await invoices.approveInvoice(ORG, r.invoiceId, by, { references: [nextRef()] }); sold.push({ id: r.invoiceId, external, day, total, paid, by: seller.id }); }
    return r.invoiceId;
  };
  /** A company billed for a group, sent and paid later — or not yet. */
  const group = async (day: number, state: "draft" | "sent" | "partial" | "paid") => {
    const c = pick(items), seller = pick(sales);
    const inv = await invoices.createInvoice(ORG, createInvoiceSchema.parse({
      customerId: pick(companies), salespersonId: seller.id, issueDate: ago(day), dueDate: ago(day - 14), reference: `Group training, ${c.name}`,
      lineItems: [{ description: `${c.name} (group seats)`, quantity: between(2, 5), unitPriceMinor: AED(c.price), discountPct: 10, taxes: [{ code: "VAT5", rate: 5 }], itemId: c.id }],
    }), ALL);
    if (state === "draft") return inv;
    await invoices.sendInvoice(ORG, inv.id, ALL, by);
    if (state !== "sent") await invoices.recordPayment(ORG, inv.id, recordPaymentSchema.parse({ method: "bank_transfer", amountMinor: state === "paid" ? inv.totalMinor : Math.round(inv.totalMinor / 2), paidOn: ago(Math.max(0, day - between(3, 12))), reference: nextRef(), bankAccountId: bank }));
    return inv;
  };
  const spend = (input: object) => expenses.createExpense(ORG, ADMIN, createExpenseSchema.parse({ paymentMethod: "bank_transfer", bankAccountId: bank, reference: nextRef(), taxPct: 5, taxInclusive: true, attachments: [receipt(`bill-${ref}.svg`)], ...input }));
  const bill = async (vendor: number, day: number, category: string, subcategory: string, description: string, amount: number, state: "approved" | "waiting" | "paid" | "part") => {
    const b = await bills.createBill(ORG, createBillSchema.parse({ vendorId: vendors[vendor], billDate: ago(day), dueDate: ago(day - 14), category, subcategory, requiresApproval: state === "waiting", lineItems: [{ description, quantity: 1, unitPriceMinor: AED(amount), taxPct: 5 }] }), undefined, { createdById: ADMIN } as never);
    if (state === "waiting") return b;
    if (b.status !== "approved") await bills.approveBill(ORG, b.id).catch(() => undefined);
    if (state !== "approved") await bills.recordBillPayment(ORG, b.id, recordBillPaymentSchema.parse({ method: "bank_transfer", amountMinor: state === "paid" ? b.totalMinor : Math.round(b.totalMinor / 2), paidOn: ago(Math.max(0, day - 9)), reference: nextRef(), bankAccountId: bank }));
    return b;
  };

  for (let day = DAYS - 1; day >= 0; day--) {
    const date = ago(day), dom = Number(date.slice(8)), weekend = [0, 6].includes(new Date(date).getUTCDay());
    // Something sold on every day but some weekends, today always.
    for (let i = weekend && day ? between(0, 1) : between(1, 2); i > 0; i--) await enrol(day, true);
    if (day % 9 === 4) await group(day, day < 14 ? "sent" : day < 40 ? pick(["paid", "partial", "sent"] as const) : "paid");
    // Balances of the students who paid a part at the start.
    if (day % 3 === 0) {
      const due = sold.find((s) => s.paid < s.total && s.day - day >= 20);
      if (due) {
        const inv = await invoices.getInvoice(ORG, due.id, ALL);
        if (inv.balanceMinor > 0) await invoices.recordPayment(ORG, due.id, recordPaymentSchema.parse({ method: "bank_transfer", amountMinor: inv.balanceMinor, paidOn: date, reference: nextRef(), bankAccountId: bank }));
        due.paid = due.total;
      }
    }
    if (dom === 1) await bill(0, day, "rent_utilities", "office_rent", "Office rent for the month", 17_500, day > 9 ? "paid" : "approved");
    if (dom === 5) await bill(2, day, "software_it", "cloud_hosting", "Hosting and backups", 1_850, day > 12 ? "paid" : "approved");
    if (dom === 12) await bill(4, day, "software_it", "telephone", "Phones and internet", 1_240, day > 12 ? "paid" : "approved");
    if (dom === 20) await bill(7, day, "office_supplies", "cleaning_supplies", "Cleaning, monthly", 1_600, day > 12 ? "paid" : "approved");
    if (day % 7 === 2) await spend({ category: "advertising_marketing", subcategory: pick(["meta_ads", "google_ads"]), description: "Campaign spend for the week", expenseDate: date, paidOn: date, amountMinor: AED(between(2_600, 4_400)), departmentId: depts.get("Marketing") });
    if (day % 4 === 1) await spend({ category: "travel_transport", subcategory: pick(["business_taxi", "parking"]), description: pick(["Taxi to a client meeting", "Parking at the venue"]), expenseDate: date, paidOn: date, amountMinor: AED(between(18, 95)), paymentMethod: "cash", bankAccountId: cash, taxPct: 0 });
    if (day % 11 === 3) await spend({ category: "office_supplies", subcategory: pick(["stationery", "pantry_supplies", "printing"]), description: pick(["Printer paper and pens", "Tea, coffee and water", "Course handouts printed"]), expenseDate: date, paidOn: date, amountMinor: AED(between(140, 620)) });
    // The tin keeps what it needs; the rest goes to the bank.
    if (day % 7 === 1) { const over = (await banking.getBankAccount(ORG, cash)).currentBalanceMinor - AED(4_500); if (over > 0) await createTransfer(ORG, { fromAccountId: cash, toAccountId: bank, date, amountMinor: over, reference: nextRef(), notes: "Cash paid in" } as never); }
    if (day % 30 === 14) await createTransfer(ORG, { fromAccountId: bank, toAccountId: savings, date, amountMinor: AED(15_000), reference: nextRef(), notes: "Set aside" } as never);
    // What the card machine and the pay-later company hold is paid out, less their fee.
    if (day % 7 === 0 && day >= 7) {
      for (const [acc, fee] of [[card, 0.022], [later, 0.055]] as const) {
        const lines = await BankTransaction.find({ organizationId: ORG, accountId: acc, amountMinor: { $gt: 0 }, settlement: null, date: { $lte: new Date(start - (day + 1) * DAY) } }).select("amountMinor").lean();
        const gross = lines.reduce((n, l) => n + (l.amountMinor as number), 0), charges = Math.round(gross * fee);
        if (lines.length) await createSettlement(ORG, acc, { lineIds: lines.map((l) => String(l._id)), date, receivedMinor: gross - charges, feeMinor: charges, reference: nextRef() }, by);
      }
    }
  }

  // ─── Payroll: the finished months paid, this one waiting ────────────────────
  const today = ago(0), month = (n: number) => { const d = new Date(`${today.slice(0, 7)}-01T00:00:00Z`); d.setUTCMonth(d.getUTCMonth() - n); return iso(d.getTime()).slice(0, 7); };
  for (const n of [3, 2, 1, 0]) {
    const period = month(n), last = iso(Date.parse(`${month(n - 1)}-01`) - DAY);
    if (n && last <= opened) continue;
    const run = await createManualRun(ORG, { period, lines: STAFF.map((s, i) => ({ employeeCode: `DM-${101 + i}`, name: s.name, departmentName: s.dept, designation: s.dept, grossMinor: AED(PAY[i]!), deductions: {} })) as never }, { userId: ADMIN });
    if (!n) continue;
    await approveRun(ORG, run.id, { userId: ADMIN });
    await payRun(ORG, run.id, { bankAccountId: bank, method: "bank_transfer", paidOn: last, reference: nextRef() }, { userId: ADMIN });
  }

  // ─── The rest of the desk ───────────────────────────────────────────────────
  await group(1, "draft"); await group(0, "draft");
  // Waiting for an approval: sales, a balance paid, a change of course, claims, bills, a fund request, deposits.
  for (const d of [3, 2, 1, 1, 0, 0]) await enrol(d, false);
  const open = [];
  for (const s of sold.slice(-30).filter((x) => x.paid < x.total)) open.push(s);
  for (const [i, s] of open.slice(0, 3).entries()) {
    const inv = await invoices.getInvoice(ORG, s.id, ALL);
    await intakeBalancePayment(ORG, inboundBalancePaymentSchema.parse({ source: "crm", enrolmentExternalId: s.external, externalId: `DEMO-BAL-${i}`, amountMinor: Math.round(inv.balanceMinor / 2), method: "bank_transfer", paidOn: ago(i), receipt: receipt(`balance-${i}.svg`), recordedBy: { name: sales[i]!.name, email: sales[i]!.email } }));
  }
  const change = open[3] ?? open[0];
  if (change) await intakeCourseChange(ORG, inboundCourseChangeSchema.parse({ source: "crm", enrolmentExternalId: change.external, externalId: "DEMO-CHG-1", course: { name: "Hospitality Leadership (evenings)" }, priceMinor: AED(9_200), reason: "Moved to the evening group", requestedBy: { name: sales[0]!.name, email: sales[0]!.email } }));
  const claims: [string, string, string, number, number][] = [["travel_transport", "flights", "Flight to the partner workshop", 1_480, 4], ["events_training_welfare", "team_building", "Team lunch after the open day", 640, 2], ["office_setup", "computers", "Replacement laptop for the front desk", 3_150, 1], ["advertising_marketing", "content_production", "Photo shoot for the new brochure", 2_200, 0]];
  for (const [i, [category, subcategory, description, amount, day]] of claims.entries()) {
    await expenses.createExpense(ORG, staff[i % staff.length]!.id, createExpenseSchema.parse({ category, subcategory, description, expenseDate: ago(day), amountMinor: AED(amount), taxPct: 5, taxInclusive: true, requiresApproval: true, attachments: [receipt(`claim-${i}.svg`)] }));
  }
  await bill(5, 3, "office_setup", "furniture", "Desks for the second classroom", 7_400, "waiting");
  await bill(1, 1, "advertising_marketing", "agency_fees", "Agency retainer", 5_500, "waiting");
  await bill(6, 26, "travel_transport", "hotels", "Hotel for visiting trainers", 2_900, "part");
  const overdue = await bill(3, 34, "office_supplies", "printing", "Workbooks, second print run", 4_100, "approved");
  await budget.upsertAllocation(ORG, ADMIN, { departmentId: depts.get("Marketing"), period: month(0), currency: "AED", allocatedMinor: AED(24_000), note: "" } as never);
  await budget.upsertAllocation(ORG, ADMIN, { departmentId: depts.get("Operations"), period: month(0), currency: "AED", allocatedMinor: AED(12_000), note: "" } as never);
  await budget.createFundingRequest(ORG, staff[0]!.id, { period: month(0), currency: "AED", amountMinor: AED(6_000), title: "Open day campaign", purpose: "Extra advertising for the open day at the end of the month." });
  for (const n of [0, 1, 2]) for (const [category, amount] of [["advertising_marketing", 22_000], ["rent_utilities", 19_000], ["software_it", 4_000], ["payroll_benefits", 100_000], ["office_supplies", 3_500], ["travel_transport", 2_500]] as const) {
    await upsertCategoryBudget(ORG, ADMIN, { category, subcategory: "", period: month(n), currency: "AED", allocatedMinor: AED(amount), note: "" });
  }
  await TetraDepositModel.create([0, 1, 2].map((i) => ({
    organizationId: ORG, externalId: `DEMO-DEP-${i}`, status: i < 2 ? "pending" : "approved", amountMinor: 25_000 * (i + 1), currency: "USD", academy: "dubai", student: { name: `${FIRST[i + 4]} ${LAST[i + 2]}`, email: `deposit${i}@student.example`, code: `ST-${i + 1}` },
    team: "Harbour", paymentMethod: "bank_transfer", mt5Login: `${900_001 + i}`, requestedAt: new Date(start - i * DAY), requestedBy: sales[i]!.name, requestedByEmail: sales[i]!.email,
    ...(i < 2 ? {} : { decision: { approvedAmountMinor: 75_000, transactionId: nextRef(), paymentMethod: "bank_transfer", decidedById: ADMIN, decidedByName: DEMO_ADMIN.name, decidedAt: new Date(start - DAY) } }),
  })));
  // Quotations, purchase orders, credits, a cancelled course and its refund, a loan, money nobody has claimed yet.
  for (const [i, state] of ["draft", "sent", "accepted", "converted", "sent"].entries()) {
    const c = items[i]!, q = await quotes.createQuotation(ORG, createQuotationSchema.parse({ customerId: companies[i], issueDate: ago(20 - i * 4), expiryDate: ago(-10), lineItems: [{ description: `${c.name} for a team`, quantity: 6, unitPriceMinor: AED(c.price), discountPct: 10, taxes: [{ code: "VAT5", rate: 5 }], itemId: c.id }] }));
    if (state !== "draft") await quotes.sendQuotation(ORG, q.id);
    if (state === "accepted" || state === "converted") await quotes.acceptQuotation(ORG, q.id);
    if (state === "accepted") await quotes.convertQuotation(ORG, q.id, {} as never);
    if (state === "converted") await quotes.convertToInvoice(ORG, q.id, sales[0]!.id);
  }
  for (const [i, state] of ["draft", "sent", "received"].entries()) {
    const po = await orders.createPO(ORG, createPOSchema.parse({ vendorId: vendors[3 + i], issueDate: ago(12 - i * 3), expectedDate: ago(-5), lineItems: [{ description: ["Course workbooks", "Headsets for the language room", "Shelving for the store"][i]!, quantity: 20, unitPriceMinor: AED(38 + i * 20), taxPct: 5 }] }));
    if (state !== "draft") await orders.sendPO(ORG, po.id);
    if (state === "received") await orders.receivePO(ORG, po.id);
  }
  const vc = await createVendorCredit(ORG, createVendorCreditSchema.parse({ vendorId: vendors[3], sourceBillId: overdue.id, reason: "Twenty workbooks came damaged", issueDate: ago(20), lineItems: [{ description: "Damaged workbooks", quantity: 20, unitPriceMinor: AED(32), taxPct: 5 }] }));
  await issueVendorCredit(ORG, vc.id); await applyVendorCredit(ORG, vc.id, { targetBillId: overdue.id, amountMinor: vc.totalMinor });
  const billed = await group(24, "sent");
  const cn = await creditNotes.createCreditNote(ORG, createCreditNoteSchema.parse({ invoiceId: billed.id, reason: "One seat not used", lineItems: [{ description: "Unused seat", quantity: 1, unitPriceMinor: AED(1_200), taxPct: 5 }] }));
  await creditNotes.issueCreditNote(ORG, cn.id); await creditNotes.applyCreditNote(ORG, cn.id, {} as never);
  const left = sold.filter((s) => s.paid === s.total && s.day > 12 && s.day < 30).slice(0, 2);
  for (const [i, s] of left.entries()) {
    await refunds.cancelEnrolment(ORG, s.id, { cancelledOn: ago(6 - i), reason: "Moved abroad before the start" }, ADMIN);
    const r = await refunds.createCustomerRefund(ORG, ADMIN, createCustomerRefundSchema.parse({ invoiceId: s.id, payeeName: "The student", amountMinor: Math.round(s.total * 0.8), paidOn: ago(3 - i), paymentMethod: "bank_transfer", bankAccountId: bank, reference: nextRef(), attachments: [receipt(`refund-${i}.svg`)] }));
    if (!i) await refunds.approveCustomerRefund(ORG, r.id, {}, manager.id);
  }
  const kit = await spend({ category: "office_setup", subcategory: "equipment", description: "Projector for classroom two", expenseDate: ago(8), amountMinor: AED(2_750), paymentMethod: undefined, bankAccountId: undefined, reference: "" });
  await createVoucher(ORG, ADMIN, createPaymentVoucherSchema.parse({ payeeName: VENDORS[5], paidOn: ago(5), paymentMethod: "bank_transfer", bankAccountId: bank, reference: nextRef(), attachments: [receipt("voucher.svg")], lines: [{ expenseId: kit.id, amountMinor: kit.totalMinor }] }));
  // Bought, cancelled and paid back; and one dated too far back, waiting for a manager to allow it.
  const chairs = await spend({ category: "office_setup", subcategory: "furniture", description: "Chairs, sent back to the shop", expenseDate: ago(16), paidOn: ago(16), amountMinor: AED(1_860) });
  await cancelPurchase(ORG, chairs.id, { cancelledOn: ago(12), reason: "Wrong size delivered" }, ADMIN);
  await createRefundVoucher(ORG, ADMIN, { expenseId: chairs.id, payerName: VENDORS[5]!, amountMinor: chairs.totalMinor, receivedOn: ago(7), paymentMethod: "bank_transfer", bankAccountId: bank, reference: nextRef() });
  await expenses.createExpense(ORG, staff[1]!.id, createExpenseSchema.parse({ category: "travel_transport", subcategory: "fuel", description: "Fuel for the open day van", expenseDate: ago(12), amountMinor: AED(210), requiresApproval: true, attachments: [receipt("late.svg")] }), { userId: staff[1]!.id, reason: "The receipt was found later" });
  const loan = await loans.createLoan(ORG, createLoanSchema.parse({ type: "taken", counterpartyName: "Demo Bank One", principalMinor: AED(60_000), interestRate: 6, startDate: ago(90), dueDate: ago(-275) }), ADMIN);
  for (const d of [60, 30]) await loans.recordRepayment(ORG, loan.id, { paidOn: ago(d), principalMinor: AED(5_000), interestMinor: AED(300), notes: "" }, ADMIN);
  await createReceipt(ORG, ADMIN, { bankAccountId: bank, receivedOn: ago(2), amountMinor: AED(1_950), reference: nextRef(), description: "Transfer with no name on it" } as never);
  for (const s of sold.filter((x) => x.day > 45).slice(0, 40)) await commission.autoCalculate(ORG, s.id, "payment_received");
  const ids = (await commission.listRecords(ORG, { status: "earned", page: 1, pageSize: 100 } as never)).data.map((r) => r.id).slice(0, 15);
  if (ids.length) await commission.markPaid(ORG, { recordIds: ids, paidAt: ago(20), notes: "" } as never);

  // The tin counted, and the bank agreed up to the end of last month.
  const tin = (await banking.getBankAccount(ORG, cash)).currentBalanceMinor;
  await banking.recordCashCount(ORG, cash, { countedOn: ago(1), countedMinor: Math.max(0, tin), notes: "" }, manager.name);
  const closed = iso(Date.parse(`${today.slice(0, 7)}-01`) - DAY), lines = await BankTransaction.find({ organizationId: ORG, accountId: bank, date: { $lt: new Date(`${today.slice(0, 7)}-01`) } }).select("amountMinor").lean();
  const session = await banking.startReconciliation(ORG, bank, { statementDate: closed, statementBalanceMinor: AED(286_400) + lines.reduce((n, l) => n + (l.amountMinor as number), 0), notes: "" });
  await banking.updateReconciliation(ORG, session.id, { reconciledTransactionIds: lines.map((l) => String(l._id)) });
  await banking.completeReconciliation(ORG, session.id, manager.name);

  await tidy();
  logger.info({ tookMs: Date.now() - start }, "Demo books ready");
}

/** The day a record is about, by the name its kind gives it. */
const DAY_OF = ["paidOn", "cancelledOn", "issueDate", "billDate", "expenseDate", "date", "receivedOn", "movementDate", "statementDate", "requestedAt"];
const SINCE_THE_START = new Set(["organizations", "roles", "users", "departments", "tags", "vendors", "items", "warehouses", "stocklevels", "pricelists", "bankaccounts", "expensecategories", "commissionstructures", "loans"]);

/**
 * Everything above was written in the last few seconds: each record is dated when it would have been — the day it is
 * about, in the order it was written. The letters it would have sent count as sent (nothing was), and the activity log
 * is filled from the records.
 */
async function tidy(): Promise<void> {
  const db = mongoose.connection.db!;
  // What the services do on the side (letters, the invoice's delivery mark) is let finish first.
  for (let n = -1, now = 0; n !== now;) { n = now; await new Promise((r) => { setTimeout(r, 500); }); now = await db.collection("emaillogs").countDocuments(); }
  const end = Date.now(), dayOf = new Map<string, number>(), firstDay = start - DAYS * DAY;
  type Doc = Record<string, unknown>;
  const own = (o: Doc) => { for (const k of DAY_OF) if (o[k] instanceof Date) return (o[k] as Date).getTime(); return undefined; };
  const moved = (at: number, day: number) => { const t = Math.floor(day / DAY) * DAY + 5 * 3_600_000 + Math.min((at - start) * 200, 9 * 3_600_000); return new Date(t < end ? t : at); };
  // Invoices first and what points at them last: a letter is dated by its invoice.
  const turn = (name: string) => (name === "invoices" ? 0 : name === "emaillogs" || name === "commissionrecords" ? 2 : 1);
  const names = (await db.listCollections().toArray()).map((c) => c.name).sort((a, b) => turn(a) - turn(b));
  for (const name of names) {
    const col = db.collection(name), changes = [];
    for (const doc of await col.find().toArray() as Doc[]) {
      const id = String(doc._id), about = String((doc.ref as { id?: unknown } | undefined)?.id ?? doc.invoiceId ?? id);
      const day = SINCE_THE_START.has(name) ? firstDay : own(doc) ?? (name === "payrollruns" ? own((doc.payments as Doc[] | undefined)?.[0] ?? {}) : undefined) ?? dayOf.get(about) ?? (name === "customers" ? firstDay : undefined);
      if (day === undefined) continue;
      dayOf.set(id, day);
      if (name === "invoices") { const c = String(doc.customerId); dayOf.set(c, Math.min(day, dayOf.get(c) ?? day)); }
      const set: Record<string, Date> = {};
      const walk = (o: Doc | unknown[], path: string, base: number) => {
        for (const [k, v] of Object.entries(o)) {
          const at = path ? `${path}.${k}` : k;
          if (v instanceof Date) { if (v.getTime() >= start && v.getTime() <= end && !DAY_OF.includes(k) && k !== "lastReconciledAt") set[at] = moved(v.getTime(), base); }
          else if (v && typeof v === "object" && !("_bsontype" in v)) walk(v as Doc, at, own(v as Doc) ?? base);
        }
      };
      walk(doc, "", day);
      if (Object.keys(set).length) changes.push({ updateOne: { filter: { _id: doc._id as Types.ObjectId }, update: { $set: set } } });
    }
    if (changes.length) await col.bulkWrite(changes, { ordered: false });
  }
  await db.collection("emaillogs").updateMany({}, { $set: { state: "sent", error: "" } });
  await Invoice.updateMany({ "emailDelivery.state": { $exists: true } }, { $set: { "emailDelivery.state": "sent", "emailDelivery.error": "" } }, { timestamps: false });

  const rows: Doc[] = [], who = { organizationId: new Types.ObjectId(ORG), actorKind: "user", actorId: new Types.ObjectId(ADMIN), actorName: DEMO_ADMIN.name, step: "", ok: true, status: 200, error: "" };
  for (const [collection, ref, about, limit] of [["invoices", "invoiceNumber", "customerName", 90], ["expenses", "expenseNumber", "description", 50], ["bills", "billNumber", "vendorName", 20], ["customers", "name", "", 40]] as const) {
    for (const d of await db.collection(collection).find().sort({ createdAt: -1 }).limit(limit).toArray() as Doc[]) {
      const row = { ...who, type: collection, recordId: String(d._id), ref: String(d[ref] ?? ""), about: String(d[about] ?? ""), createdAt: d.createdAt };
      rows.push({ ...row, action: "added", method: "POST", path: `/${collection}` });
      const approval = d.approval as { state?: string; at?: Date } | undefined;
      if (approval?.state === "approved") rows.push({ ...row, action: "approved", method: "POST", path: `/${collection}/${row.recordId}/approve`, createdAt: approval.at });
    }
  }
  await db.collection("activitylogs").insertMany(rows);
}
