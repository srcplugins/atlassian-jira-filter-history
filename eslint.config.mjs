// Shared srcplugins file, synchronized across repositories.
import js from '@eslint/js';
import { defineConfig, globalIgnores } from 'eslint/config';
import globals from 'globals';
import prettier from 'eslint-config-prettier/flat';
import comments from '@eslint-community/eslint-plugin-eslint-comments/configs';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { forgeConfig } from './config/forge-eslint.mjs';

// A plugin's own temporary exclusions from a new shared rule, while the issue that fixes the
// violations is open: eslint.exclusions.mjs default-exports config objects, each naming its issue.
const exclusionsFile = new URL('./eslint.exclusions.mjs', import.meta.url);
const exclusions = existsSync(fileURLToPath(exclusionsFile))
  ? (await import(exclusionsFile.href)).default
  : [];

export default defineConfig([
  globalIgnores(['node_modules/**', 'static/**', '.forge/**', '.local/**', 'coverage/**']),
  {
    files: ['**/*.{js,mjs,cjs,ts,tsx}'],
    extends: [js.configs.recommended, comments.recommended],
    linterOptions: { reportUnusedDisableDirectives: 'error', reportUnusedInlineConfigs: 'error' },
    rules: {
      // Every lint exception must state its reason next to the code it exempts.
      '@eslint-community/eslint-comments/require-description': 'error',
      // A local name that hides an outer one sent a hosted journey's helper call to itself.
      'no-shadow': 'error',
    },
  },
  {
    files: ['**/*.{mjs,cjs}', 'src/index.ts'],
    languageOptions: { globals: globals.node },
  },
  {
    // Hosted journeys run in Node and pass callbacks into the browser page.
    files: ['tests/hosted/**/*.mjs'],
    languageOptions: { globals: { ...globals.node, ...globals.browser } },
    // Playwright fixture dependency injection requires an object parameter, even when empty.
    rules: { 'no-empty-pattern': ['error', { allowObjectPatternsAsParameters: true }] },
  },
  ...forgeConfig({
    base: '',
    apps: '',
    tsconfigRootDir: fileURLToPath(new URL('./', import.meta.url)),
    logger: 'src/shared/logging.mjs',
  }),
  ...exclusions,
  prettier,
]);
