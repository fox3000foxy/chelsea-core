/**
 * ESLint flat config for chelsea-core, adapted from
 * itsrealfortune/module-template (MIT, see THIRD_PARTY_NOTICES.md).
 *
 * Chelsea is a CommonJS package (`lib/*.cjs`), so the language options
 * use Node globals instead of the template's browser globals, the
 * ESM-only `no-require-imports` rule is disabled for `.cjs` files while
 * staying enabled for TypeScript (the override must come AFTER the
 * `typescript-eslint` recommended config, which would otherwise win),
 * and the checked surface is the JS/TS binding layer only (the native
 * engine under `engine/` is out of scope for this lint).
 */
import js from "@eslint/js";
import { defineConfig } from "eslint/config";
import globals from "globals";
import tseslint from "typescript-eslint";

export default defineConfig([
	{
		ignores: ["node_modules/**", "prebuilds/**", "engine/**"],
	},
	{
		files: ["**/*.{js,mjs,cjs,ts,mts,cts}"],
		plugins: { js },
		extends: ["js/recommended"],
		languageOptions: { globals: { ...globals.node, ...globals.es2024 } },
	},
	tseslint.configs.recommended,
	{
		// CommonJS binding layer: `require()` is the module system here.
		files: ["**/*.cjs"],
		rules: {
			"@typescript-eslint/no-require-imports": "off",
		},
	},
]);
