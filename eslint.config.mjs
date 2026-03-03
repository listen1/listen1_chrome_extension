import js from '@eslint/js';
import globals from 'globals';
import pluginImport from 'eslint-plugin-import';
import pluginPrettier from 'eslint-plugin-prettier';
import configPrettier from 'eslint-config-prettier';

export default [
  js.configs.recommended,
  configPrettier,
  {
    files: ['js/**/*.js'],
    ignores: ['**/vendor/**', '**/vendor/*.js'],
    languageOptions: {
      globals: {
        ...globals.browser,
        axios: 'readonly',
        window: 'readonly',
        browser: 'readonly',
        chrome: 'readonly',
      },
      ecmaVersion: 2022,
      sourceType: 'module',
    },
    plugins: {
      import: pluginImport,
      prettier: pluginPrettier,
    },
    rules: {
      'camelcase': 'off',
      'linebreak-style': 'off',
      'import/no-unresolved': 'off',
      'no-constant-binary-expression': 'off',
    },
  },
];
