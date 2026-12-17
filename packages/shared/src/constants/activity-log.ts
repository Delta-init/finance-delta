/**
 * The Logs page (the user, 2026-12-10: "we need a separate page for logs, with filters, and the types of logs to
 * filter by"): every change made through the finance API, who made it and when. What a change is — its type and its
 * action — is read off the request itself (the route and the method), so every route is covered the day it is written
 * and none has to remember to log. Reading is never logged.
 */

export const ACTIVITY_TYPES = [
  "invoices", "payments", "quotations", "sales_orders", "credit_notes", "customers",
  "expenses", "bills", "vendors", "purchasing", "banking", "payroll", "approvals", "cs_portal",
  "commission", "budgets", "loans", "inventory", "users", "settings", "sign_in", "portals", "other",
] as const;
export type ActivityType = (typeof ACTIVITY_TYPES)[number];

export const ACTIVITY_TYPE_LABEL: Record<ActivityType, string> = {
  invoices: "Invoices",
  payments: "Payments",
  quotations: "Quotations",
  sales_orders: "Sales orders",
  credit_notes: "Credit notes",
  customers: "Customers",
  expenses: "Expenses",
  bills: "Bills",
  vendors: "Vendors",
  purchasing: "Purchasing",
  banking: "Banking",
  payroll: "Payroll",
  approvals: "Approvals",
  cs_portal: "CS Portal requests",
  commission: "Commission",
  budgets: "Budgets",
  loans: "Loans",
  inventory: "Inventory",
  users: "Users and roles",
  settings: "Settings",
  sign_in: "Sign-in",
  portals: "From the portals",
  other: "Other",
};

export const ACTIVITY_ACTIONS = [
  "added", "changed", "deleted", "approved", "rejected", "sent_back", "paid", "voided", "restored", "sent",
  "imported", "signed_in", "signed_out", "other",
] as const;
export type ActivityAction = (typeof ACTIVITY_ACTIONS)[number];

export const ACTIVITY_ACTION_LABEL: Record<ActivityAction, string> = {
  added: "Added",
  changed: "Changed",
  deleted: "Deleted",
  approved: "Approved",
  rejected: "Rejected",
  sent_back: "Sent back",
  paid: "Paid",
  voided: "Voided or cancelled",
  restored: "Restored or undone",
  sent: "Sent",
  imported: "Imported or pulled",
  signed_in: "Signed in",
  signed_out: "Signed out",
  other: "Other",
};

/** Who made the change: somebody signed in, one of the other portals, or nobody known (a refused sign-in). */
export const ACTIVITY_ACTOR_KINDS = ["user", "portal", "unknown"] as const;
export type ActivityActorKind = (typeof ACTIVITY_ACTOR_KINDS)[number];

/** The API's first path segment → the type its changes are filed under. */
const TYPE_OF_AREA: Record<string, ActivityType> = {
  invoices: "invoices",
  payments: "payments",
  "balance-payments": "approvals",
  quotations: "quotations",
  "sales-orders": "sales_orders",
  "credit-notes": "credit_notes",
  customers: "customers",
  expenses: "expenses",
  "expense-categories": "expenses",
  reimbursements: "expenses",
  "one-time-payments": "expenses",
  "payment-vouchers": "expenses",
  "refund-vouchers": "expenses",
  "customer-refunds": "invoices",
  advances: "payroll",
  bills: "bills",
  "vendor-credits": "bills",
  vendors: "vendors",
  "purchase-orders": "purchasing",
  procurement: "purchasing",
  "bank-accounts": "banking",
  payroll: "payroll",
  "payroll-mapping": "payroll",
  hiring: "payroll",
  approvals: "approvals",
  "late-entries": "approvals",
  "course-changes": "approvals",
  "tetra-deposits": "cs_portal",
  commissions: "commission",
  "crm-commission": "commission",
  "cs-commission": "commission",
  budgets: "budgets",
  loans: "loans",
  inventory: "inventory",
  users: "users",
  roles: "users",
  organizations: "settings",
  platform: "settings",
  tags: "settings",
  departments: "settings",
  tds: "settings",
  auth: "sign_in",
  integrations: "portals",
  service: "portals",
  lms: "portals",
};

