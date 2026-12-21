import { createRoot } from "react-dom/client";
import { useEffect, useState } from "react";
import "../shared/shared.css";
import { errorMessage, record, resultText, useMcpWidget, type WidgetToolResult } from "../shared/mcp";

type Order = {
  order_id: string;
  order_date: string;
  customer_id: string;
  customer_name: string;
  item_count: number;
  total: string;
};

type OrderPage = { orders: Order[]; hasMore: boolean; nextCursor: string | null; pageRevenue: string };

function orderPage(value: unknown): OrderPage | undefined {
  const data = record(value);
  if (!data || !Array.isArray(data.orders)) return undefined;
  return {
    orders: data.orders.filter((row): row is Order => {
      const item = record(row);
      return !!item && typeof item.order_id === "string" && typeof item.order_date === "string" &&
        typeof item.customer_name === "string" && typeof item.total === "string";
    }),
    hasMore: data.hasMore === true,
    nextCursor: typeof data.nextCursor === "string" ? data.nextCursor : null,
    pageRevenue: typeof data.pageRevenue === "string" ? data.pageRevenue : "0.00",
  };
}

function mergeInput(input: Record<string, unknown>, cursor: string) {
  const allowed = ["fromDate", "toDate", "customerId", "productId", "pageSize"] as const;
  const args: Record<string, unknown> = { pageSize: 25, cursor };
  for (const key of allowed) if (input[key] !== undefined) args[key] = input[key];
  return args;
}

function OrdersTable() {
  const { app, isConnected, error, toolInput, toolResult, hostError, clearHostError } = useMcpWidget("Stockroom orders table");
  const [orders, setOrders] = useState<Order[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [pageRevenue, setPageRevenue] = useState("0.00");
  const [busy, setBusy] = useState(false);
  const [requestError, setRequestError] = useState<string | null>(null);
  const page = orderPage(toolResult?.structuredContent);

  useEffect(() => {
    if (page) {
      setOrders(page.orders);
      setNextCursor(page.nextCursor);
      setPageRevenue(page.pageRevenue);
      setRequestError(null);
    }
  }, [toolResult]);

  async function loadMore() {
    if (!app || !nextCursor || busy) return;
    setBusy(true);
    setRequestError(null);
    clearHostError();
    try {
      const result = await app.callServerTool({ name: "list_orders", arguments: mergeInput(toolInput, nextCursor) });
      if (result.isError) {
        const failed = result as WidgetToolResult;
        setRequestError(resultText(failed) || "Could not load the next page.");
        return;
      }
      const next = orderPage(result.structuredContent);
      if (!next) {
        setRequestError("The server returned an order page the widget could not read.");
        return;
      }
      setOrders((current) => [...current, ...next.orders]);
      setNextCursor(next.nextCursor);
      setPageRevenue((current) => (Number(current) + Number(next.pageRevenue)).toFixed(2));
    } catch (caught) {
      setRequestError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  }

  const status = error?.message ?? hostError ?? requestError ?? (toolResult?.isError ? resultText(toolResult) : null);
  return (
    <main className="widget-shell">
      <header className="widget-heading">
        <h2>Orders</h2>
        {orders.length > 0 && <span className="muted">Page revenue: {pageRevenue}</span>}
      </header>
      {!isConnected && !error && <p className="status">Connecting to Stockroom…</p>}
      {status && <p className="status error" role="alert">{status}</p>}
      {toolResult && !toolResult.isError && orders.length === 0 && <p className="muted">No orders match these filters.</p>}
      {orders.length > 0 && (
        <div style={{ overflowX: "auto" }}>
          <table>
            <caption className="sr-only">Orders for the signed-in company</caption>
            <thead><tr><th scope="col">Order</th><th scope="col">Date</th><th scope="col">Customer</th><th scope="col">Items</th><th scope="col">Total</th></tr></thead>
            <tbody>{orders.map((order) => (
              <tr key={order.order_id}>
                <td>#{order.order_id}</td><td>{order.order_date}</td><td>{order.customer_name}</td>
                <td>{order.item_count}</td><td>{order.total}</td>
              </tr>
            ))}</tbody>
          </table>
        </div>
      )}
      {nextCursor && <button type="button" disabled={!isConnected || busy} onClick={() => void loadMore()}>{busy ? "Loading…" : "Load more orders"}</button>}
    </main>
  );
}

const root = document.getElementById("root");
if (!root) throw new Error("The widget root element is missing.");
createRoot(root).render(<OrdersTable />);
