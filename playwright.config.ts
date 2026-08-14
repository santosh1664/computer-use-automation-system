import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "tests",
  testMatch: "**/*.pw.test.ts",
  timeout: 30000,
  use: {
    headless: true,
    trace: "retain-on-failure",
    screenshot: "only-on-failure"
  }
});
