"use client";

import { use, useEffect } from "react";
import { formatMoney, paymentMethodLabel } from "@delta/shared";
import { usePaymentVoucher } from "@/features/payment-vouchers/api";
import { useOrganization } from "@/features/organization/api";
import { PrintBrandMark } from "@/components/print/brand-mark";
import { PrintCloseButton } from "@/components/print/close-button";

/**
 * A payment voucher on paper (2026-12-10): who was paid, how, from where, and the expenses the payment covered —
 * with lines to sign for who prepared, approved and received it.
 */
export default function PrintPaymentVoucherPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const { data: v, isLoading } = usePaymentVoucher(id);
  const { data: org } = useOrganization();

  useEffect(() => {
    if (v) {
      document.title = `Payment Voucher ${v.voucherNumber}`;
      const t = setTimeout(() => window.print(), 400);
      return () => clearTimeout(t);
    }
  }, [v]);

  if (isLoading) return <div className="flex h-screen items-center justify-center text-sm text-gray-400">Preparing document…</div>;
  if (!v) return <div className="flex h-screen items-center justify-center text-sm text-gray-400">Payment voucher not found.</div>;

  const voided = v.status === "voided";
  const th: React.CSSProperties = { padding: "8px 10px", fontWeight: 600, fontSize: 11, textTransform: "uppercase", letterSpacing: 0.5 };
  const td: React.CSSProperties = { padding: "8px 10px" };

  return (
    <>
      <style>{`
        @media print {
          @page { margin: 20mm; size: A4; }
          body { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
          .no-print { display: none !important; }
        }
        body { font-family: system-ui, sans-serif; color: #111; background: #fff; margin: 0; }
      `}</style>

      <div style={{ maxWidth: 740, margin: "0 auto", padding: "40px 32px" }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", marginBottom: 28, paddingBottom: 24, borderBottom: "2px solid #e2e8f0" }}>
          <PrintBrandMark fallbackBranding={org?.branding} name={org?.name} />
          <div style={{ textAlign: "right" }}>
            <div style={{ fontSize: 22, fontWeight: 700, letterSpacing: -0.5 }}>PAYMENT VOUCHER</div>
            <div style={{ fontSize: 15, fontWeight: 600, color: "#2563eb" }}>{v.voucherNumber}</div>
            <div style={{ fontSize: 12, color: "#64748b" }}>Paid on {v.paidOn}</div>
            {voided && (
              <div style={{ marginTop: 6, display: "inline-block", padding: "2px 10px", borderRadius: 99, fontSize: 11, fontWeight: 700, background: "#dc262620", color: "#dc2626" }}>VOIDED</div>
            )}
          </div>
        </div>

        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 24, marginBottom: 28 }}>
          <div>
            <div style={{ fontSize: 10, textTransform: "uppercase", letterSpacing: 1, color: "#64748b", marginBottom: 4 }}>Paid to</div>
            <div style={{ fontWeight: 600, fontSize: 15 }}>{v.payeeName}</div>
          </div>
          <div style={{ textAlign: "right", fontSize: 12, lineHeight: 1.7 }}>
            <div><span style={{ color: "#64748b" }}>Paid by: </span><span style={{ fontWeight: 500 }}>{paymentMethodLabel(v.paymentMethod)}</span></div>
            <div><span style={{ color: "#64748b" }}>Paid from: </span><span style={{ fontWeight: 500 }}>{v.bankAccountName}</span></div>
            {v.reference && <div><span style={{ color: "#64748b" }}>Reference: </span><span style={{ fontWeight: 500 }}>{v.reference}</span></div>}
          </div>
        </div>

        {voided && v.voided && (
          <div style={{ background: "#fef2f2", border: "1px solid #fecaca", borderRadius: 8, padding: "10px 14px", marginBottom: 20, fontSize: 12, color: "#7f1d1d" }}>
            <strong>Voided</strong>{v.voided.byName ? ` by ${v.voided.byName}` : ""}{v.voided.at ? ` on ${v.voided.at.slice(0, 10)}` : ""} — {v.voided.reason}
          </div>
        )}

        <table style={{ width: "100%", borderCollapse: "collapse", marginBottom: 20, fontSize: 13 }}>
          <thead>
            <tr style={{ background: "#1e3a8a", color: "#fff" }}>
              <th style={{ ...th, textAlign: "left" }}>Expense</th>
              <th style={{ ...th, textAlign: "left" }}>Description</th>
              <th style={{ ...th, textAlign: "right" }}>Its amount</th>
              <th style={{ ...th, textAlign: "right" }}>Paid</th>
              <th style={{ ...th, textAlign: "right" }}>Left after</th>
            </tr>
          </thead>
          <tbody>
            {v.lines.map((l, i) => (
              <tr key={l.expenseId} style={{ borderBottom: "1px solid #e2e8f0", background: i % 2 === 1 ? "#f8fafc" : "#fff" }}>
                <td style={{ ...td, whiteSpace: "nowrap", fontWeight: 600 }}>{l.expenseNumber}</td>
                <td style={td}>{l.description}{l.categoryName ? <div style={{ fontSize: 11, color: "#64748b" }}>{l.categoryName}</div> : null}</td>
                <td style={{ ...td, textAlign: "right", whiteSpace: "nowrap" }}>{formatMoney(l.expenseTotalMinor, v.currency)}</td>
                <td style={{ ...td, textAlign: "right", whiteSpace: "nowrap", fontWeight: 600 }}>{formatMoney(l.amountMinor, v.currency)}</td>
                <td style={{ ...td, textAlign: "right", whiteSpace: "nowrap" }}>{l.leftMinor > 0 ? formatMoney(l.leftMinor, v.currency) : "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>

        <div style={{ display: "flex", justifyContent: "flex-end", marginBottom: 28 }}>
          <div style={{ width: 280, display: "flex", justifyContent: "space-between", padding: "8px 0", borderTop: "2px solid #1e3a8a", fontSize: 15, fontWeight: 700 }}>
            <span>Total paid</span>
            <span style={{ textDecoration: voided ? "line-through" : undefined }}>{formatMoney(v.totalMinor, v.currency)}</span>
          </div>
        </div>

        {v.notes && <div style={{ fontSize: 12, color: "#475569", marginBottom: 28 }}><strong>Notes: </strong>{v.notes}</div>}

        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 28, marginTop: 56, fontSize: 11, color: "#64748b" }}>
          {[["Prepared by", v.createdByName], ["Approved by", ""], ["Received by", ""]].map(([label, name]) => (
            <div key={label}>
              <div style={{ height: 28, fontSize: 12, color: "#111" }}>{name}</div>
              <div style={{ borderTop: "1px solid #94a3b8", paddingTop: 6 }}>{label}</div>
            </div>
          ))}
        </div>

        <div className="no-print" style={{ display: "flex", gap: 8, marginTop: 32 }}>
          <button onClick={() => window.print()} style={{ padding: "8px 20px", background: "#2563eb", color: "#fff", border: "none", borderRadius: 6, cursor: "pointer", fontSize: 13, fontWeight: 600 }}>
            Print / Save as PDF
          </button>
          <PrintCloseButton fallbackHref={`/payment-vouchers/${id}`} />
        </div>
      </div>
    </>
  );
}
