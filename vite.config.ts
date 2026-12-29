import { defineConfig } from 'vitest/config';

export default defineConfig(({ command }) => ({
  // GitHub Pages 项目站点位于 /xuansu-go/ 子路径
  base: command === 'build' ? '/xuansu-go/' : '/',
  server: {
    port: 5173,
    proxy: {
      // 本地开发：/api → wrangler dev (8787)
      '/api': {
        target: 'http://127.0.0.1:8787',
        changeOrigin: true,
        rewrite: (p) => p.replace(/^\/api/, ''),
      },
    },
  },
  build: {
    outDir: 'dist',
    target: 'es2022',
    sourcemap: false,
  },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
  },
}));
