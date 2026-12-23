import { createRoot } from "react-dom/client";
import { useEffect, useMemo, useState } from "react";
import "../shared/shared.css";
import { errorMessage, record, resultText, useMcpWidget, type WidgetToolResult } from "../shared/mcp";

type StatusView = {
  runId: string;
  status: string;
  workflowStatus: string;
  currentStep: string;
  periodStart: string;
  periodEnd: string;
  monthCount: number;
  progress: { pagesRead: number; ordersRead: number };
  confirmation: { estimatedOrderCount: number | null };
  summary: null | {
    totalRevenue: string;
    orderCount: number;
    unitCount: number;
    topMonth: { period: string; revenue: string } | null;
    topProduct: { name: string; revenue: string } | null;
    topCustomer: { name: string; revenue: string } | null;
  };
  refusalReason: string | null;
  cancelReason: string | null;
  error: { step: string; reason: string; nextAction: string } | null;
};

function parseStatus(value: unknown): StatusView | null {
  const r = record(value);
  if (!r || typeof r.runId !== "string" || typeof r.status !== "string") return null;
  const progress = record(r.progress) ?? {};
  const confirmation = record(r.confirmation) ?? {};
  const summary = record(r.summary);
  return {
    runId: r.runId,
    status: String(r.status),
    workflowStatus: typeof r.workflowStatus === "string" ? r.workflowStatus : "unknown",
    currentStep: typeof r.currentStep === "string" ? r.currentStep : "",
    periodStart: typeof r.periodStart === "string" ? r.periodStart : "",
    periodEnd: typeof r.periodEnd === "string" ? r.periodEnd : "",
    monthCount: typeof r.monthCount === "number" ? r.monthCount : 0,
    progress: { pagesRead: Number(progress.pagesRead ?? 0), ordersRead: Number(progress.ordersRead ?? 0) },
    confirmation: { estimatedOrderCount: confirmation.estimatedOrderCount == null ? null : Number(confirmation.estimatedOrderCount) },
    summary: summary ? {
      totalRevenue: String(summary.totalRevenue ?? "0"),
      orderCount: Number(summary.orderCount ?? 0),
      unitCount: Number(summary.unitCount ?? 0),
      topMonth: record(summary.topMonth) ? { period: String(record(summary.topMonth)!.period), revenue: String(record(summary.topMonth)!.revenue) } : null,
      topProduct: record(summary.topProduct) ? { name: String(record(summary.topProduct)!.name), revenue: String(record(summary.topProduct)!.revenue) } : null,
      topCustomer: record(summary.topCustomer) ? { name: String(record(summary.topCustomer)!.name), revenue: String(record(summary.topCustomer)!.revenue) } : null,
    } : null,
    refusalReason: typeof r.refusalReason === "string" ? r.refusalReason : null,
    cancelReason: typeof r.cancelReason === "string" ? r.cancelReason : null,
    error: record(r.error) ? { step: String(record(r.error)!.step ?? ""), reason: String(record(r.error)!.reason ?? ""), nextAction: String(record(r.error)!.nextAction ?? "") } : null,
  };
}

function badge(status: string): string {
  if (status === "published") return "Done";
  if (status === "cancelled") return "Cancelled";
  if (status === "failed") return "Failed";
  if (status === "refused" || status === "expired") return "Stopped";
  if (status === "awaiting_confirmation") return "Input needed";
  if (status === "awaiting_approval") return "Waiting for approval";
  return "In progress";
}

