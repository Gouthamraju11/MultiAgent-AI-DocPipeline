import { defineConfig } from 'playwright/test'

export default defineConfig({
  testDir: './e2e',
  workers: 1,
  use: { baseURL: 'http://127.0.0.1:4173', browserName: 'chromium' },
  webServer: [
    {
      command: 'cd .. && python -m uvicorn main:app --app-dir backend --host 127.0.0.1 --port 8173',
      env: { LLM_PROVIDER: 'mock', MAX_UPLOAD_MB: '1' },
      url: 'http://127.0.0.1:8173/health',
    },
    {
      command: 'npm run preview -- --host 127.0.0.1 --port 4173 --strictPort',
      env: { VITE_PROXY_TARGET: 'http://127.0.0.1:8173' },
      url: 'http://127.0.0.1:4173',
    },
  ],
})
