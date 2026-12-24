/**
 * Permission catalog — the single source of truth for what actions exist.
 * Format: `<resource>:<action>`. Roles hold a subset of these.
 * `*` is a wildcard meaning "all permissions" (reserved for the system admin role).
 */
export const PERMISSIONS = [
  // User & access management
  "user:read",
  "user:create",
  "user:update",
  "user:delete",
  "role:read",
  "role:create",
  "role:update",
  "role:delete",
  "organization:read",
  "organization:update",
  "organization:create",
  /**
   * Moving to another organization they belong to (2026-12-24). Read from the role held in the organization they are
   * in. Administrators have it; anyone else is given it. Choosing one at sign-in, when asked, does not need it.
   */
  "organization:switch",

  // Customers
  "customer:read",
  "customer:write",
  "customer:create",
  "customer:update",
  "customer:delete",
  /** Turning a client's emails off or on (2026-11-16) — Manager, Accountant, Administrator; not salespeople. */
  "customer:emails",

  // Quotations
  "quotation:read",
  "quotation:create",
  "quotation:update",
  "quotation:delete",

  // Sales orders
  "salesorder:read",
  "salesorder:create",
  "salesorder:update",
  "salesorder:delete",

  // Tags
  "tag:read",
  "tag:create",
  "tag:update",
  "tag:delete",

  // Departments
  "department:read",
  "department:create",
  "department:update",
  "department:delete",

  // Sales (placeholders for later phases)
  "invoice:read",
  "invoice:write",
  /**
   * Raise and send your own invoices, and read only those.
   *
   * Deliberately narrower than `invoice:write`, which also covers deleting,
   * voiding and recording payments against anybody's invoice. Someone billing
   * their own work needs none of that.
   */
  "invoice:read:own",
  "invoice:write:own",
  /**
   * Money going back to a customer (2026-12-17): cancelling a paid invoice, approving, rejecting and voiding a
   * customer refund voucher, and keeping a fee. Raising a voucher is `invoice:write`; paying it out needs this.
   */
  "invoice:approve",

  // Vendors & payables
  "vendor:read",
  "vendor:create",
  "vendor:update",
  "vendor:delete",
  "po:read",
  "po:create",
  "po:update",
  "po:delete",
  "bill:read",
  "bill:create",
  "bill:update",
  "bill:delete",
  "bill:approve",

  // Expenses
  "expense:read",
  "expense:create",
  "expense:update",
  "expense:delete",
  "expense:approve",
  /**
   * Submit expenses and read back only your own.
   *
   * `expense:read` is org-wide, so it cannot be given to somebody who should
   * see nothing but their own claims. These are additive: no existing role
   * changes behaviour by their being introduced.
   */
  "expense:read:own",
  "expense:write:own",

  // Banking
  "banking:read",
  "banking:write",
  "banking:reconcile",
  /** Set balance (2026-12-08): say what an account really holds on a day — the count starts again from there. */
  "banking:set_balance",

  // Inventory
  "inventory:read",
  "inventory:write",
  "inventory:adjust",
  "inventory:delete",

  // Finance
  "budget:read",
  "budget:read:own",
  "budget:manage",
  "budget:request",
  "budget:approve",
  "report:read",
  "ledger:read",
  "ledger:write",

  // Commissions
  "commission:read",
  "commission:write",
  "commission:approve",

  /**
   * Deciding the deposit requests CS Portal sends for approval, and
   * reading them. One permission for both: the queue is only ever read in
   * order to decide it.
   */
  "tetra_deposit:approve",
  /**
   * Deleting one (2026-11-12: "in finance only the super admin and managers delete the request"): a pending or rejected
   * deposit or bonus is deleted in CS Portal too. Managers and Administrators; accountants decide, they don't delete.
   */
  "tetra_deposit:delete",

  // Loans & Credit
  "loan:read",
  "loan:write",

  // Payroll (HRMS integration). `write` covers the mapping layer and the
  // additions/deductions on a run; `approve` signs a run off; `pay` is the one
  // that moves money and is deliberately separate from the rest.
  "payroll:read",
  "payroll:write",
  "payroll:approve",
  "payroll:pay",

  /** The Logs page (2026-12-10): who changed what, and when. Administrators have it; anyone else is given it. */
  "activity_log:read",
] as const;

export type Permission = (typeof PERMISSIONS)[number];

/** Wildcard granted to the admin role. */
export const WILDCARD = "*" as const;

/** Does a granted permission set satisfy a required permission? */
export function hasPermission(
  granted: readonly string[],
  required: Permission,
): boolean {
  if (granted.includes(WILDCARD)) return true;
  return granted.includes(required);
}
