import { createRoot } from "react-dom/client";
import { useMemo } from "react";
import "../shared/shared.css";
import { record, resultText, useMcpWidget } from "../shared/mcp";

type ChartRow = { label: string; revenue: number };

function chartRows(value: unknown): ChartRow[] {
  const data = record(value);
  if (!data || !Array.isArray(data.rows)) return [];
  return data.rows.flatMap((value) => {
    const row = record(value);
    if (!row) return [];
    const rawLabel = row.label ?? row.period ?? row.product_name ?? row.customer_name;
    const revenue = Number(row.revenue);
    if ((typeof rawLabel !== "string" && typeof rawLabel !== "number") || !Number.isFinite(revenue) || revenue < 0) return [];
    return [{ label: String(rawLabel), revenue }];
  });
}

function SalesChart() {
  const { isConnected, error, toolInput, toolResult, hostError } = useMcpWidget("Stockroom sales chart");
  const rows = useMemo(() => chartRows(toolResult?.structuredContent), [toolResult]);
  const max = Math.max(1, ...rows.map((row) => row.revenue));
  const groupBy = typeof toolInput.groupBy === "string" ? toolInput.groupBy : "sales";
  const width = 760;
  const left = 180;
  const chartWidth = width - left - 24;
  const barHeight = 18;
  const rowHeight = 31;
  const height = Math.max(58, rows.length * rowHeight + 12);
  const status = error?.message ?? hostError ?? (toolResult?.isError ? resultText(toolResult) : null);

  return (
    <main className="widget-shell">
      <header className="widget-heading"><h2>Sales by {groupBy}</h2>{rows.length > 0 && <span className="muted">{rows.length} results</span>}</header>
      {!isConnected && !error && <p className="status">Connecting to Stockroom…</p>}
      {status && <p className="status error" role="alert">{status}</p>}
      {toolResult && !toolResult.isError && rows.length === 0 && <p className="muted">No sales in this date range.</p>}
      {rows.length > 0 && (
        <div style={{ maxHeight: "420px", overflow: "auto" }}>
          <svg role="img" aria-label={`Sales revenue by ${groupBy}`} viewBox={`0 0 ${width} ${height}`} width="100%" height={height} preserveAspectRatio="xMinYMin meet">
            {rows.map((row, index) => {
              const y = 8 + index * rowHeight;
              const barWidth = (row.revenue / max) * chartWidth;
              return (
                <g key={`${row.label}-${index}`}>
                  <text x={left - 10} y={y + 14} textAnchor="end" fill="var(--color-text-primary, currentColor)" fontSize="12">{row.label.slice(0, 28)}</text>
                  <rect x={left} y={y} width={Math.max(1, barWidth)} height={barHeight} rx="4" fill="var(--color-accent, #4f7cac)" />
                  <text x={Math.min(width - 4, left + barWidth + 6)} y={y + 14} fill="var(--color-text-secondary, currentColor)" fontSize="11">{row.revenue.toFixed(2)}</text>
                </g>
              );
            })}
          </svg>
          <ul className="sr-only">{rows.map((row, index) => <li key={`${row.label}-${index}`}>{row.label}: {row.revenue.toFixed(2)}</li>)}</ul>
        </div>
      )}
    </main>
  );
}

const root = document.getElementById("root");
if (!root) throw new Error("The widget root element is missing.");
createRoot(root).render(<SalesChart />);
