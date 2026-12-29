import { bindings, defineConfig, exports, triggers } from "cf/config";

/**
 * Secret-like files were detected but not read or migrated: .dev.vars, .dev.vars.example, .migration.vars, .migration.vars.example. Only `secrets.required` entries are migrated.
 * @see https://developers.cloudflare.com/workers/configuration/secrets/
 */

export default defineConfig({
	worker: {
		name: "learn-mcp-step-16",
		compatibilityDate: "2026-12-27",
		compatibilityFlags: [
			"fetch_redirect_error",
		],
		entrypoint: "src/index.ts",
		exports: {
			UserState: exports.durableObject({ storage: "sqlite" }),
			GenerateSalesReportWorkflow: exports.workflow({ name: "generate-sales-report-step-16" }),
		},
		env: {
			SSO_TRUSTED_IDP_ORIGINS: bindings.text(""),
			EMBEDDINGS: bindings.text("bge-m3"),
			BETTER_AUTH_SECRET: bindings.secret(),
			BETTER_AUTH_URL: bindings.secret(),
			CONFIRMATION_SECRET: bindings.secret(),
			AUTH_DB: bindings.d1({
				name: "learn-mcp-step-16-auth",
				id: "PASTE-step-16-AUTH-D1-ID",
			}),
			HYPERDRIVE: bindings.hyperdrive({
				id: "PASTE-step-16-SHARED-HYPERDRIVE-ID",
				dev: {
					connectionString: "postgresql://test:test@127.0.0.1:5432/learn_mcp_test",
				},
			}),
			HYPERDRIVE_ENTERPRISE_STOCKROOM: bindings.hyperdrive({
				id: "PASTE-step-16-ENTERPRISE-HYPERDRIVE-ID",
				dev: {
					connectionString: "postgresql://test:test@127.0.0.1:5432/learn_mcp_test",
				},
			}),
			SETTINGS_KV: bindings.kv({
				id: "PASTE-step-16-SETTINGS-KV-ID",
			}),
			ORDER_IMPORTS_QUEUE: bindings.queue({
				name: "learn-mcp-step-16-order-imports",
			}),
			// Publishing events is its own queue: a slow webhook must never hold
			// up an order import, and a failing consumer has its own DLQ.
			EVENTS_QUEUE: bindings.queue({
				name: "learn-mcp-step-16-events",
			}),
			SALES_REPORT_WORKFLOW: bindings.workflow({
				name: "generate-sales-report-step-16",
				worker: "learn-mcp-step-16",
				exportName: "GenerateSalesReportWorkflow",
			}),
			AI: bindings.ai({
				dev: {
					remote: true,
				},
			}),
			USER_STATE: bindings.durableObject({
				worker: "learn-mcp-step-16",
				exportName: "UserState",
			}),
		},
		triggers: [
			triggers.queue({
				name: "learn-mcp-step-16-order-imports",
				deadLetterQueue: "learn-mcp-step-16-order-imports-dlq",
				maxBatchSize: 10,
				maxBatchTimeout: 5,
				maxRetries: 5,
				retryDelay: 30,
			}),
			triggers.queue({
				name: "learn-mcp-step-16-order-imports-dlq",
				maxBatchSize: 10,
				maxBatchTimeout: 5,
				maxRetries: 3,
			}),
			triggers.queue({
				name: "learn-mcp-step-16-events",
				deadLetterQueue: "learn-mcp-step-16-events-dlq",
				maxBatchSize: 10,
				maxBatchTimeout: 5,
				maxRetries: 5,
				retryDelay: 30,
			}),
			triggers.queue({
				name: "learn-mcp-step-16-events-dlq",
				maxBatchSize: 10,
				maxBatchTimeout: 5,
				maxRetries: 3,
			}),
		],
	},
});
