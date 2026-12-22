import { bindings, defineConfig, exports, triggers } from "cf/config";

/**
 * Secret-like files were detected but not read or migrated: .dev.vars, .dev.vars.example, .migration.vars, .migration.vars.example. Only `secrets.required` entries are migrated.
 * @see https://developers.cloudflare.com/workers/configuration/secrets/
 */

export default defineConfig({
	worker: {
		name: "learn-mcp-step-14",
		compatibilityDate: "2026-12-22",
		compatibilityFlags: [
			"fetch_redirect_error",
		],
		entrypoint: "src/index.ts",
		exports: {
			UserState: exports.durableObject({ storage: "sqlite" }),
			GenerateSalesReportWorkflow: exports.workflow({ name: "generate-sales-report-step-14" }),
		},
		env: {
			SSO_TRUSTED_IDP_ORIGINS: bindings.text(""),
			EMBEDDINGS: bindings.text("bge-m3"),
			BETTER_AUTH_SECRET: bindings.secret(),
			BETTER_AUTH_URL: bindings.secret(),
			AUTH_DB: bindings.d1({
				name: "learn-mcp-step-14-auth",
				id: "37ae2173-494c-44cd-b46d-9f398fad93d6",
			}),
			HYPERDRIVE: bindings.hyperdrive({
				id: "PASTE-STEP-14-SHARED-HYPERDRIVE-ID",
				dev: {
					connectionString: "postgresql://test:test@127.0.0.1:5432/learn_mcp_test",
				},
			}),
			HYPERDRIVE_ENTERPRISE_STOCKROOM: bindings.hyperdrive({
				id: "PASTE-STEP-14-ENTERPRISE-HYPERDRIVE-ID",
				dev: {
					connectionString: "postgresql://test:test@127.0.0.1:5432/learn_mcp_test",
				},
			}),
			SETTINGS_KV: bindings.kv({
				id: "40c935c266cc4779bc899010b4b3b665",
			}),
			ORDER_IMPORTS_QUEUE: bindings.queue({
				name: "learn-mcp-step-14-order-imports",
			}),
			SALES_REPORT_WORKFLOW: bindings.workflow({
				name: "generate-sales-report-step-14",
				worker: "learn-mcp-step-14",
				exportName: "GenerateSalesReportWorkflow",
			}),
			AI: bindings.ai({
				dev: {
					remote: true,
				},
			}),
			USER_STATE: bindings.durableObject({
				worker: "learn-mcp-step-14",
				exportName: "UserState",
			}),
		},
		triggers: [
			triggers.queue({
				name: "learn-mcp-step-14-order-imports",
				deadLetterQueue: "learn-mcp-step-14-order-imports-dlq",
				maxBatchSize: 10,
				maxBatchTimeout: 5,
				maxRetries: 5,
				retryDelay: 30,
			}),
			triggers.queue({
				name: "learn-mcp-step-14-order-imports-dlq",
				maxBatchSize: 10,
				maxBatchTimeout: 5,
				maxRetries: 3,
			}),
		],
	},
});
