import { bindings, defineConfig } from "cf/config";

/**
 * Secret-like files were detected but not read or migrated: .dev.vars, .dev.vars.example, .migration.vars, .migration.vars.example. Only `secrets.required` entries are migrated.
 * @see https://developers.cloudflare.com/workers/configuration/secrets/
 */

export default defineConfig({
	worker: {
		name: "learn-mcp-step-09",
		compatibilityDate: "2026-12-13",
		compatibilityFlags: [
			"fetch_redirect_error",
		],
		entrypoint: "src/index.ts",
		env: {
			SSO_TRUSTED_IDP_ORIGINS: bindings.text(""),
			EMBEDDINGS: bindings.text("bge-m3"),
			BETTER_AUTH_SECRET: bindings.secret(),
			BETTER_AUTH_URL: bindings.secret(),
			AUTH_DB: bindings.d1({
				name: "learn-mcp-step-09-auth",
				id: "3440ae8b-5eda-4c23-9b83-c7e2b3e995ec",
			}),
			// TODO(step-09): these two still point at step-08's Hyperdrive configs.
			// Create step-09's own configs in your terminal (the request holds the
			// database password) and replace both ids before the first deploy.
			// See docs/cloudflare-cli-with-your-agent.md, Hyperdrive.
			HYPERDRIVE: bindings.hyperdrive({
				id: "4c00b3ddaaf0433db9f76b98b97f0171",
				dev: {
					connectionString: "postgresql://test:test@127.0.0.1:5432/learn_mcp_test",
				},
			}),
			HYPERDRIVE_ENTERPRISE_STOCKROOM: bindings.hyperdrive({
				id: "76f767d37c6d44e890d21951de307a36",
				dev: {
					connectionString: "postgresql://test:test@127.0.0.1:5432/learn_mcp_test",
				},
			}),
			SETTINGS_KV: bindings.kv({
				id: "42034171af584903a250278c6e6a2906",
			}),
			AI: bindings.ai({
				dev: {
					remote: true,
				},
			}),
		},
	},
});
