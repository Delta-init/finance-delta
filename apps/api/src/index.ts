// First: in the demo's own process it checks the database and closes every way out, before a setting is read.
import { isDemoChild } from "./demo/child";
import { fileURLToPath } from "node:url";
import express from "express";
import cors from "cors";
import helmet from "helmet";
import cookieParser from "cookie-parser";
import { env, assertMailConfigSane } from "./config/env";
import { startLmsProvisionWorker } from "./jobs/lms-provision.worker";
import { connectDb } from "./config/db";
import { logger } from "./lib/logger";
import { ok } from "./lib/http";
import { errorHandler, notFound } from "./middleware/errorHandler";
import authRoutes from "./modules/auth/auth.routes";
import userRoutes from "./modules/user/user.routes";
import roleRoutes from "./modules/role/role.routes";
import customerRoutes from "./modules/customer/customer.routes";
import quotationRoutes from "./modules/quotation/quotation.routes";
import salesOrderRoutes from "./modules/salesorder/salesorder.routes";
import tagRoutes from "./modules/tag/tag.routes";
import departmentRoutes from "./modules/department/department.routes";
import invoiceRoutes from "./modules/invoice/invoice.routes";
import integrationRoutes from "./modules/integrations/integrations.routes";
import portalRoutes from "./modules/integrations/portal.routes";
import lmsRoutes from "./modules/integrations/lms.routes";
import organizationRoutes from "./modules/organization/organization.routes";
import searchRoutes from "./modules/search/search.routes";
import suggestionsRoutes from "./modules/suggestions/suggestions.routes";
import creditNoteRoutes from "./modules/credit-note/credit-note.routes";
import paymentRoutes from "./modules/invoice/payment.routes";
import vendorRoutes from "./modules/vendor/vendor.routes";
import purchaseOrderRoutes from "./modules/purchase-order/purchase-order.routes";
import procurementRoutes from "./modules/procurement/procurement.routes";
import advanceRoutes from "./modules/advances/advances.routes";
import hiringRoutes from "./modules/hiring/hiring.routes";
import oneTimePaymentRoutes from "./modules/one-time-payments/one-time-payments.routes";
import reimbursementRoutes from "./modules/reimbursements/reimbursements.routes";
import billRoutes from "./modules/bill/bill.routes";
import vendorCreditRoutes from "./modules/vendor-credit/vendor-credit.routes";
import expenseRoutes from "./modules/expense/expense.routes";
import paymentVoucherRoutes from "./modules/payment-voucher/payment-voucher.routes";
import unidentifiedReceiptRoutes from "./modules/unidentified-receipt/unidentified-receipt.routes";
import refundVoucherRoutes from "./modules/refund-voucher/refund-voucher.routes";
import customerRefundRoutes from "./modules/customer-refund/customer-refund.routes";
import expenseCategoryRoutes from "./modules/expense-category/expense-category.routes";
import bankingRoutes from "./modules/banking/banking.routes";
import inventoryRoutes from "./modules/inventory/inventory.routes";
import reportRoutes from "./modules/reports/reports.routes";
import commissionRoutes from "./modules/commission/commission.routes";
import crmCommissionRoutes from "./modules/crm-commission/crm-commission.routes";
import csCommissionRoutes from "./modules/cs-commission/cs-commission.routes";
import loanRoutes from "./modules/loan/loan.routes";
import platformRoutes from "./modules/platform/platform.routes";
import dashboardRoutes from "./modules/dashboard/dashboard.routes";
import payrollMappingRoutes from "./modules/payroll-mapping/mapping.routes";
import payrollRoutes from "./modules/payroll/payroll.routes";
import budgetRoutes from "./modules/budget/budget.routes";
import approvalsRoutes from "./modules/approvals/approvals.routes";
import lateEntryRoutes from "./modules/late-entry/late-entry.routes";
import tdsRoutes from "./modules/tds/tds.routes";
import emailLogRoutes from "./modules/email-log/email-log.routes";
import tetraDepositRoutes from "./modules/tetra-deposit/tetra-deposit.routes";
import balancePaymentRoutes from "./modules/balance-payment/balance-payment.routes";
import courseChangeRoutes from "./modules/course-change/course-change.routes";
import walletRoutes from "./modules/wallet/wallet.routes";
import { startRecurringWorker } from "./jobs/recurring-invoice.worker";
import { startReminderWorker } from "./jobs/reminder.worker";
import { startRecurringExpenseWorker } from "./jobs/recurring-expense.worker";
import { startPayrollWaitingWorker } from "./jobs/payroll-waiting.worker";
import { startDepartmentSyncWorker } from "./jobs/department-sync.worker";
import { startProcurementWaitingWorker } from "./jobs/procurement-waiting.worker";
import { startTetraDepositWorker } from "./jobs/tetra-deposit.worker";
import { startCommissionFeeUpdateWorker } from "./jobs/commission-fee-update.worker";
import { startInstalmentReminderWorker } from "./jobs/instalment-reminder.worker";
import { startMailRetryWorker } from "./jobs/mail-retry.worker";
import { activityLogger } from "./modules/activity-log/activity-log.middleware";
import activityLogRoutes from "./modules/activity-log/activity-log.routes";
import { DEMO_PREFIX, demoDoor, demoEntry } from "./demo/inside";
import { demoGuard, demoSignIn } from "./demo/session";

