import * as XLSX from "xlsx";
import { jsPDF } from "jspdf";
import autoTable from "jspdf-autotable";
import { api, type QueryParams } from "@/lib/api";

export interface ExportColumn<T> {
  header: string;
  /** Cell value. Return a number for numeric Excel cells (e.g. amounts), else a string. */
  value: (row: T) => string | number;
}

const EXPORT_PAGE_SIZE = 100; // server caps pageSize at 100
const MAX_PAGES = 1000; // runaway guard

/**
 * Fetch every row matching the given filters, ignoring UI pagination.
 * `params` are the list's current filters; page/pageSize are overridden here.
 */
export async function fetchAllRows<T>(resource: string, params: QueryParams = {}): Promise<T[]> {
  const rows: T[] = [];
  let page = 1;
  while (page <= MAX_PAGES) {
    const { data, meta } = await api.getList<T>(resource, { ...params, page, pageSize: EXPORT_PAGE_SIZE });
    rows.push(...data);
    const pageCount = meta.pageCount ?? 1;
    if (page >= pageCount || data.length === 0) break;
    page += 1;
  }
  return rows;
}

function matrix<T>(columns: ExportColumn<T>[], rows: T[]) {
  const headers = columns.map((c) => c.header);
  const body = rows.map((r) => columns.map((c) => c.value(r)));
  return { headers, body };
}

export function exportToExcel<T>(filename: string, sheetTitle: string, columns: ExportColumn<T>[], rows: T[]): void {
  const { headers, body } = matrix(columns, rows);
  const ws = XLSX.utils.aoa_to_sheet([headers, ...body]);
  // Reasonable column widths based on header length.
  ws["!cols"] = headers.map((h) => ({ wch: Math.max(12, Math.min(40, h.length + 4)) }));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, sheetTitle.slice(0, 31) || "Export");
  XLSX.writeFile(wb, filename.endsWith(".xlsx") ? filename : `${filename}.xlsx`);
}

/** One sheet of a workbook: a title and its rows; `total` adds a last row summing every numeric column. */
export interface ExportSheet<T> { title: string; rows: T[]; total?: boolean }

/**
 * Several sheets in one Excel file (2026-10-30: the payroll run as Dubai, India and All). Each sheet has the same
 * columns; a total row, when asked for, sums the columns whose every value is a number and labels the first.
 */
export function exportSheetsToExcel<T>(
  filename: string, columns: ExportColumn<T>[], sheets: ExportSheet<T>[],
  /** Sheets after those, each with its own columns: the first row is its headers (2026-12-04: the payroll run's every line). */
  extra: { title: string; rows: Array<Array<string | number>> }[] = [],
): void {
  const wb = XLSX.utils.book_new();
  for (const sheet of sheets) {
    const { headers, body } = matrix(columns, sheet.rows);
    if (sheet.total && body.length) {
      const sums: Array<string | number> = columns.map((_, i) => (body.every((r) => typeof r[i] === "number")
        ? Math.round(body.reduce((a, r) => a + (r[i] as number), 0) * 100) / 100 : ""));
      sums[0] = "Total";
      body.push(sums);
    }
    const ws = XLSX.utils.aoa_to_sheet([headers, ...body]);
    ws["!cols"] = headers.map((h) => ({ wch: Math.max(12, Math.min(40, h.length + 4)) }));
    XLSX.utils.book_append_sheet(wb, ws, sheet.title.replace(/[\\/?*[\]:]/g, " ").slice(0, 31) || "Sheet");
  }
  for (const sheet of extra) {
    if (sheet.rows.length < 2) continue;
    const ws = XLSX.utils.aoa_to_sheet(sheet.rows);
    ws["!cols"] = sheet.rows[0]!.map((_, i) => ({
      wch: Math.max(12, Math.min(50, ...sheet.rows.map((r) => String(r[i] ?? "").length + 2))),
    }));
    XLSX.utils.book_append_sheet(wb, ws, sheet.title.replace(/[\\/?*[\]:]/g, " ").slice(0, 31) || "Sheet");
  }
  XLSX.writeFile(wb, filename.endsWith(".xlsx") ? filename : `${filename}.xlsx`);
}

/**
 * A workbook whose sheets each have their own columns (2026-11-25: the Revenue report by salesperson — an overview
 * sheet, then one sheet per person). Each column is as wide as its longest value.
 */
export function exportWorkbook(filename: string, sheets: { title: string; rows: Array<Array<string | number>> }[]): void {
  const wb = XLSX.utils.book_new();
  const used = new Set<string>();
  for (const sheet of sheets) {
    let name = sheet.title.replace(/[\\/?*[\]:]/g, " ").trim().slice(0, 31) || "Sheet";
    for (let i = 2; used.has(name.toLowerCase()); i++) name = `${name.slice(0, 31 - String(i).length - 1)} ${i}`;
    used.add(name.toLowerCase());
    const ws = XLSX.utils.aoa_to_sheet(sheet.rows);
    const widths = (sheet.rows[0] ?? []).map((_, c) => Math.max(10, Math.min(45, Math.max(...sheet.rows.map((r) => String(r[c] ?? "").length)) + 2)));
    ws["!cols"] = widths.map((wch) => ({ wch }));
    XLSX.utils.book_append_sheet(wb, ws, name);
  }
  XLSX.writeFile(wb, filename.endsWith(".xlsx") ? filename : `${filename}.xlsx`);
}

export function exportToPdf<T>(title: string, filename: string, columns: ExportColumn<T>[], rows: T[]): void {
  const { headers, body } = matrix(columns, rows);
  const doc = new jsPDF({ orientation: columns.length > 6 ? "landscape" : "portrait" });
  const generatedOn = new Date().toISOString().slice(0, 10);
  doc.setFontSize(14);
  doc.text(title, 14, 16);
  doc.setFontSize(9);
  doc.setTextColor(120);
  doc.text(`${rows.length} record${rows.length === 1 ? "" : "s"} · ${generatedOn}`, 14, 22);
  autoTable(doc, {
    head: [headers],
    body: body.map((r) => r.map((c) => (c === null || c === undefined ? "" : String(c)))),
    startY: 26,
    styles: { fontSize: 8, cellPadding: 2, overflow: "linebreak" },
    headStyles: { fillColor: [37, 99, 235], textColor: 255, fontStyle: "bold" },
    alternateRowStyles: { fillColor: [246, 248, 251] },
  });
  doc.save(filename.endsWith(".pdf") ? filename : `${filename}.pdf`);
}

/**
 * CSV, for opening in anything, or feeding on to another system.
 *
 * UTF-8 with a byte-order mark, so Excel reads names in any script. A text
 * cell that would start a formula is prefixed with ', so opening the file can
 * never run one — some of what is exported arrived from other systems.
 */
export function exportToCsv<T>(filename: string, columns: ExportColumn<T>[], rows: T[]): void {
  const { headers, body } = matrix(columns, rows);
  const cell = (value: string | number) => {
    if (typeof value === "number") return String(value);
    let text = String(value ?? "");
    if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
    return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  const csv = [headers, ...body].map((row) => row.map(cell).join(",")).join("\r\n");
  const url = URL.createObjectURL(new Blob(["\uFEFF", csv], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename.endsWith(".csv") ? filename : `${filename}.csv`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
