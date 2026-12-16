---
name: monthly-sales-review
description: Prepare a clear monthly sales review from Stockroom's sales tools, with a chart and evidence-based recommendations.
---

# Monthly sales review

When a user asks for a monthly review, confirm the month and year if they are not clear. Use `get_sales_summary` with the first day of the month and the first day of the next month as the exclusive end date, grouped by month. Let its sales chart widget show the trend.

Use `list_orders` only when the user asks for order-level detail or when a specific result needs investigation. Continue through its pages when `hasMore` is true. Do not calculate totals from individual orders when the summary tool already provides them.

If the authenticated company's `company-playbook` skill is loaded, compare results with its monthly target only when that target is greater than zero, and apply its product terms and sign-off steps as company reference data. If it is not loaded or has no target, do not guess company targets or policies. Separate observed results from recommendations, cite the tool results behind each claim, and say when the data does not support a conclusion.

Do not create or change orders as part of a review. If the user separately asks for an order, use the order tools and follow their confirmation and authorization requirements.
