// Entrada na Vercel: todo pedido chega aqui (vercel.json) e vai para o mesmo app do main.js.
import { waitUntil } from '@vercel/functions'
import { buildApp } from '../src/app.js'

const { handler } = buildApp({ serverless: true, waitUntil })
export default handler
