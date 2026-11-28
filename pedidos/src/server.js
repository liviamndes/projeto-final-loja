const express = require('express');
const path = require('path');
const mqtt = require('mqtt');
const { criarDb } = require('./lib/db');
const { ApiError, errorHandler } = require('./lib/erro');
const { criarLogger } = require('./lib/logger');
const { chamar } = require('./lib/http');

const PORT = process.env.PORT || 3003;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const CLIENTES_URL = process.env.CLIENTES_URL || 'http://localhost:3001';
const ESTOQUE_URL = process.env.ESTOQUE_URL || 'http://localhost:3002';
const MQTT_URL = process.env.MQTT_URL || 'mqtt://localhost:1883';
const TIMEOUT_MS = Number(process.env.TIMEOUT_MS || 2000);
const TOPICO_PEDIDO_CRIADO = 'loja/pedidos/criado';

const { log, middleware } = criarLogger('pedidos');
const db = criarDb(path.join(DATA_DIR, 'pedidos.json'), require('../seed.json'));

// --- MQTT (publicador). Se o broker cair, o pedido continua válido: só logamos. ---
const mqttClient = mqtt.connect(MQTT_URL);
mqttClient.on('connect', () => log('info', 'MQTT conectado', { MQTT_URL }));
mqttClient.on('error', (e) => log('erro', 'MQTT: ' + e.message));

const app = express();
app.use(express.json());
app.use(middleware);

// Express 4 não captura erro de handler async sozinho: este wrapper manda para o errorHandler.
const assincrono = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

app.get('/health', (req, res) => res.json({ servico: 'pedidos', status: 'ok' }));

// ---------- validação ----------
function dadosInvalidos(msg) {
  return new ApiError(400, 'DADOS_INVALIDOS', msg);
}

const inteiroPositivo = (n) => Number.isInteger(n) && n > 0;

// Valida o corpo e junta itens repetidos do mesmo produto (soma as quantidades),
// assim cada produto sofre uma única baixa e o desfazer fica simples.
function validarPedido(body) {
  const { clienteId, itens } = body || {};
  if (!inteiroPositivo(clienteId)) throw dadosInvalidos('clienteId deve ser um inteiro positivo');
  if (!Array.isArray(itens) || itens.length === 0) throw dadosInvalidos('itens deve ser uma lista com pelo menos um item');

  const porProduto = new Map();
  for (const item of itens) {
    if (!item || !inteiroPositivo(item.produtoId) || !inteiroPositivo(item.quantidade)) {
      throw dadosInvalidos('cada item precisa de produtoId e quantidade inteiros positivos');
    }
    porProduto.set(item.produtoId, (porProduto.get(item.produtoId) || 0) + item.quantidade);
  }
  return {
    clienteId,
    itens: [...porProduto].map(([produtoId, quantidade]) => ({ produtoId, quantidade })),
  };
}

// ---------- compensação ----------
// Repõe no Estoque tudo o que já tinha sido baixado. Faz o possível: se uma reposição falhar
// (ex.: Estoque caiu no meio), loga com detalhes para correção manual e segue com as demais.
async function desfazerBaixas(baixados, correlationId) {
  for (const b of [...baixados].reverse()) {
    try {
      await chamar(`${ESTOQUE_URL}/produtos/${b.produtoId}/reposicao`, {
        method: 'POST',
        body: { quantidade: b.quantidade },
        correlationId,
        timeoutMs: TIMEOUT_MS,
        servico: 'Estoque',
      });
      log('info', 'Baixa desfeita', { cid: correlationId, produtoId: b.produtoId, quantidade: b.quantidade });
    } catch (e) {
      log('erro', 'FALHA AO DESFAZER BAIXA (corrigir estoque manualmente)', {
        cid: correlationId,
        produtoId: b.produtoId,
        quantidade: b.quantidade,
        motivo: e.message,
      });
    }
  }
}

// ---------- rotas ----------
app.post('/pedidos', assincrono(async (req, res) => {
  const { clienteId, itens } = validarPedido(req.body);
  const cid = req.correlationId;
  const opcoes = { correlationId: cid, timeoutMs: TIMEOUT_MS };

  // 1) confere o cliente (404 CLIENTE_NAO_ENCONTRADO ou 503 passam direto)
  const cliente = await chamar(`${CLIENTES_URL}/clientes/${clienteId}`, { ...opcoes, servico: 'Clientes' });

  // 2) baixa o estoque item a item; se qualquer passo falhar, repõe o que já foi baixado
  const baixados = [];
  let pedido;
  try {
    for (const item of itens) {
      const produto = await chamar(`${ESTOQUE_URL}/produtos/${item.produtoId}/baixa`, {
        ...opcoes,
        servico: 'Estoque',
        method: 'POST',
        body: { quantidade: item.quantidade },
      });
      baixados.push({
        produtoId: item.produtoId,
        quantidade: item.quantidade,
        nome: produto.nome,
        precoUnitario: produto.preco,
      });
    }

    // 3) grava. Sem await entre ler e salvar: dois pedidos simultâneos não pegam o mesmo id.
    const pedidos = db.ler();
    const total = baixados.reduce((soma, b) => soma + b.precoUnitario * b.quantidade, 0);
    pedido = {
      id: pedidos.length > 0 ? Math.max(...pedidos.map((p) => p.id)) + 1 : 1,
      clienteId,
      itens: baixados.map((b) => ({
        produtoId: b.produtoId,
        quantidade: b.quantidade,
        precoUnitario: b.precoUnitario,
      })),
      total: Math.round(total * 100) / 100,
      status: 'CONFIRMADO',
      criadoEm: new Date().toISOString(),
    };
    pedidos.push(pedido);
    db.salvar(pedidos);
  } catch (e) {
    await desfazerBaixas(baixados, cid);
    throw e;
  }

  // 4) avisa no MQTT (qos 1). Falha aqui NÃO invalida o pedido já gravado.
  const evento = {
    pedidoId: pedido.id,
    cliente: { id: cliente.id, nome: cliente.nome, email: cliente.email },
    itens: baixados.map((b) => ({
      produtoId: b.produtoId,
      nome: b.nome,
      quantidade: b.quantidade,
      precoUnitario: b.precoUnitario,
    })),
    total: pedido.total,
    criadoEm: pedido.criadoEm,
  };
  try {
    mqttClient.publish(TOPICO_PEDIDO_CRIADO, JSON.stringify(evento), { qos: 1 }, (err) => {
      if (err) log('erro', 'Falha ao publicar no MQTT', { cid, pedidoId: pedido.id, motivo: err.message });
      else log('info', 'Pedido publicado no MQTT', { cid, pedidoId: pedido.id });
    });
  } catch (err) {
    log('erro', 'Falha ao publicar no MQTT', { cid, pedidoId: pedido.id, motivo: err.message });
  }

  res.status(201).json(pedido);
}));

app.get('/pedidos', (req, res) => res.json(db.ler()));

app.get('/pedidos/:id', (req, res) => {
  const pedido = db.ler().find((p) => p.id === Number(req.params.id));
  if (!pedido) throw new ApiError(404, 'PEDIDO_NAO_ENCONTRADO', 'Pedido não encontrado');
  res.json(pedido);
});

// JSON malformado no corpo -> 400 padronizado (em vez de 500)
app.use((err, req, res, next) => {
  if (err.type === 'entity.parse.failed') return next(dadosInvalidos('JSON inválido no corpo da requisição'));
  next(err);
});

app.use(errorHandler);
app.listen(PORT, () => log('info', `Serviço Pedidos na porta ${PORT}`, { CLIENTES_URL, ESTOQUE_URL, MQTT_URL }));
