import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { fileURLToPath } from 'node:url'

export default defineConfig({
  base: './',
  plugins: [react(), tailwindcss()],
  publicDir: fileURLToPath(new URL('../site', import.meta.url)),
  build: { outDir: 'dist', emptyOutDir: true },
})
