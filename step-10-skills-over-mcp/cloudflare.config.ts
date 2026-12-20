import { bindings, defineConfig } from "cf/config";

/**
 * Secret-like files were detected but not read or migrated: .dev.vars, .dev.vars.example, .migration.vars, .migration.vars.example. Only `secrets.required` entries are migrated.
 * @see https://developers.cloudflare.com/workers/configuration/secrets/
 */

export default defineConfig({
	worker: {
		name: "learn-mcp-step-10",
		compatibilityDate: "2026-12-15",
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
				name: "learn-mcp-step-10-auth",
				id: "d538bd74-7f08-46d9-a7de-8163be6ed86b",
			}),
			HYPERDRIVE: bindings.hyperdrive({
				id: "ec11916a0cd84ebaab8d05d216980aec",
				dev: {
					connectionString: "postgresql://test:test@127.0.0.1:5432/learn_mcp_test",
				},
			}),
			HYPERDRIVE_ENTERPRISE_STOCKROOM: bindings.hyperdrive({
				id: "2785d8ebc7194382815131b1c3e7bddc",
				dev: {
					connectionString: "postgresql://test:test@127.0.0.1:5432/learn_mcp_test",
				},
			}),
			SETTINGS_KV: bindings.kv({
				id: "7cf53a1bc96245eca76b40e629bd4663",
			}),
			AI: bindings.ai({
				dev: {
					remote: true,
				},
			}),
		},
	},
});
