import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    fileParallelism: false,
    testTimeout: 20_000,
    env: {
      DATABASE_URL: process.env.TEST_DATABASE_URL ?? 'postgres://fintech:fintech@localhost:5440/fintech_test',
      WEBHOOK_SECRET: 'whsec_test_demo',
    },
  },
});
