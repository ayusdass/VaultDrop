import {defineConfig, devices} from "@playwright/test";

// The browser test runs against a local app on loopback, where Web Crypto works without HTTPS.
export default defineConfig({
  testDir: "tests/e2e",
  forbidOnly: Boolean(process.env.CI),
  reporter: process.env.CI ? "github" : "list",
  use: {...devices["Desktop Chrome"], baseURL: "http://127.0.0.1:8000"},
  webServer: {
    command: "python -m uvicorn backend.main:app --host 127.0.0.1 --port 8000 --no-access-log --no-proxy-headers",
    url: "http://127.0.0.1:8000/health",
    reuseExistingServer: !process.env.CI,
  },
});
