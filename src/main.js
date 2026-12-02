// Processo principal (servidor próprio): tela de configuração + recepção dos avisos do Bitrix24.
// Na Vercel quem sobe o app é o api/index.js.

import http from 'node:http'
import { env } from './config.js'
import { buildApp } from './app.js'

const { handler, mode } = buildApp()
http.createServer(handler).listen(env.port, () => {
  console.log(mode === 'bot'
    ? `Bot no ar na porta ${env.port}. Avisos do Bitrix em /bitrix/eventos`
    : `Visualização local da tela de configuração: http://localhost:${env.port}`)
})
