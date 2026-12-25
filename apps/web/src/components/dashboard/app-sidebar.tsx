"use client";

import { useEffect } from "react";
import { usePathname } from "next/navigation";
import { signOut } from "next-auth/react";
import { signedOutPage } from "@/lib/demo";
import {
  LayoutDashboard,
  ReceiptText,
  Receipt,
  Users2,
  UserCog,
  ShoppingCart,
  Truck,
  Landmark,
  BarChart3,
  Package,
  PackageSearch,
  ShieldCheck,
  Tags,
  Settings,
  LifeBuoy,
  LogOut,
  CreditCard,
  Percent,
  PiggyBank,
  Network,
  UserRound,
  CalendarDays,
  Building2,
  Repeat,
  Link2,
  Wallet,
  WalletMinimal,
  WalletCards,
  HandCoins,
  Banknote,
  BadgeDollarSign,
  ClipboardCheck,
  Coins,
  UserPlus,
  type LucideIcon, MailCheck, Clock, FileCheck2, ScrollText, Stamp, RotateCcw,
  CircleHelp,
} from "lucide-react";
import { hasPermission, type ApprovalType, type Permission } from "@delta/shared";
import { useApprovalSummary } from "@/features/approvals/api";
import { useLateEntriesMe } from "@/features/late-entries/api";
import { useUiStore } from "@/store/ui";
import { OpenBesideButton, useMenuPages } from "@/components/split-view/side-page";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarMenu,
  SidebarMenuItem,
  SidebarMenuButton,
  SidebarGroupToggle,
  SidebarGroupItems,
  SidebarFlyout,
  useSidebar,
} from "@/components/ui/sidebar";
import { OrgSwitcher } from "@/components/org-switcher/OrgSwitcher";
import { cn } from "@/lib/utils";

interface NavItem {
  href: string;
  label: string;
  icon: LucideIcon;
  enabled?: boolean;
  /**
   * Shown when the person holds any one of these.
   *
   * A list rather than a single permission because several now come in a broad
   * and a narrow form — somebody with `expense:read:own` belongs on the
   * expenses screen as much as somebody with `expense:read`, and gating on the
   * broad one alone hid the screen from the people it was built for.
   */
  permission?: Permission | Permission[];
  superAdminOnly?: boolean;
  /**
   * Hidden from somebody whose access is limited to their own records, unless
   * they hold one of `unhideWith`.
   *
   * A counsellor needs `customer:read` to pick or add a client while taking an
   * enrolment, but has no business browsing the customer list as a page. The
   * permission is about what a form may do; this is about what belongs in a
   * navigation menu, and the two are not the same question.
   *
   * A salesperson is own-scoped on invoices too, but manages customers as part
   * of the job — so the escape hatch is holding a permission the counsellor
   * does not, rather than a second flag somebody has to remember to set.
   */
  hideWhenOwnScopedOnly?: boolean;
  unhideWith?: Permission;
  /**
   * Show how many of this kind are waiting on the reader — or, for Approvals
   * itself, all of them. Only kinds the reader may decide are ever counted.
   */
  badge?: ApprovalType | "total";
  /** Only for somebody tagged Manager (or a super admin), with what waits on them as its badge (2026-10-17). */
  managerOnly?: boolean;
}

interface NavGroup {
  /** Remembered open or closed under this, per browser. */
  key: string;
  /** A category, opened and closed by its row; without one, its items stand on their own (the Dashboard). */
  label?: string;
  /** The category's icon when the menu is minimised — one each, none alike. */
  icon?: LucideIcon;
  items: NavItem[];
}

/** Deciding any one of these makes somebody an approver. */
const APPROVER_PERMISSIONS = ["invoice:write", "invoice:approve", "budget:approve", "tetra_deposit:approve", "expense:approve", "bill:approve", "payroll:approve"] as const satisfies readonly Permission[];

/*
 * The menu in categories (the user, 2026-10-22: "collapse like sidebar items, with a parent like categories, the
 * sidebar more friendly"), each opened and closed by its own row.
 *
 * Out of the menu since then: Quotations, Sales Orders, New Enrolment (enrolments come from the CRMs), Purchase
 * Orders and Vendor Credits — like Credit Notes before them (2026-10-21). Their pages, and anything already made in
 * them, stay as they were.
 */
