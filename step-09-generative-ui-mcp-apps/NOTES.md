# Step 09 implementation notes

**Live `/mcp` URL:** [https://learn-mcp-step-09.sheikhmohammad.workers.dev/mcp](https://learn-mcp-step-09.sheikhmohammad.workers.dev/mcp)

## Build and test evidence

- `npm run build:widgets` builds the orders table, sales chart, and order form as self-contained HTML bundles.
- `npm test`: 15 test files passed, 128 tests passed.
- Deployed as `learn-mcp-step-09` on 2026-12-15.

## Client checks

- Claude: OrdersTable widget renders in the chat from `list_orders` (see `claude.png`, checked 2026-12-19).
- ChatGPT custom MCP server: OrdersTable widget renders in the chat with its Load more orders button (see `chatgpt.png`, checked 2026-12-19).
- In both screenshots the widget follows the host's light theme (no hard-coded colours visible); dark mode not captured yet.

## Reflection

### What I learned:

### What was hard and how I got past it:

### What I will learn next on my own:
