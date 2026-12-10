import { z } from "zod";
import {
  businessQuestions,
  createOrderInputSchema,
} from "./sales";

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
    fromDate: z.iso.date().optional().describe("Include orders on or after this date"),
    toDate: z.iso.date().optional().describe("Exclude orders on or after this date"),
    customerId: z.string().regex(/^\d+$/).max(20).optional(),
    productId: z.string().regex(/^\d+$/).max(20).optional(),
    pageSize: z.number().int().min(1).max(100).default(25),
    cursor: z.string().min(1).max(512).optional(),
  }).strict().refine((value) => !value.fromDate || !value.toDate || value.fromDate < value.toDate, {
    message: "toDate must be later than fromDate.", path: ["toDate"],
  }),
  get_sales_summary: z.object({
    fromDate: z.iso.date(),
    toDate: z.iso.date(),
    groupBy: z.enum(["month", "product", "customer"]),
  }).strict().refine((value) => value.fromDate < value.toDate, {
    message: "toDate must be later than fromDate.", path: ["toDate"],
  }),
  create_order: createOrderInputSchema,
  list_company_members: z.object({ limit: z.number().int().min(1).max(100).default(50) }).strict(),
};
