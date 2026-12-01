import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { cpSync, existsSync } from 'node:fs'

/** Excalidraw's fonts, served by the app itself rather than fetched from a CDN:
 *  copied out of node_modules into public/ (git-ignored) before every build and
 *  dev start, so the drawing tool works offline and asks no third party. */
function excalidrawFonts() {
  const from = 'node_modules/@excalidraw/excalidraw/dist/prod/fonts'
  const to = 'public/excalidraw/fonts'
  return {
    name: 'excalidraw-fonts',
    buildStart() {
      if (existsSync(from) && !existsSync(to)) cpSync(from, to, { recursive: true })
    },
  }
}

const API = process.env.WORKBENCH_API ?? 'http://127.0.0.1:8420'

/** `make dev` binds loopback. `HOST=0.0.0.0 make dev` opens the dev server to
 *  the network as well, which is how you iterate on the iPad layout against a
 *  real iPad instead of against a narrow browser window — the two disagree
 *  about text selection, momentum scrolling and the on-screen keyboard, and
 *  only one of them is the one you will be reading on. */
const HOST = process.env.HOST
const remote = Boolean(HOST) && HOST !== '127.0.0.1' && HOST !== 'localhost'

export default defineConfig({
  plugins: [react(), excalidrawFonts()],
  server: {
    port: 5173,
    host: remote ? true : undefined,
    // Reached at a tailnet name or a LAN address, neither of which is known
    // here. The dev server holds nothing that the built bundle does not.
    allowedHosts: remote ? true : undefined,
    // Streaming endpoints must not be buffered by the dev proxy.
    proxy: { '/api': { target: API, changeOrigin: true, ws: false } },
  },
  build: { outDir: 'dist', sourcemap: true, chunkSizeWarningLimit: 900 },
})