const NAV: NavGroup[] = [
  {
    key: "home",
    items: [
      // Ungated deliberately: everybody needs somewhere to land, and the page
      // itself decides whether to show the company overview or the reader's
      // own work. Every other entry names what it needs, or it is a link to a
      // refusal for anybody who does not have it.
      { href: "/dashboard", label: "Dashboard", icon: LayoutDashboard, enabled: true },
      // Everybody's own pay from HRMS — a day at a time, deductions and why, commission, what finance paid (2026-11-04).
      { href: "/wallet", label: "My Wallet", icon: WalletCards, enabled: true },
    ],
  },
  {
    key: "sales",
    label: "Sales",
    icon: BadgeDollarSign,
    items: [
      { href: "/invoices", label: "Invoices", icon: ReceiptText, enabled: true, permission: ["invoice:read", "invoice:read:own"] },
      { href: "/payments", label: "Payments", icon: CreditCard, enabled: true, permission: "invoice:read" },
      // Money back to customers on enrolments cancelled after they were paid (2026-12-17).
      { href: "/customer-refunds", label: "Customer refunds", icon: RotateCcw, enabled: true, permission: "invoice:read" },
      { href: "/tax-invoices", label: "Pro-formas & TIs", icon: FileCheck2, enabled: true, permission: "invoice:read" },
      { href: "/customers", label: "Customers", icon: Users2, enabled: true, permission: "customer:read", hideWhenOwnScopedOnly: true, unhideWith: "customer:update" },
    ],
  },
  {
    // Everything that waits on somebody in finance.
    key: "approvals",
    label: "Approvals",
    icon: ClipboardCheck,
    items: [
      // Only for people who can actually decide. Somebody who sees just their
      // own invoices is on the far side of this queue, and a menu item leading
      // to "not something your role does" is worse than no menu item.
      // Everything waiting on a decision, of every kind, so anybody who decides
      // any of them belongs here.
      { href: "/approvals", label: "Approvals", icon: ClipboardCheck, enabled: true, permission: [...APPROVER_PERMISSIONS], badge: "total" },
      // Entries typed in with an old date, for a manager to approve or reject — managers only again (2026-10-22).
      { href: "/late-entries", label: "Late Entries", icon: Clock, enabled: true, managerOnly: true },
      { href: "/procurement", label: "Procurement", icon: PackageSearch, enabled: true, permission: "expense:approve", badge: "procurement" },
      // Paid out on approval, like a purchase request — so the same right.
      { href: "/advances", label: "Salary Advances", icon: HandCoins, enabled: true, permission: "expense:approve", badge: "salary_advance" },
      // Hiring requests whose cost is not budgeted, after HR approved them in HRMS (2026-10-15).
      { href: "/hiring", label: "Hiring Requests", icon: UserPlus, enabled: true, permission: "expense:approve", badge: "hiring" },
      // Bonuses and one-offs HR sends from HRMS to be paid directly, off the payslip.
      { href: "/one-time-payments", label: "One-time Payments", icon: Banknote, enabled: true, permission: "expense:approve", badge: "one_time_payment" },
      // Employees' claims HR approved in HRMS, paid by finance — then Paid in HRMS (2026-11-16).
      { href: "/reimbursements", label: "Reimbursements", icon: ReceiptText, enabled: true, permission: "expense:approve", badge: "reimbursement" },
      // Every deposit CS Portal sent — the record; they are decided on Approvals.
      { href: "/tetra-deposits", label: "Tetra Deposits", icon: Coins, enabled: true, permission: ["tetra_deposit:approve", "tetra_deposit:delete"], badge: "tetra_deposit" },
    ],
  },
  {
    key: "expenses",
    label: "Expenses",
    icon: Receipt,
    items: [
      { href: "/expenses", label: "Expenses", icon: Receipt, enabled: true, permission: ["expense:read", "expense:read:own"], badge: "expense" },
      { href: "/expenses/recurring", label: "Recurring", icon: Repeat, enabled: true, permission: "expense:read" },
      // One payment out of a bank account for one or more approved expenses (2026-12-10).
      { href: "/payment-vouchers", label: "Payment vouchers", icon: Stamp, enabled: true, permission: "expense:read" },
      // Money back from vendors on purchases cancelled after they were paid (2026-12-10).
      { href: "/refund-vouchers", label: "Refund vouchers", icon: RotateCcw, enabled: true, permission: "expense:read" },
      { href: "/budgets", label: "Budgets & Funds", icon: WalletCards, enabled: true, permission: ["budget:read", "budget:read:own", "budget:manage", "budget:request", "budget:approve"], badge: "fund_request" },
    ],
  },
  {
    key: "purchases",
    label: "Purchases",
    icon: ShoppingCart,
    items: [
      { href: "/bills", label: "Bills", icon: ShoppingCart, enabled: true, permission: "bill:read", badge: "bill" },
      { href: "/vendors", label: "Vendors", icon: Truck, enabled: true, permission: "vendor:read" },
      { href: "/inventory", label: "Inventory", icon: Package, enabled: true, permission: "inventory:read" },
    ],
  },
  {
    key: "banking",
    label: "Banking",
    icon: Landmark,
    items: [
      { href: "/banking", label: "Banking", icon: Landmark, enabled: true, permission: "banking:read" },
      // A tin is a bank account underneath, and finding it meant knowing that.
      // The people who keep one do not think of it as a bank account.
      { href: "/petty-cash", label: "Petty Cash", icon: WalletMinimal, enabled: true, permission: "banking:read" },
      // Money in before anybody said whose it is — held as a liability until allocated (2026-12-12).
      { href: "/unidentified-receipts", label: "Unidentified receipts", icon: CircleHelp, enabled: true, permission: "banking:read" },
      { href: "/loans", label: "Loans & Credit", icon: PiggyBank, enabled: true, permission: "loan:read" },
    ],
  },
  {
    key: "payroll",
    label: "Payroll",
    icon: Wallet,
    items: [
      { href: "/payroll/runs", label: "Payroll", icon: Wallet, enabled: true, permission: "payroll:read", badge: "payroll" },
      { href: "/payroll/mapping", label: "Payroll Mapping", icon: Link2, enabled: true, permission: "payroll:read" },
      { href: "/commissions", label: "Commissions", icon: Percent, enabled: true, permission: "commission:read" },
    ],
  },
  {
    key: "reports",
    label: "Reports",
    icon: BarChart3,
    items: [
      { href: "/reports", label: "Reports", icon: BarChart3, enabled: true, permission: "report:read" },
      { href: "/reports/daily", label: "Daily Report", icon: CalendarDays, enabled: true, permission: "report:read" },
      { href: "/reports/salesperson", label: "Salesperson", icon: UserRound, enabled: true, permission: "report:read" },
      { href: "/reports/department", label: "Dept. Report", icon: Building2, enabled: true, permission: "report:read" },
    ],
  },
  {
    key: "admin",
    label: "Administration",
    icon: Settings,
    items: [
      { href: "/admin/users", label: "Users", icon: UserCog, enabled: true, permission: "user:read" },
      { href: "/admin/roles", label: "Roles", icon: ShieldCheck, enabled: true, permission: "role:read" },
      { href: "/admin/departments", label: "Departments", icon: Network, enabled: true, permission: "department:update" },
      { href: "/admin/tags", label: "Tags", icon: Tags, enabled: true, permission: "tag:read" },
      // Every email finance tried to send, and whether it went (admins and accountants).
      { href: "/email-log", label: "Email Log", icon: MailCheck, enabled: true, permission: "ledger:write" },
      // Every change made in finance, who made it and when (2026-12-10).
      { href: "/activity-log", label: "Logs", icon: ScrollText, enabled: true, permission: "activity_log:read" },
      { href: "/settings", label: "Settings", icon: Settings, enabled: true, permission: "organization:read" },
      { href: "/platform", label: "All Organizations", icon: Building2, enabled: true, superAdminOnly: true },
    ],
  },
];

