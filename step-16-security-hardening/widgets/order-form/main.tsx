import { createRoot } from "react-dom/client";
import { useState, type FormEvent } from "react";
import "../shared/shared.css";
import { errorMessage, record, resultText, useMcpWidget, type WidgetToolResult } from "../shared/mcp";

type Option = { id: string; name: string; sku: string | null; listPrice: string | null };
type OptionPage = { matches: Option[]; hasMore: boolean; nextCursor: string | null };
type OptionKind = "customer" | "product";
type OrderLine = { product: Option; quantity: number };

function optionPage(value: unknown): OptionPage | undefined {
  const data = record(value);
  if (!data || !Array.isArray(data.matches)) return undefined;
  const matches = data.matches.flatMap((value): Option[] => {
    const item = record(value);
    if (!item || typeof item.id !== "string" || typeof item.name !== "string") return [];
    return [{
      id: item.id,
      name: item.name,
      sku: typeof item.sku === "string" ? item.sku : null,
      listPrice: typeof item.listPrice === "string" ? item.listPrice : null,
    }];
  });
  return {
    matches,
    hasMore: data.hasMore === true,
    nextCursor: typeof data.nextCursor === "string" ? data.nextCursor : null,
  };
}

function OrderForm() {
  const { app, isConnected, error, toolResult, hostError, clearHostError } = useMcpWidget("Stockroom order form");
  const [customerQuery, setCustomerQuery] = useState("");
  const [productQuery, setProductQuery] = useState("");
  const [customerPage, setCustomerPage] = useState<OptionPage | null>(null);
  const [productPage, setProductPage] = useState<OptionPage | null>(null);
  const [selectedCustomer, setSelectedCustomer] = useState<Option | null>(null);
  const [lines, setLines] = useState<OrderLine[]>([]);
  const [orderDate, setOrderDate] = useState("");
  const [busyKind, setBusyKind] = useState<OptionKind | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  async function search(kind: OptionKind, query: string, cursor?: string) {
    const normalized = query.trim();
    if (!app || normalized.length < 2 || busyKind) return;
    setBusyKind(kind);
    setFormError(null);
    clearHostError();
    try {
      const result = await app.callServerTool({
        name: "search_order_options",
        arguments: { kind, query: normalized, pageSize: 20, ...(cursor ? { cursor } : {}) },
      });
      if (result.isError) {
        setFormError(resultText(result as WidgetToolResult) || `Could not search ${kind}s.`);
        return;
      }
      const page = optionPage(result.structuredContent);
      if (!page) {
        setFormError(`The server returned ${kind} choices the form could not read.`);
        return;
      }
      const setPage = kind === "customer" ? setCustomerPage : setProductPage;
      setPage((current) => cursor && current
        ? { ...page, matches: [...current.matches, ...page.matches] }
        : page);
    } catch (caught) {
      setFormError(errorMessage(caught));
    } finally {
      setBusyKind(null);
    }
  }

  function addProduct(product: Option) {
    setSuccess(null);
    setFormError(null);
    if (!lines.some((line) => line.product.id === product.id) && lines.length >= 50) {
      setFormError("An order can contain at most 50 different products.");
      return;
    }
    setLines((current) => {
      const existing = current.find((line) => line.product.id === product.id);
      if (existing) return current.map((line) => line.product.id === product.id ? { ...line, quantity: Math.min(10_000, line.quantity + 1) } : line);
      return [...current, { product, quantity: 1 }];
    });
  }

  function changeQuantity(productId: string, raw: string) {
    const quantity = Number(raw);
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 10_000) return;
    setLines((current) => current.map((line) => line.product.id === productId ? { ...line, quantity } : line));
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!app || !selectedCustomer || lines.length === 0 || submitting) return;
    setSubmitting(true);
    setFormError(null);
    setSuccess(null);
    clearHostError();
    try {
      // The host brokers this MCP call from the sandboxed widget to the server.
      const result = await app.callServerTool({
        name: "create_order",
        arguments: {
          customerId: selectedCustomer.id,
          ...(orderDate ? { orderDate } : {}),
          items: lines.map((line) => ({ productId: line.product.id, quantity: line.quantity })),
        },
      });
      if (result.isError) {
        setFormError(resultText(result as WidgetToolResult) || "The order was not created. Check the details and try again.");
        return;
      }
      const data = record(result.structuredContent);
      const orderId = typeof data?.orderId === "string" ? data.orderId : "created";
      const total = typeof data?.total === "string" ? data.total : "";
      setSuccess(`Order ${orderId}${total ? ` created for ${total}` : " created"}.`);
    } catch (caught) {
      setFormError(errorMessage(caught));
    } finally {
      setSubmitting(false);
    }
  }

  const message = error?.message ?? hostError ?? formError ?? (toolResult?.isError ? resultText(toolResult) : null);

  return (
    <main className="widget-shell">
      <header className="widget-heading"><h2>Prepare an order</h2><span className="muted">Prices are checked again on submit.</span></header>
      {!isConnected && !error && <p className="status">Connecting to Stockroom…</p>}
      {message && <p className="status error" role="alert">{message}</p>}
      {success && <p className="status success" role="status">{success}</p>}

      <section className="choice-section" aria-labelledby="customer-heading">
        <h3 id="customer-heading">Customer</h3>
        {selectedCustomer ? (
          <div className="selected-choice"><span>{selectedCustomer.name}</span><button type="button" onClick={() => setSelectedCustomer(null)}>Change</button></div>
        ) : (
          <>
            <div className="search-row">
              <label className="sr-only" htmlFor="customer-search">Search customers</label>
              <input id="customer-search" value={customerQuery} onChange={(event) => setCustomerQuery(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); void search("customer", customerQuery); } }} placeholder="Search customer name or ID" />
              <button type="button" disabled={!isConnected || busyKind !== null || customerQuery.trim().length < 2} onClick={() => void search("customer", customerQuery)}>{busyKind === "customer" ? "Searching…" : "Search"}</button>
            </div>
            {customerPage && <OptionList kind="customer" options={customerPage.matches} selectedId={null} onChoose={setSelectedCustomer} hasMore={customerPage.hasMore} busy={busyKind === "customer"} onMore={() => void search("customer", customerQuery, customerPage.nextCursor ?? undefined)} />}
          </>
        )}
      </section>

      <section className="choice-section" aria-labelledby="product-heading">
        <h3 id="product-heading">Products</h3>
        <div className="search-row">
          <label className="sr-only" htmlFor="product-search">Search products</label>
          <input id="product-search" value={productQuery} onChange={(event) => setProductQuery(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); void search("product", productQuery); } }} placeholder="Search product name, SKU, or ID" />
          <button type="button" disabled={!isConnected || busyKind !== null || productQuery.trim().length < 2} onClick={() => void search("product", productQuery)}>{busyKind === "product" ? "Searching…" : "Search"}</button>
        </div>
        {productPage && <OptionList kind="product" options={productPage.matches} selectedId={null} onChoose={addProduct} hasMore={productPage.hasMore} busy={busyKind === "product"} onMore={() => void search("product", productQuery, productPage.nextCursor ?? undefined)} />}
      </section>

      <form className="order-fields" onSubmit={(event) => void submit(event)}>
        <label htmlFor="order-date">Order date <span className="muted">(optional)</span></label>
        <input id="order-date" type="date" value={orderDate} onChange={(event) => setOrderDate(event.target.value)} />
        <h3>Order lines</h3>
        {lines.length === 0 ? <p className="muted">Search for a product and add it to this order.</p> : (
          <div className="line-list">
            {lines.map((line) => (
              <div className="line-item" key={line.product.id}>
                <span>{line.product.name}{line.product.sku ? ` (${line.product.sku})` : ""}<small>{line.product.listPrice ? `List price ${line.product.listPrice}` : "Price checked at submission"}</small></span>
                <label>Qty <input aria-label={`Quantity for ${line.product.name}`} type="number" min="1" max="10000" value={line.quantity} onChange={(event) => changeQuantity(line.product.id, event.target.value)} /></label>
                <button type="button" aria-label={`Remove ${line.product.name}`} onClick={() => setLines((current) => current.filter((item) => item.product.id !== line.product.id))}>Remove</button>
              </div>
            ))}
          </div>
        )}
        <button className="submit-order" type="submit" disabled={!isConnected || submitting || !selectedCustomer || lines.length === 0}>{submitting ? "Creating order…" : "Review and create order"}</button>
      </form>
    </main>
  );
}

function OptionList({
  kind,
  options,
  selectedId,
  onChoose,
  hasMore,
  busy,
  onMore,
}: {
  kind: OptionKind;
  options: Option[];
  selectedId: string | null;
  onChoose: (option: Option) => void;
  hasMore: boolean;
  busy: boolean;
  onMore: () => void;
}) {
  if (!options.length) return <p className="muted">No {kind} matches yet.</p>;
  return (
    <div className="option-list" role="list" aria-label={`${kind} search results`}>
      {options.map((option) => (
        <div className="option-row" role="listitem" key={option.id}>
          <span>{option.name}<small>{option.sku ? `${option.sku} · ` : ""}{option.listPrice ? option.listPrice : `ID ${option.id}`}</small></span>
          <button type="button" aria-pressed={selectedId === option.id} onClick={() => onChoose(option)}>{kind === "customer" ? "Select" : "Add"}</button>
        </div>
      ))}
      {hasMore && <button type="button" disabled={busy} onClick={onMore}>{busy ? "Loading…" : `Load more ${kind}s`}</button>}
    </div>
  );
}

const root = document.getElementById("root");
if (!root) throw new Error("The widget root element is missing.");
createRoot(root).render(<OrderForm />);
