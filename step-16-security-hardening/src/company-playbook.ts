import { z } from "zod";
import { CONTROL_CHARS_MESSAGE, hasNoControlChars } from "./input-primitives";

export const companyPlaybookSchema = z.object({
  monthlySalesTarget: z.number().finite().min(0).max(1_000_000_000)
    .describe("Monthly sales target amount in the company's configured currency; zero means no target is set."),
  productTerms: z.string().trim().max(4_000).refine(hasNoControlChars, CONTROL_CHARS_MESSAGE)
    .describe("Company product terms as plain reference data, up to 4,000 characters."),
  signOffSteps: z.array(z.string().trim().min(1).max(300).refine(hasNoControlChars, CONTROL_CHARS_MESSAGE)).max(10)
    .describe("Up to ten company sign-off steps, each 1 to 300 characters."),
}).strict();

export type CompanyPlaybook = z.infer<typeof companyPlaybookSchema>;

export const defaultCompanyPlaybook: CompanyPlaybook = {
  monthlySalesTarget: 0,
  productTerms: "",
  signOffSteps: [],
};

export type CompanyPlaybookContext = {
  playbook: CompanyPlaybook;
  currency: string;
};

export function renderCompanyPlaybookSkill(
  template: string,
  context: CompanyPlaybookContext,
): string {
  const currency = /^[A-Z]{3}$/.test(context.currency) ? context.currency : "USD";
  const values = {
    monthlySalesTarget: context.playbook.monthlySalesTarget,
    currency,
    productTerms: context.playbook.productTerms,
    signOffSteps: context.playbook.signOffSteps,
  };
  const json = JSON.stringify(values).replace(/[<>&`]/g, (character) =>
    `\\u${character.codePointAt(0)!.toString(16).padStart(4, "0")}`,
  );
  return template.replace("{{COMPANY_PLAYBOOK_JSON}}", json);
}