async function bootstrap() {
  // Before anything else: a mail misconfiguration that only shows up per-email,
  // in a background dispatch nobody is watching, is caught here while somebody
  // is still looking at the console.
  assertMailConfigSane();

  await connectDb();

  const app = express();

  app.use(helmet());
  app.use(
    cors({
      origin: env.WEB_ORIGIN.split(",").map((o) => o.trim()),
      credentials: true,
    }),
  );
  // A demo person's requests go whole to the demo inside this server, before anything here reads them (demo/inside.ts).
  if (isDemoChild()) app.use(demoGuard);
  else {
    demoEntry(fileURLToPath(import.meta.url));
    app.use(DEMO_PREFIX, demoDoor);
  }
  app.use(
    express.json({
      limit: "1mb",
      // Kept so a signed request can be verified against the bytes that
      // actually arrived. Re-serialising the parsed body would change key
      // order or number formatting and break honest signatures.
      verify: (req, _res, buf) => {
        (req as typeof req & { rawBody?: Buffer }).rawBody = buf;
      },
    }),
  );
  app.use(cookieParser());

  app.get("/health", (_req, res) => ok(res, { status: "ok" }));

  const api = express.Router();
  // The Logs page (2026-12-10): every change, written as its request ends. Before every route, in none's way.
  api.use(activityLogger);
  // In the demo: the pass Root's demo signed, and the demo's own super admin (demo/session.ts).
  if (isDemoChild()) api.post("/auth/sso-login", demoSignIn);
  api.use("/auth", authRoutes);
  api.use("/users", userRoutes);
  api.use("/roles", roleRoutes);
  api.use("/customers", customerRoutes);
  api.use("/quotations", quotationRoutes);
  api.use("/sales-orders", salesOrderRoutes);
  api.use("/tags", tagRoutes);
  api.use("/departments", departmentRoutes);
  api.use("/invoices", invoiceRoutes);
  // Signed server-to-server calls. Guarded by its own middleware, not the
  // session cookie every other route uses.
  api.use("/integrations", integrationRoutes);
  // The Root portal, which authenticates with its own shared secret rather
  // than the signed scheme the CRM integration uses.
  api.use("/service", portalRoutes);
  // The Delta LMS, asking before it approves a student — with the secret
  // finance already uses to call it.
  api.use("/lms", lmsRoutes);
  api.use("/organizations", organizationRoutes);
  api.use("/search", searchRoutes);
  api.use("/suggestions", suggestionsRoutes);
  api.use("/credit-notes", creditNoteRoutes);
  api.use("/payments", paymentRoutes);
  api.use("/vendors", vendorRoutes);
  api.use("/purchase-orders", purchaseOrderRoutes);
  api.use("/procurement", procurementRoutes);
  api.use("/advances", advanceRoutes);
  api.use("/hiring", hiringRoutes);
  api.use("/one-time-payments", oneTimePaymentRoutes);
  api.use("/reimbursements", reimbursementRoutes);
  api.use("/bills", billRoutes);
  api.use("/vendor-credits", vendorCreditRoutes);
  api.use("/expenses", expenseRoutes);
  // One payment out of a bank account for one or more approved expenses (2026-12-10).
  api.use("/payment-vouchers", paymentVoucherRoutes);
  api.use("/unidentified-receipts", unidentifiedReceiptRoutes);
  // Money back on a purchase cancelled after it was paid (2026-12-10).
  api.use("/refund-vouchers", refundVoucherRoutes);
  // Money back to a customer on an invoice cancelled after it was paid (2026-12-17).
  api.use("/customer-refunds", customerRefundRoutes);
  api.use("/expense-categories", expenseCategoryRoutes);
  api.use("/bank-accounts", bankingRoutes);
  api.use("/inventory", inventoryRoutes);
  api.use("/reports", reportRoutes);
  api.use("/commissions", commissionRoutes);
  // The sales CRMs' commission: a manager approves, accounts pay with the receipt (2026-10-21).
  api.use("/crm-commission", crmCommissionRoutes);
  // The CS Portal's commission, beside the CRMs' (2026-11-03).
  api.use("/cs-commission", csCommissionRoutes);
  api.use("/loans", loanRoutes);
  api.use("/platform", platformRoutes);
  api.use("/dashboard", dashboardRoutes);
  api.use("/payroll-mapping", payrollMappingRoutes);
  api.use("/payroll", payrollRoutes);
  api.use("/budgets", budgetRoutes);
  api.use("/approvals", approvalsRoutes);
  api.use("/late-entries", lateEntryRoutes);
  api.use("/tds", tdsRoutes);
  api.use("/email-logs", emailLogRoutes);
  api.use("/activity-logs", activityLogRoutes);
  api.use("/tetra-deposits", tetraDepositRoutes);
  api.use("/balance-payments", balancePaymentRoutes);
  // Course changes from the sales CRMs (2026-11-23), decided on the Approvals page like balance payments.
  api.use("/course-changes", courseChangeRoutes);
  // My Wallet, from HRMS (2026-11-04) — everyone signed in, their own only.
  api.use("/wallet", walletRoutes);
  app.use("/api/v1", api);

  app.use(notFound);
  app.use(errorHandler);

  if (isDemoChild()) {
    // The demo: today's made-up books, on this machine alone, and none of the timed jobs below.
    await (await import("./demo/seed")).seedDemo();
    app.listen(env.API_PORT, "127.0.0.1");
    return;
  }

  app.listen(env.API_PORT, () => {
    logger.info(`API listening on http://localhost:${env.API_PORT}`);
  });

  // Off in a second process against the same database: these issue invoices
  // and send mail on a timer, and two of them do it twice.
  if (env.RUN_SCHEDULERS) {
    void startRecurringWorker();
    void startReminderWorker();
    void startRecurringExpenseWorker();
    void startPayrollWaitingWorker();
    // HRMS's departments into finance, renamed with it, people moved with it — hourly (2026-11-05).
    void startDepartmentSyncWorker();
    void startProcurementWaitingWorker();
    startLmsProvisionWorker();
    startTetraDepositWorker();
    // Partial enrolments (2026-10-11): money changes to CS Portal, and
    // the client's instalment reminders at 10:00 UAE.
    startCommissionFeeUpdateWorker();
    startInstalmentReminderWorker();
    // Emails the mail server refused for now ("try again later"), sent again (2026-11-18).
    startMailRetryWorker();
  } else {
    logger.warn("RUN_SCHEDULERS=false — the timed jobs are not running in this process");
  }
}

bootstrap().catch((err) => {
  logger.error({ err }, "Failed to start API");
  process.exit(1);
});
