import { currentAuth } from "@/lib/current-auth";
import { hasPermission, type Permission } from "@delta/shared";
import { SectionCards } from "@/components/dashboard/section-cards";
import { DashboardOtherCurrencies } from "@/components/dashboard/other-currencies";
import { CashflowChart } from "@/components/dashboard/cashflow-chart";
import { RecentInvoices } from "@/components/dashboard/recent-invoices";
import { TopCustomers } from "@/components/dashboard/top-customers";
import { ExpenseChart } from "@/components/dashboard/expense-chart";
import { AgingSummary } from "@/components/dashboard/aging-summary";
import { PspUnsettledCard } from "@/components/dashboard/psp-unsettled";
import { MyWorkspace, NoAccessYet } from "@/components/dashboard/my-workspace";
import { PendingApprovals } from "@/components/dashboard/pending-approvals";
import { InvoiceApprovals } from "@/components/dashboard/invoice-approvals";
import { ApprovalsModal } from "@/components/dashboard/approvals-modal";
import { DashboardBreakdownProvider } from "@/features/dashboard/DashboardBreakdown";
import { WalletCard } from "@/features/wallet/wallet-card";

export default async function DashboardPage() {
  const session = await currentAuth();
  const name = session?.user.name ?? "there";
  const permissions = session?.user.permissions ?? [];
  const isSuperAdmin = session?.user.isSuperAdmin ?? false;
  const can = (p: Permission) => isSuperAdmin || hasPermission(permissions, p);

  // The overview below is revenue, receivables and aging — the company's
  // finances. Somebody whose access is limited to their own records would get
  // a page of refusals, so they get their own work instead. The same two
  // permissions gate the endpoint that feeds it, so this decides which page to
  // render rather than whether the data is allowed out.
  const seesCompanyFinances = can("report:read") || can("invoice:read");

  if (!seesCompanyFinances) {
    const seesAnything = can("expense:read:own") || can("invoice:read:own");
    // An approver without the company overview still gets the pop-up: some
    // roles decide fund requests or claims without reading the books.
    return seesAnything ? <><ApprovalsModal /><MyWorkspace name={name} /></> : <NoAccessYet name={name} />;
  }

  const now = new Date();
  const currentMonth = now.toLocaleString("en-US", { month: "long" });
  const currentYear = now.getFullYear();

  return (
    <div className="space-y-6 p-4 md:p-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold">Welcome back, {name} 👋</h1>
          <p className="text-sm text-foreground-muted mt-0.5">
            Here&apos;s what&apos;s happening in your workspace today.
          </p>
        </div>
        <div className="text-xs text-foreground-muted bg-surface border border-border rounded-lg px-3 py-2">
          {currentMonth} {currentYear}
        </div>
      </div>

      {/* First in the row: this month's pay from HRMS — earned, deducted, paid (2026-11-04). Nothing without a wallet. */}
      <WalletCard />

      {/* Above the numbers: something waiting on a decision outranks a chart
          of what already happened. Renders nothing when the queue is empty,
          and nothing at all for somebody who cannot approve. */}
      <ApprovalsModal />
      <InvoiceApprovals />
      <PendingApprovals />

      {/* Every card, chart and list below opens where its figure came from (2026-10-26). */}
      <DashboardBreakdownProvider>
      <SectionCards />
      {/* What the cards leave out: money in another currency than the organization's, apart (2026-11-26). */}
      <DashboardOtherCurrencies />

      {/* What the PSPs still hold for us, per account (2026-11-06). Nothing without PSP accounts or banking access. */}
      {can("banking:read") && <PspUnsettledCard />}

      <div className="grid gap-6 lg:grid-cols-7">
        <div className="lg:col-span-4">
          <CashflowChart />
        </div>
        <div className="lg:col-span-3">
          <AgingSummary />
        </div>
      </div>

      <div className="grid gap-6 lg:grid-cols-7">
        <div className="lg:col-span-4">
          <RecentInvoices />
        </div>
        <div className="lg:col-span-3 space-y-6">
          <TopCustomers />
          <ExpenseChart />
        </div>
      </div>
      </DashboardBreakdownProvider>
    </div>
  );
}
