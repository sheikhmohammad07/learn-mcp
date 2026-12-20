import { bindings, defineConfig, exports } from "cf/config";

/**
 * Secret-like files were detected but not read or migrated: .dev.vars, .dev.vars.example, .migration.vars, .migration.vars.example. Only `secrets.required` entries are migrated.
 * @see https://developers.cloudflare.com/workers/configuration/secrets/
 */

export default defineConfig({
	worker: {
		name: "learn-mcp-step-11",
		compatibilityDate: "2026-12-20",
		compatibilityFlags: [
			"fetch_redirect_error",
		],
		entrypoint: "src/index.ts",
		exports: {
			UserState: exports.durableObject({ storage: "sqlite" }),
		},
		env: {
			SSO_TRUSTED_IDP_ORIGINS: bindings.text(""),
			EMBEDDINGS: bindings.text("bge-m3"),
			BETTER_AUTH_SECRET: bindings.secret(),
			BETTER_AUTH_URL: bindings.secret(),
			AUTH_DB: bindings.d1({
				name: "learn-mcp-step-11-auth",
				id: "19ccdfc2-ed2f-4413-8593-e67077cbca32",
			}),
			HYPERDRIVE: bindings.hyperdrive({
				id: "PLACEHOLDER-STEP-11-HYPERDRIVE-ID",
				dev: {
					connectionString: "postgresql://test:test@127.0.0.1:5432/learn_mcp_test",
				},
			}),
			HYPERDRIVE_ENTERPRISE_STOCKROOM: bindings.hyperdrive({
				id: "PLACEHOLDER-STEP-11-HYPERDRIVE-ENTERPRISE-ID",
				dev: {
					connectionString: "postgresql://test:test@127.0.0.1:5432/learn_mcp_test",
				},
			}),
			SETTINGS_KV: bindings.kv({
				id: "199eda7dc9394edaab397556c551bb4d",
			}),
			AI: bindings.ai({
				dev: {
					remote: true,
				},
			}),
			USER_STATE: bindings.durableObject({
				worker: "learn-mcp-step-11",
				exportName: "UserState",
			}),
		},
	},
});
