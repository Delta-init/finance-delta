import { PERMISSIONS, WILDCARD, type Permission } from "./permissions";

/**
 * System roles seeded for every new organization. `isSystem` roles cannot be
 * deleted; the admin role's permissions are immutable (wildcard). Admins may
 * create additional custom roles on top of these.
 */
export interface SystemRoleDef {
  key: string;
  name: string;
  description: string;
  permissions: readonly string[];
  isSystem: true;
}

export const SYSTEM_ROLES: SystemRoleDef[] = [
  {
    key: "admin",
    name: "Administrator",
    description: "Full access to everything, including users and roles.",
    permissions: [WILDCARD],
    isSystem: true,
  },
  {
    key: "manager",
    name: "Manager",
    description: "Manage most resources; cannot manage users, roles, or org settings.",
    permissions: [
      "customer:read",
      "customer:write",
      "customer:create",
      "customer:update",
      "customer:emails",
      "customer:delete",
      "quotation:read",
      "quotation:create",
      "quotation:update",
      "quotation:delete",
      "salesorder:read",
      "salesorder:create",
      "salesorder:update",
      "salesorder:delete",
      "tag:read",
      "tag:create",
      "tag:update",
      "tag:delete",
      "invoice:read",
      "invoice:write",
      // Customer refunds (2026-12-17): cancel a paid invoice, approve and void refund vouchers.
      "invoice:approve",
      "vendor:read",
      "vendor:create",
      "vendor:update",
      "po:read",
      "po:create",
      "po:update",
      "bill:read",
      "bill:create",
      "bill:update",
      "bill:approve",
      "expense:read",
      "expense:create",
      "expense:update",
      "expense:approve",
      "budget:read",
      "budget:approve",
      "report:read",
      "ledger:read",
      "commission:read",
      "commission:write",
      "commission:approve",
      "loan:read",
      "loan:write",
      "organization:read",
      // CS Portal's deposits and bonuses, to read and delete (2026-11-12) — deciding them stays the accountants'.
      "tetra_deposit:delete",
    ] satisfies Permission[],
    isSystem: true,
  },
  {
    key: "accountant",
    name: "Accountant",
    description: "Manage finances and reports; cannot manage users or roles.",
    permissions: [
      "customer:read",
      "customer:write",
      "customer:create",
      "customer:update",
      "customer:emails",
      "customer:delete",
      "quotation:read",
      "quotation:create",
      "quotation:update",
      "quotation:delete",
      "salesorder:read",
      "salesorder:create",
      "salesorder:update",
      "salesorder:delete",
      "tag:read",
      "tag:create",
      "tag:update",
      "tag:delete",
      "invoice:read",
      "invoice:write",
      // Customer refunds (2026-12-17): cancel a paid invoice, approve and void refund vouchers.
      "invoice:approve",
      "report:read",
      "ledger:read",
      "ledger:write",
      "organization:read",
      "budget:read",
      "budget:manage",
      "budget:approve",
      "tetra_deposit:approve",
      /* Every accounts page, to read, add and change (the user, 2026-10-26: "the accounts role should have every
         accounts page — procurement, banking and many more are missing"). Not deleting anything; payroll's approve
         and pay too. Existing organizations' Accountant roles get these from scripts/sync-accountant-role.ts. */
      "banking:read",
      "banking:write",
      "banking:reconcile",
      "expense:read",
      "expense:create",
      "expense:update",
      // Expense approvals — and procurement, salary advances and one-time payments, which go by it.
      "expense:approve",
      "bill:read",
      "bill:create",
      "bill:update",
      "bill:approve",
      "vendor:read",
      "vendor:create",
      "vendor:update",
      "po:read",
      "po:create",
      "po:update",
      "inventory:read",
      "inventory:write",
      "inventory:adjust",
      "commission:read",
      "commission:write",
      "commission:approve",
      "loan:read",
      "loan:write",
      "payroll:read",
      "payroll:write",
      "payroll:approve",
      "payroll:pay",
      "department:read",
    ] satisfies Permission[],
    isSystem: true,
  },
  {
    key: "salesperson",
    name: "Salesperson",
    description:
      "Manage customers, quotations and orders, and raise their own invoices. Sees only the invoices they entered, and cannot send one until it is approved.",
    permissions: [
      "customer:read",
      "customer:write",
      "customer:create",
      "customer:update",
      "quotation:read",
      "quotation:create",
      "quotation:update",
      "quotation:delete",
      "salesorder:read",
      "salesorder:create",
      "salesorder:update",
      "tag:read",
      "tag:create",
      "tag:update",
      // Their own invoices, not the organization's. A salesperson raising and
      // chasing their own billing has no reason to read everybody else's, and
      // the `:own` variants are enforced on the rows rather than the route —
      // the unscoped `invoice:read` would return the whole company's ledger.
      // Recording a payment and voiding stay behind the broad permission, so
      // money is still only moved by somebody who can see all of it.
      "invoice:read:own",
      "invoice:write:own",
    ] satisfies Permission[],
    isSystem: true,
  },
  {
    key: "employee",
    name: "Employee",
    description:
      "Take enrolments and raise the invoices for them. Sees nothing belonging to anybody else, and cannot send an invoice or record a payment until it is approved.",
    permissions: [
      "budget:read:own",
      "budget:request",
      // Their own enrolments and nothing else. The `:own` variants are enforced
      // on the rows rather than the route; the unscoped `invoice:read` would
      // return the whole company's billing.
      "invoice:read:own",
      "invoice:write:own",
      // Entering the client is part of taking the enrolment, so they can both
      // find an existing one and add a new one. Reading is organization wide:
      // there is no per-salesperson customer ownership to scope to.
      "customer:read",
      "customer:create",
    ] satisfies Permission[],
    isSystem: true,
  },
  {
    key: "viewer",
    name: "Viewer",
    description: "Read-only access to records and reports.",
    permissions: [
      "customer:read",
      "quotation:read",
      "salesorder:read",
      "tag:read",
      "invoice:read",
      "report:read",
      "ledger:read",
      "organization:read",
    ] satisfies Permission[],
    isSystem: true,
  },
];

export const ADMIN_ROLE_KEY = "admin";

/** All non-wildcard permissions, for building custom roles in the UI. */
export const ASSIGNABLE_PERMISSIONS = PERMISSIONS;
