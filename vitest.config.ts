import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'
import path from 'path'

export default defineConfig({
  plugins: [react()],
  test: {
    environment: 'jsdom',
    environmentOptions: { jsdom: { url: 'http://localhost' } },
    setupFiles: ['./vitest.setup.ts'],
    include: ['src/**/*.test.{ts,tsx}'],
    exclude: ['node_modules', '.next', 'archive/mobile-app', 'mini-services'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'lcov'],
      include: ['src/lib/**', 'src/components/**', 'src/app/api/**'],
      exclude: ['src/**/*.test.{ts,tsx}', 'src/**/__mocks__/**'],
    },
    globals: false,
    testTimeout: 15000,
    hookTimeout: 15000,
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
      // server-only бросает в client-окружении; в тестах гвард не нужен
      'server-only': path.resolve(__dirname, './vitest.server-only-stub.ts'),
    },
  },
})
