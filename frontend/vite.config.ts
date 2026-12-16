import { tanstackStart } from '@tanstack/react-start/plugin/vite'
import { defineConfig } from 'vite'
import type { Plugin } from 'vite'
import viteReact from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { nitro } from 'nitro/vite'

/**
 * Dev-only proxy for the platform invocation API.
 *
 * The API's browser-CORS allow-list omits custom headers like
 * X-Session-ID, so the dev server forwards /api/v1/* same-origin to the
 * local Magenta stack (registered ahead of the framework's middleware,
 * with streaming passthrough for SSE).
 */
function aeApiProxy(target: string): Plugin {
  return {
    name: 'ae-api-proxy',
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        if (!req.url?.startsWith('/api/v1/')) return next()
        const headers: Record<string, string> = {}
        for (const [key, value] of Object.entries(req.headers)) {
          if (typeof value === 'string' &&
              !['host', 'connection', 'content-length'].includes(key)) {
            headers[key] = value
          }
        }
        let body: string | undefined
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          body = await new Promise((resolve) => {
            let data = ''
            req.on('data', (chunk) => (data += chunk))
            req.on('end', () => resolve(data))
          })
        }
        const upstream = await fetch(target + req.url, {
          method: req.method,
          headers,
          body,
        })
        res.statusCode = upstream.status
        upstream.headers.forEach((value, key) => {
          if (!['transfer-encoding', 'connection'].includes(key)) {
            res.setHeader(key, value)
          }
        })
        if (upstream.body) {
          for await (const chunk of upstream.body) {
            res.write(Buffer.from(chunk))
          }
        }
        res.end()
      })
    },
  }
}

export default defineConfig({
  server: {
    port: 3000,
  },
  resolve: {
    tsconfigPaths: true,
  },
  plugins: [
    aeApiProxy(process.env.AE_PROXY_TARGET ?? 'http://localhost:58040'),
    tailwindcss(),
    tanstackStart({
      srcDirectory: 'src',
    }),
    viteReact(),
    nitro(),
  ],
})
