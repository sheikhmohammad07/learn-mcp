import { SkillsExtension, skillEntry, type Skill, type SkillReadResult } from "@modelcontextprotocol/server/ext/skills";
import { companyPlaybookSkillTemplate, monthlySalesReviewSkill } from "./skill-templates";
import { renderCompanyPlaybookSkill, type CompanyPlaybookContext } from "./company-playbook";
import type { TenantContext } from "./tenant";

export type CompanyPlaybookLoader = (tenant: TenantContext) => Promise<CompanyPlaybookContext>;

const monthlySalesReviewEntry = skillEntry("monthly-sales-review", {
  "SKILL.md": monthlySalesReviewSkill,
});
const monthlySalesReviewUri = "skill://monthly-sales-review/SKILL.md";

function companyPlaybookPath(tenant: TenantContext): string {
  return `org/${tenant.orgId}/company-playbook`;
}

function createCompanyPlaybookSkill(
  tenant: TenantContext,
  loadPlaybook: CompanyPlaybookLoader,
): Promise<{ entry: Skill; content: string }> {
  return loadPlaybook(tenant).then((context) => {
    const content = renderCompanyPlaybookSkill(companyPlaybookSkillTemplate, context);
    return skillEntry(companyPlaybookPath(tenant), { "SKILL.md": content })
      .then((entry) => ({ entry, content }));
  });
}

export function createSkillsExtension(
  tenant: TenantContext,
  loadPlaybook: CompanyPlaybookLoader,
): SkillsExtension {
  const source = {
    async list() {
      const companyPlaybook = await createCompanyPlaybookSkill(tenant, loadPlaybook);
      return { skills: [await monthlySalesReviewEntry, companyPlaybook.entry] };
    },
    async get(uri: string) {
      if (uri === monthlySalesReviewUri) return monthlySalesReviewEntry;
      const companyPlaybook = await createCompanyPlaybookSkill(tenant, loadPlaybook);
      return uri === companyPlaybook.entry.uri ? companyPlaybook.entry : undefined;
    },
    async read(uri: string): Promise<SkillReadResult | undefined> {
      if (uri === monthlySalesReviewUri) {
        return { text: monthlySalesReviewSkill, mimeType: "text/markdown" };
      }
      const companyPlaybook = await createCompanyPlaybookSkill(tenant, loadPlaybook);
      return uri === companyPlaybook.entry.uri
        ? { text: companyPlaybook.content, mimeType: "text/markdown" }
        : undefined;
    },
  };

  return new SkillsExtension({
    source,
    cacheHint: { ttlMs: 0, cacheScope: "private" },
  });
}