export function AppSidebar({
  user,
}: {
  user: {
    name: string;
    orgName: string;
    roleName: string;
    permissions: string[];
    isSuperAdmin: boolean;
  };
}) {
  const pathname = usePathname();
  /**
   * True when this person sees only their own records — they hold the narrow
   * invoice permission and not the organization-wide one.
   */
  const ownScopedOnly =
    !user.isSuperAdmin &&
    hasPermission(user.permissions, "invoice:read:own") &&
    !hasPermission(user.permissions, "invoice:read");
  const { collapsed, setOpenMobile, isMobile, toggle } = useSidebar();
  const closeOnMobile = () => isMobile && setOpenMobile(false);
  const navGroups = useUiStore((s) => s.navGroups);
  const setNavGroup = useUiStore((s) => s.setNavGroup);

  // Only asked for by somebody who decides something; for everybody else there
  // is nothing it could count.
  const approver = user.isSuperAdmin || APPROVER_PERMISSIONS.some((p) => hasPermission(user.permissions, p));
  const { data: waiting } = useApprovalSummary(approver);
  const { data: late } = useLateEntriesMe();
  const badgeFor = (item: NavItem) => {
    if (item.managerOnly) return late?.isManager ? late.pending : 0;
    const key = item.badge;
    if (!key || !waiting) return 0;
    if (key === "total") return waiting.total;
    return waiting.groups.find((g) => g.type === key)?.count ?? 0;
  };

  const groups = NAV.map((group) => ({
    ...group,
    items: group.items.filter((item) => {
      if (item.superAdminOnly && !user.isSuperAdmin) return false;
      // Managers only (2026-10-22) — tagged Manager here, or a super admin.
      if (item.managerOnly && !late?.isManager) return false;
      if (
        item.hideWhenOwnScopedOnly &&
        ownScopedOnly &&
        !(item.unhideWith && hasPermission(user.permissions, item.unhideWith))
      ) {
        return false;
      }
      if (item.permission && !user.isSuperAdmin) {
        const needed = Array.isArray(item.permission) ? item.permission : [item.permission];
        if (!needed.some((p) => hasPermission(user.permissions, p))) return false;
      }
      return true;
    }),
  })).filter((g) => g.items.length > 0);

  // The page you are on: the longest match, so /expenses/recurring is Recurring and not Expenses too.
  const activeHref = groups
    .flatMap((g) => g.items.map((i) => i.href))
    .filter((href) => pathname === href || pathname.startsWith(href + "/"))
    .sort((a, b) => b.length - a.length)[0];
  const activeGroup = groups.find((g) => g.items.some((i) => i.href === activeHref))?.key;
  // A category opens by itself for the page you go to, even one you had shut; shut again by hand, it stays shut.
  useEffect(() => {
    if (activeGroup && useUiStore.getState().navGroups[activeGroup] === false) setNavGroup(activeGroup, true);
  }, [activeGroup, setNavGroup]);
  const isOpen = (key: string) => navGroups[key] ?? key === activeGroup;

  // The pages this person may open, for the split screen's picker and its titles (2026-11-17).
  const setMenuPages = useMenuPages((s) => s.set);
  const menuKey = groups.map((g) => g.items.filter((i) => i.enabled).map((i) => i.href).join(",")).join("|");
  useEffect(() => {
    setMenuPages(groups.flatMap((g) => g.items.filter((i) => i.enabled).map((i) => ({ href: i.href, label: i.label }))));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [menuKey, setMenuPages]);

  const button = (item: NavItem) => (
    <SidebarMenuItem key={item.href} className="group/nav relative">
      <SidebarMenuButton
        href={item.href}
        label={item.label}
        icon={<item.icon className="h-4 w-4" />}
        active={item.href === activeHref}
        disabled={!item.enabled}
        onNavigate={closeOnMobile}
        badge={badgeFor(item)}
      />
      {/* Open this page beside the one you are on (2026-11-17) — on hover, with the menu open. */}
      {!collapsed && !isMobile && item.enabled && (
        <OpenBesideButton
          href={item.href}
          label={`Open ${item.label} beside`}
          className="absolute right-1 top-1/2 z-20 -translate-y-1/2 bg-primary text-primary-foreground/80 opacity-0 hover:bg-white/15 hover:text-primary-foreground focus-visible:opacity-100 group-hover/nav:opacity-100"
        />
      )}
    </SidebarMenuItem>
  );

  return (
    <Sidebar>
      {/* ── Org switcher header ─────────────────────────────────── */}
      <div className={cn("border-b border-white/10", collapsed ? "flex justify-center px-2 py-3" : "px-3 py-3")}>
        {collapsed ? (
          /* Minimised: the organization's initials — a click opens the menu out, to switch it. */
          <button
            type="button"
            onClick={toggle}
            title={`${user.orgName} — open the menu`}
            className="inline-flex h-8 w-8 items-center justify-center rounded-md bg-white/20 text-xs font-bold text-primary-foreground transition-colors hover:bg-white/30"
          >
            {user.orgName.slice(0, 2).toUpperCase() || "Δ"}
          </button>
        ) : (
          <OrgSwitcher />
        )}
      </div>

      {/* ── Nav ─────────────────────────────────────────────────── */}
      <SidebarContent>
        {collapsed ? (
          // Minimised: one icon a category, its pages beside it on pointing (2026-10-22).
          <SidebarMenu className="gap-1 px-2">
            {groups.map((group) =>
              group.label && group.icon ? (
                <li key={group.key}>
                  <SidebarFlyout
                    label={group.label}
                    icon={<group.icon className="h-[18px] w-[18px]" />}
                    current={group.key === activeGroup}
                    onNavigate={closeOnMobile}
                    items={group.items.map((item) => ({
                      href: item.href, label: item.label, icon: <item.icon className="h-4 w-4" />,
                      active: item.href === activeHref, badge: badgeFor(item),
                    }))}
                  />
                </li>
              ) : (
                group.items.map(button)
              ),
            )}
          </SidebarMenu>
        ) : (
          groups.map((group) =>
            group.label ? (
              <SidebarGroup key={group.key} className="py-0.5">
                <SidebarGroupToggle
                  label={group.label}
                  icon={group.icon ? <group.icon className="h-4 w-4" /> : null}
                  open={isOpen(group.key)}
                  onToggle={() => setNavGroup(group.key, !isOpen(group.key))}
                  badge={group.items.reduce((n, item) => n + badgeFor(item), 0)}
                  current={group.key === activeGroup}
                  controls={`nav-${group.key}`}
                />
                <SidebarGroupItems open={isOpen(group.key)} id={`nav-${group.key}`}>
                  <SidebarMenu>{group.items.map(button)}</SidebarMenu>
                </SidebarGroupItems>
              </SidebarGroup>
            ) : (
              <SidebarGroup key={group.key} className="pb-1">
                <SidebarMenu>{group.items.map(button)}</SidebarMenu>
              </SidebarGroup>
            ),
          )
        )}
      </SidebarContent>

      {/* ── Footer: user info ───────────────────────────────────── */}
      <SidebarFooter>
        <div className={cn("flex items-center gap-2 rounded-md p-1.5", collapsed && "flex-col justify-center")}>
          <span
            title={collapsed ? `${user.name} — ${user.isSuperAdmin ? "Super Admin" : user.roleName}` : undefined}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-white/15 text-xs font-semibold text-primary-foreground"
          >
            {user.name.slice(0, 2).toUpperCase()}
          </span>
          {collapsed && (
            // Minimised, signing out was nowhere to be found (2026-10-22).
            <button
              onClick={() => signOut({ callbackUrl: signedOutPage() })}
              aria-label="Sign out"
              title="Sign out"
              className="rounded-md p-1.5 text-primary-foreground/60 transition-colors hover:bg-white/10 hover:text-primary-foreground"
            >
              <LogOut className="h-4 w-4" />
            </button>
          )}
          {!collapsed && (
            <>
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-medium text-primary-foreground">{user.name}</p>
                <p className="truncate text-xs text-primary-foreground/60">
                  {user.isSuperAdmin ? "Super Admin" : user.roleName}
                </p>
              </div>
              <button
                onClick={() => signOut({ callbackUrl: signedOutPage() })}
                aria-label="Sign out"
                className="rounded-md p-1.5 text-primary-foreground/60 transition-colors hover:bg-white/10 hover:text-primary-foreground"
              >
                <LogOut className="h-4 w-4" />
              </button>
            </>
          )}
        </div>
        {!collapsed && (
          <div className="mt-1 flex items-center gap-1 px-1 text-primary-foreground/50">
            {/* Gated like its entry in the menu above. This copy was not, so
                somebody without organization:read was offered a link that only
                ever refused them. */}
            {(user.isSuperAdmin || hasPermission(user.permissions, "organization:read")) && (
              <a href="/settings" className="flex items-center gap-1.5 rounded-md px-2 py-1 text-xs transition-colors hover:text-primary-foreground">
                <Settings className="h-3.5 w-3.5" /> Settings
              </a>
            )}
            <button className="flex items-center gap-1.5 rounded-md px-2 py-1 text-xs transition-colors hover:text-primary-foreground">
              <LifeBuoy className="h-3.5 w-3.5" /> Help
            </button>
          </div>
        )}
      </SidebarFooter>
    </Sidebar>
  );
}