function TaskStatus() {
  const { app, isConnected, error, toolInput, toolResult, hostError, clearHostError } = useMcpWidget("Stockroom report task");
  const [view, setView] = useState<StatusView | null>(null);
  const [busy, setBusy] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const fromResult = useMemo(() => parseStatus(toolResult?.structuredContent), [toolResult]);
  useEffect(() => { if (fromResult) setView(fromResult); }, [fromResult]);
  const runId = view?.runId ?? (typeof toolInput.runId === "string" ? toolInput.runId : "");

  async function refresh() {
    if (!app || !runId || busy) return;
    setBusy(true);
    setLocalError(null);
    clearHostError();
    try {
      const result = await app.callServerTool({ name: "get_report_status", arguments: { runId } });
      if (result.isError) {
        setLocalError(resultText(result as WidgetToolResult) || "Could not load report status.");
        return;
      }
      const next = parseStatus(result.structuredContent);
      if (next) setView(next);
      else setLocalError("The server returned a status the widget could not read.");
    } catch (e) {
      setLocalError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  const status = localError ?? error?.message ?? hostError ?? (toolResult?.isError ? resultText(toolResult) : null);
  const summary = view?.summary;
  const terminal = view ? ["published", "refused", "expired", "failed", "cancelled"].includes(view.status) : false;
  return (
    <main className="widget-shell">
      <header className="widget-heading">
        <h2>Sales report</h2>
        <div style={{ display: "flex", gap: "8px", alignItems: "center" }}>
          {view && <span className="muted">{badge(view.status)}</span>}
          <button type="button" disabled={!isConnected || !runId || busy} onClick={() => { void refresh(); }}>{busy ? "Refreshing..." : "Refresh"}</button>
        </div>
      </header>
      {!isConnected && !error && <p className="status">Connecting to Stockroom...</p>}
      {status && <p className="status error" role="alert">{status}</p>}
      {!view && !status && <p className="muted">No report status yet.</p>}
      {view && (
        <>
          <p className="muted">Run {view.runId} · {view.periodStart} to {view.periodEnd} ({view.monthCount} months)</p>
          <p><strong>Status:</strong> {view.status} <span className="muted">(workflow: {view.workflowStatus})</span></p>
          <p><strong>Current step:</strong> {view.currentStep}</p>
          {(view.progress.pagesRead > 0 || view.progress.ordersRead > 0) && (
            <p><strong>Progress:</strong> {view.progress.pagesRead} page(s) read, {view.progress.ordersRead} order(s) read.</p>
          )}
          {view.status === "awaiting_confirmation" && (
            <p className="status" role="status">
              Confirmation needed before reading orders{view.confirmation.estimatedOrderCount == null ? "" : ` (estimated orders: ${view.confirmation.estimatedOrderCount})`}. Use the task confirmation prompt to continue or cancel.
            </p>
          )}
          {view.status === "awaiting_approval" && <p className="status">Waiting for a company admin to approve this report.</p>}
          {view.cancelReason && <p className="status error">Cancelled: {view.cancelReason}</p>}
          {view.refusalReason && <p className="status error">Reason: {view.refusalReason}</p>}
          {view.error && <p className="status error">Error at {view.error.step}: {view.error.reason} Next action: {view.error.nextAction}</p>}
          {summary && (
            <section className="choice-section">
              <h3>Finished report</h3>
              <p><strong>Total revenue:</strong> {summary.totalRevenue}</p>
              <p><strong>Orders:</strong> {summary.orderCount} · <strong>Units:</strong> {summary.unitCount}</p>
              <p><strong>Top month:</strong> {summary.topMonth ? `${summary.topMonth.period} (${summary.topMonth.revenue})` : "none"}</p>
              <p><strong>Top product:</strong> {summary.topProduct ? `${summary.topProduct.name} (${summary.topProduct.revenue})` : "none"}</p>
              <p><strong>Top customer:</strong> {summary.topCustomer ? `${summary.topCustomer.name} (${summary.topCustomer.revenue})` : "none"}</p>
            </section>
          )}
          {!terminal && <p className="muted">Refresh to see the latest progress.</p>}
        </>
      )}
    </main>
  );
}

const root = document.getElementById("root");
if (!root) throw new Error("The widget root element is missing.");
createRoot(root).render(<TaskStatus />);

