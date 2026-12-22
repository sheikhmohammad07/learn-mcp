import { z } from "zod";
import { tenantKey, type TenantContext } from "./tenant";

export const companySettingsSchema = z.object({
  currency: z.string().regex(/^[A-Z]{3}$/),
  fiscalYearStartMonth: z.number().int().min(1).max(12),
  salesThreshold: z.number().finite().min(0).max(1_000_000_000),
}).strict();

export type CompanySettings = z.infer<typeof companySettingsSchema>;

export const defaultCompanySettings: CompanySettings = {
  currency: "USD",
  fiscalYearStartMonth: 1,
  salesThreshold: 0,
};

const cacheTtlSeconds = 300;

export async function getCompanySettings(
  tenant: TenantContext,
  cache: KVNamespace,
  load: () => Promise<CompanySettings>,
): Promise<CompanySettings> {
  const key = tenantKey(tenant, "settings");
  try {
    const cached = await cache.get(key);
    if (cached !== null) {
      try {
        const parsed: unknown = JSON.parse(cached);
        const validated = companySettingsSchema.safeParse(parsed);
        if (validated.success) return validated.data;
      } catch {
        // Ignore corrupt cache data and replace it from the Neon source of truth.
      }
      await cache.delete(key);
    }
  } catch {
    // A cache outage must not make the Neon settings unavailable.
  }

  const settings = companySettingsSchema.parse(await load());
  await cache.put(key, JSON.stringify(settings), { expirationTtl: cacheTtlSeconds }).catch(() => undefined);
  return settings;
}

export async function saveCompanySettings(
  tenant: TenantContext,
  cache: KVNamespace,
  settingsInput: CompanySettings,
  save: (settings: CompanySettings) => Promise<CompanySettings>,
): Promise<CompanySettings> {
  const settings = companySettingsSchema.parse(settingsInput);
  const saved = companySettingsSchema.parse(await save(settings));
  // Clear only after the Neon transaction commits so failures cannot leave a cache
  // entry that falsely appears to reflect an unsuccessful write.
  await cache.delete(tenantKey(tenant, "settings"));
  return saved;
}
