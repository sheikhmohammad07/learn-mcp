import { bindings, defineConfig, exports, triggers } from "cf/config";

/**
 * Secret-like files were detected but not read or migrated: .dev.vars, .dev.vars.example, .migration.vars, .migration.vars.example. Only `secrets.required` entries are migrated.
 * @see https://developers.cloudflare.com/workers/configuration/secrets/
 */

export default defineConfig({
	worker: {
		name: "learn-mcp-step-13",
		compatibilityDate: "2026-12-21",
		compatibilityFlags: [
			"fetch_redirect_error",
		],
		entrypoint: "src/index.ts",
		exports: {
			UserState: exports.durableObject({ storage: "sqlite" }),
			GenerateSalesReportWorkflow: exports.workflow({ name: "generate-sales-report" }),
		},
		env: {
			SSO_TRUSTED_IDP_ORIGINS: bindings.text(""),
			EMBEDDINGS: bindings.text("bge-m3"),
			BETTER_AUTH_SECRET: bindings.secret(),
			BETTER_AUTH_URL: bindings.secret(),
			AUTH_DB: bindings.d1({
				name: "learn-mcp-step-13-auth",
				id: "8b894c16-3aa4-4101-84bc-c08d8836092a",
			}),
			HYPERDRIVE: bindings.hyperdrive({
				id: "PASTE-STEP-13-SHARED-HYPERDRIVE-ID",
				dev: {
					connectionString: "postgresql://test:test@127.0.0.1:5432/learn_mcp_test",
				},
			}),
			HYPERDRIVE_ENTERPRISE_STOCKROOM: bindings.hyperdrive({
				id: "PASTE-STEP-13-ENTERPRISE-HYPERDRIVE-ID",
				dev: {
					connectionString: "postgresql://test:test@127.0.0.1:5432/learn_mcp_test",
				},
			}),
			SETTINGS_KV: bindings.kv({
				id: "0064b179158545f3b9a1fac1256f2367",
			}),
			ORDER_IMPORTS_QUEUE: bindings.queue({
				name: "learn-mcp-step-13-order-imports",
			}),
			SALES_REPORT_WORKFLOW: bindings.workflow({
				name: "generate-sales-report",
				worker: "learn-mcp-step-13",
				exportName: "GenerateSalesReportWorkflow",
			}),
			AI: bindings.ai({
				dev: {
					remote: true,
				},
			}),
			USER_STATE: bindings.durableObject({
				worker: "learn-mcp-step-13",
				exportName: "UserState",
			}),
		},
		triggers: [
			triggers.queue({
				name: "learn-mcp-step-13-order-imports",
				deadLetterQueue: "learn-mcp-step-13-order-imports-dlq",
				maxBatchSize: 10,
				maxBatchTimeout: 5,
				maxRetries: 5,
				retryDelay: 30,
			}),
			triggers.queue({
				name: "learn-mcp-step-13-order-imports-dlq",
				maxBatchSize: 10,
				maxBatchTimeout: 5,
				maxRetries: 3,
			}),
		],
	},
});
