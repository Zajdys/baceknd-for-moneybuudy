import { Hono } from 'hono'
import { serve } from '@hono/node-server'

const app = new Hono()

app.get('/', (c) => c.text('Backend funguje! 🚀 (Hono)'))

// Správné volání pro novější verze
serve({
  fetch: app.fetch,
  port: 3000,
})

console.log('✅ Hono server běží na http://localhost:3000')

