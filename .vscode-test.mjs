import process from 'node:process';
import { defineConfig } from '@vscode/test-cli';

// Keeps the test windows off the desktop. TABLAS_SHOW_TESTS=1 shows them, to watch a test run.
const launchArgs = process.env.TABLAS_SHOW_TESTS === '1' ? [] : ['--hidden-window'];

export default defineConfig([
  {
    label: 'unit',
    launchArgs,
    files: 'out/test/unit/**/*.test.js',
    mocha: {
      ui: 'bdd',
      timeout: 10000,
    },
  },
  {
    label: 'integration',
    launchArgs,
    files: 'out/test/integration/**/*.test.js',
    workspaceFolder: './test/fixtures',
    extensionDevelopmentPath: '.',
    mocha: {
      ui: 'bdd',
      timeout: 30000,
    },
  },
]);
