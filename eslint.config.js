import js from '@eslint/js';
import reactHooks from 'eslint-plugin-react-hooks';
import tseslint from 'typescript-eslint';

// Module boundaries (docs/adr/0001). Later configs replace earlier ones for the same
// rule, so each block below lists everything its files may not import.
const restrict = (...patterns) => ({
  'no-restricted-imports': ['error', { patterns }],
});
const pixi = {
  group: ['pixi.js', 'pixi.js/*'],
  message: 'Only the map renderer may import PixiJS.',
};
const tauri = {
  group: ['@tauri-apps/*'],
  message: 'Only apps/client/src/platform may talk to Tauri.',
};
const deep = {
  group: ['@sable/*/src/*'],
  message: 'Import packages through their public entry point.',
};

export default tseslint.config(
  {
    ignores: [
      '**/dist/**',
      '**/target/**',
      '**/gen/**',
      'playwright-report/**',
      'test-results/**',
    ],
  },
  js.configs.recommended,
  {
    files: ['**/*.{ts,tsx}'],
    extends: [tseslint.configs.strictTypeChecked, reactHooks.configs.flat.recommended],
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
  },
  {
    files: ['scripts/**/*.mjs'],
    languageOptions: { globals: { console: 'readonly', process: 'readonly' } },
  },
  { files: ['apps/client/src/**'], rules: restrict(pixi, tauri, deep) },
  { files: ['apps/client/src/platform/**'], rules: restrict(pixi, deep) },
  { files: ['apps/client/src/spikes/**'], rules: restrict(tauri, deep) },
  {
    files: ['packages/core/src/**'],
    ignores: ['**/*.test.ts'],
    rules: restrict({
      regex: '^[^.]',
      message: 'The domain core has no dependencies.',
    }),
  },
  {
    files: ['packages/ui/src/**'],
    rules: restrict(pixi, tauri, {
      group: ['@sable/*'],
      message: 'UI primitives do not know about the domain.',
    }),
  },
);
