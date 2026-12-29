import { z } from "zod";
import {
  businessQuestions,
  createOrderInputSchema,
  postgresBigintId,
  searchOrderOptionsInputSchema,
} from "./sales";
import {
  CONTROL_CHARS_MESSAGE,
  MAX_DATE_SPAN_DAYS,
  MAX_DATE_SPAN_MESSAGE,
  businessDateSchema,
  dateSpanDays,
  hasNoControlChars,
} from "./input-primitives";
import { companyPlaybookSchema } from "./company-playbook";
import { addToDraftInputSchema } from "./user-state";
import { bulkImportOrdersInputSchema, getImportStatusInputSchema } from "./imports";
import {
  approveReportInputSchema,
  generateSalesReportInputSchema,
  getReportStatusInputSchema,
  startSalesReportInputSchema,
} from "./reports";
import {
  listRecentEventsInputSchema,
  subscribeToEventsInputSchema,
  unsubscribeFromEventsInputSchema,
} from "./events";

export const toolInputSchemas = {
  describe_schema: z.object({}).strict(),
  answer_business_question: z.object({
    question: z.enum(businessQuestions).describe("The sales metric or ranking to calculate"),
    year: z.number().int().min(2000).max(2100).default(2025).describe("Calendar year to query; defaults to 2025, which contains the sample sales"),
  }).strict(),
  compare_designs: z.object({
    question: z.enum(businessQuestions).describe("The single named sales question to run against both designs"),
    year: z.number().int().min(2000).max(2100).default(2025).describe("Calendar year to compare; defaults to 2025"),
  }).strict(),
  list_orders: z.object({
    fromDate: businessDateSchema.optional().describe("Include orders on or after this date (1900-01-01 to 2100-12-31)"),
    toDate: businessDateSchema.optional().describe("Exclude orders on or after this date (1900-01-01 to 2100-12-31)"),
    customerId: postgresBigintId.optional(),
    productId: postgresBigintId.optional(),
    pageSize: z.number().int().min(1).max(100).default(25),
    cursor: z.string().min(1).max(512).optional(),
  }).strict().refine((value) => !value.fromDate || !value.toDate || value.fromDate < value.toDate, {
    message: "toDate must be later than fromDate.", path: ["toDate"],
  }).refine(
    (value) => !value.fromDate || !value.toDate || dateSpanDays(value.fromDate, value.toDate) <= MAX_DATE_SPAN_DAYS,
    { message: MAX_DATE_SPAN_MESSAGE, path: ["toDate"] },
  ),
  get_sales_summary: z.object({
    fromDate: businessDateSchema.describe("First day of the summary range (1900-01-01 to 2100-12-31)"),
    toDate: businessDateSchema.describe("Exclusive end of the summary range, at most 5 years after fromDate"),
    groupBy: z.enum(["month", "product", "customer"]),
  }).strict().refine((value) => value.fromDate < value.toDate, {
    message: "toDate must be later than fromDate.", path: ["toDate"],
  }).refine((value) => dateSpanDays(value.fromDate, value.toDate) <= MAX_DATE_SPAN_DAYS, {
    message: MAX_DATE_SPAN_MESSAGE, path: ["toDate"],
  }),
  create_order: createOrderInputSchema,
  add_to_draft: addToDraftInputSchema,
  view_draft: z.object({}).strict(),
  clear_draft: z.object({ confirmationToken: z.string().min(1).max(4096).optional().describe("Sealed confirmation token returned by a previous call. Required only for the two-call confirmation fallback when elicitation is not available.") }).strict(),
  submit_draft: z.object({}).strict(),
  open_order_form: z.object({}).strict(),
  search_order_options: searchOrderOptionsInputSchema,
  list_company_members: z.object({ limit: z.number().int().min(1).max(100).default(50) }).strict(),
  list_my_companies: z.object({}).strict(),
  get_company_settings: z.object({}).strict(),
  update_company_settings: z.object({
    currency: z.string().regex(/^[A-Z]{3}$/).describe("Three-letter ISO currency code, for example USD"),
    fiscalYearStartMonth: z.number().int().min(1).max(12).describe("Month number when the company's fiscal year begins"),
    salesThreshold: z.number().finite().min(0).max(1_000_000_000).describe("Minimum sales amount for company alerts, in the selected currency"),
  }).strict(),
  update_company_playbook: companyPlaybookSchema,
  invite_member: z.object({ email: z.email().max(320) }).strict(),
  remove_member: z.object({ email: z.email().max(320), confirmationToken: z.string().min(1).max(4096).optional().describe("Sealed confirmation token returned by a previous call. Required only for the two-call confirmation fallback when elicitation is not available.") }).strict(),
  search_sales_policy: z.object({
    query: z.string().trim().min(3).max(500).refine(hasNoControlChars, CONTROL_CHARS_MESSAGE)
      .describe("The user's question in their own words, for example \"Can a new customer get 20 percent off?\""),
  }).strict(),
  find_products: z.object({
    query: z.string().trim().min(2).max(500).refine(hasNoControlChars, CONTROL_CHARS_MESSAGE)
      .describe("What the user wants, in their own words, for example \"something to keep drinks cold\""),
    limit: z.number().int().min(1).max(10).default(5)
      .describe("How many products to return; defaults to 5"),
  }).strict(),
  add_policy_document: z.object({
    documentId: z.string().trim().regex(/^[a-z0-9][a-z0-9-]{0,63}$/, "Use a lowercase document ID such as \"discounts\" (letters, numbers, hyphens)."),
    title: z.string().trim().min(1).max(200).refine(hasNoControlChars, CONTROL_CHARS_MESSAGE).describe("The document title shown in search results."),
    content: z.string().min(1).max(20_000, "Keep the policy document to 20,000 characters or fewer; split a longer policy into separate documents.").refine(hasNoControlChars, CONTROL_CHARS_MESSAGE)
      .describe("The full policy document in Markdown: a '# Title' line followed by numbered rules like '1. ...'."),
    confirmationToken: z.string().min(1).max(4096).optional().describe("Sealed confirmation token returned by a previous call. Required only for the two-call confirmation fallback when elicitation is not available."),
  }).strict(),
  bulk_import_orders: bulkImportOrdersInputSchema.extend({ confirmationToken: z.string().min(1).max(4096).optional().describe("Sealed confirmation token returned by a previous call. Required only for the two-call confirmation fallback when elicitation is not available.") }).strict(),
  get_import_status: getImportStatusInputSchema,
  start_sales_report: startSalesReportInputSchema,
  generate_sales_report: generateSalesReportInputSchema,
  get_report_status: getReportStatusInputSchema,
  approve_report: approveReportInputSchema,
  // Events: the fallback delivery surface for every client, plus explicit
  // subscription management for clients that keep their own subscription list.
  list_recent_events: listRecentEventsInputSchema,
  list_event_subscriptions: z.object({}).strict(),
  subscribe_to_events: subscribeToEventsInputSchema,
  unsubscribe_from_events: unsubscribeFromEventsInputSchema.extend({ confirmationToken: z.string().min(1).max(4096).optional().describe("Sealed confirmation token returned by a previous call. Required only for the two-call confirmation fallback when elicitation is not available.") }).strict(),
};