/** A route's last word → what was done, where the word says more than the method does. */
const ACTION_OF_STEP: Record<string, ActivityAction> = {
  approve: "approved", accept: "approved", unlock: "approved",
  reject: "rejected", decline: "rejected",
  "send-back": "sent_back", return: "sent_back", correct: "sent_back",
  pay: "paid", payments: "paid", "record-payment": "paid", "mark-paid": "paid", paid: "paid", repayments: "paid", settlements: "paid",
  void: "voided", cancel: "voided", "cancel-purchase": "voided", revoke: "voided", deactivate: "voided", stop: "voided", pause: "voided", hold: "voided",
  restore: "restored", undo: "restored", "undo-cancellation": "restored", reopen: "restored", "reopen-refund": "restored", unapprove: "restored", "mark-unpaid": "restored",
  "close-with-deduction": "changed", "close-with-fee": "changed", "cancel-enrolment": "voided",
  reverse: "restored", resume: "restored", unmatch: "restored",
  send: "sent", resend: "sent", invite: "sent", "forgot-password": "sent",
  import: "imported", pull: "imported", "sync-hrms": "imported", bulk: "imported", "retry-sync": "imported",
  delete: "deleted", remove: "deleted", "bulk-delete": "deleted",
  login: "signed_in", "sso-login": "signed_in", "switch-org": "signed_in",
  logout: "signed_out",
};

/**
 * Requests that change nothing worth a line: a token renewed in the background, something only worked out and shown
 * (a preview), and a file put up before the record it belongs to is saved — the save is the line.
 */
const NOT_LOGGED_STEPS = new Set(["preview", "import-preview", "uploads", "file", "check"]);

const isId = (segment: string) => /^[0-9a-f]{24}$/i.test(segment) || /^\d+$/.test(segment);

export interface ActivityRoute {
  type: ActivityType;
  action: ActivityAction;
  /** The route with every id taken out — "invoices/:id/payments". */
  path: string;
  /** The route's last word that is not an id — "payments", "approve"; the area itself for a plain add. */
  step: string;
  /** The first id in the route: the record the change is about, when the route names one. */
  recordId: string;
}

/**
 * What a request is, by its method and its path under /api/v1 — or null when it is not a change (a read), or one of
 * the few changes that are not worth a line.
 */
export function describeActivity(method: string, rawPath: string, decision?: unknown): ActivityRoute | null {
  const m = method.toUpperCase();
  if (m !== "POST" && m !== "PUT" && m !== "PATCH" && m !== "DELETE") return null;
  const segments = rawPath.split("?")[0]!.split("/").filter(Boolean);
  if (!segments.length) return null;
  const area = segments[0]!;
  const words = segments.filter((s) => !isId(s));
  const step = words[words.length - 1] ?? area;
  if (area === "auth" && step === "refresh") return null;
  if (NOT_LOGGED_STEPS.has(step)) return null;
  // The Logs page's own routes, were one ever to write.
  if (area === "activity-logs") return null;
  // The portals ask how things stand with a POST (a list of ids in the body): a question, not a change.
  if (TYPE_OF_AREA[area] === "portals" && step === "status") return null;

  const endsOnId = isId(segments[segments.length - 1]!);
  let action: ActivityAction | undefined = endsOnId ? undefined : ACTION_OF_STEP[step];
  // A payment taken off or corrected is a deletion or a change, whatever the route's last word.
  if (m === "DELETE") action = "deleted";
  else if (!action) action = m === "POST" ? "added" : "changed";
  else if (m !== "POST" && action === "paid") action = "changed";
  // "Decide" routes say which way in the body.
  if ((step === "decision" || step === "review") && typeof decision === "string") {
    if (/approv|accept/i.test(decision)) action = "approved";
    else if (/reject|declin/i.test(decision)) action = "rejected";
    else if (/back|correct/i.test(decision)) action = "sent_back";
  }

  return {
    type: TYPE_OF_AREA[area] ?? "other",
    action,
    path: segments.map((s) => (isId(s) ? ":id" : s)).join("/"),
    step,
    recordId: segments.find((s) => /^[0-9a-f]{24}$/i.test(s)) ?? "",
  };
}

/** One line of the Logs page. */
export interface ActivityLogRow {
  id: string;
  at: string;
  type: ActivityType;
  action: ActivityAction;
  path: string;
  step: string;
  method: string;
  actorKind: ActivityActorKind;
  actorId: string | null;
  actorName: string;
  /** The record's own number or name, where the answer carried one — "IN-00687". */
  ref: string;
  /** Who or what it was about — the client, the vendor. */
  about: string;
  recordId: string;
  /** Whether it went through; a refusal is kept too, with what the server said. */
  ok: boolean;
  status: number;
  error: string;
}
