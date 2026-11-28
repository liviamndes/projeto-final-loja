const express = require('express');
const path = require('path');
const mqtt = require('mqtt');
const { criarDb } = require('./lib/db');
const { ApiError, errorHandler } = require('./lib/erro');
const { criarLogger } = require('./lib/logger');

const PORT = process.env.PORT || 3004;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const MQTT_URL = process.env.MQTT_URL || 'mqtt://localhost:1883';

const { log, middleware } = criarLogger('notificacoes');
const db = criarDb(path.join(DATA_DIR, 'notificacoes.json'), require('../seed.json'));

const app = express();
app.use(express.json());
app.use(middleware);

app.get('/health', (req, res) => res.json({ servico: 'notificacoes', status: 'ok' }));

// GET /notificacoes — lista com suporte a filtros (?lida=true|false, ?pedidoId=1, ?para=email)
app.get('/notificacoes', (req, res) => {
  let lista = db.ler();
  const { lida, pedidoId, para } = req.query;

  if (lida !== undefined) {
    const flagLida = lida === 'true';
    lista = lista.filter((n) => Boolean(n.lida) === flagLida);
  }

  if (pedidoId !== undefined) {
    const idNum = Number(pedidoId);
    lista = lista.filter((n) => n.pedidoId === idNum);
  }

  if (para) {
    const termo = String(para).toLowerCase();
    lista = lista.filter((n) => n.para && n.para.toLowerCase().includes(termo));
  }

  res.json(lista);
});

// GET /notificacoes/:id — busca uma notificação específica
app.get('/notificacoes/:id', (req, res, next) => {
  const id = Number(req.params.id);
  const lista = db.ler();
  const notificacao = lista.find((n) => n.id === id);

  if (!notificacao) {
    return next(new ApiError(404, 'NOTIFICACAO_NAO_ENCONTRADA', `Notificação ${id} não encontrada`));
  }

  res.json(notificacao);
});

// PATCH /notificacoes/:id/lida — marca a notificação como lida
app.patch('/notificacoes/:id/lida', (req, res, next) => {
  const id = Number(req.params.id);
  const lista = db.ler();
  const index = lista.findIndex((n) => n.id === id);

  if (index === -1) {
    return next(new ApiError(404, 'NOTIFICACAO_NAO_ENCONTRADA', `Notificação ${id} não encontrada`));
  }

  lista[index].lida = true;
  lista[index].lidaEm = new Date().toISOString();
  db.salvar(lista);

  log('info', 'Notificação marcada como lida', { id });
  res.json(lista[index]);
});

// --- MQTT: assinante com persistência de sessão ---
// clean:false + clientId fixo + qos 1 => mensagens publicadas enquanto este serviço
// estava fora do ar são entregues quando ele volta.
const client = mqtt.connect(MQTT_URL, { clientId: 'notificacoes-svc', clean: false });

client.on('connect', () => {
  log('info', 'MQTT conectado', { MQTT_URL });
  client.subscribe('loja/pedidos/#', { qos: 1 });
});

client.on('error', (e) => log('erro', 'MQTT: ' + e.message));

client.on('message', (topic, payload) => {
  const raw = payload.toString();
  log('info', 'Mensagem recebida', { topic, payload: raw });

  let dados;
  try {
    dados = JSON.parse(raw);
  } catch (err) {
    log('erro', 'Payload MQTT inválido (não é JSON)', { raw });
    return;
  }

  if (!dados.pedidoId || !dados.cliente || !dados.cliente.email) {
    log('erro', 'Payload MQTT incompleto (faltando pedidoId ou cliente.email)', { dados });
    return;
  }

  const lista = db.ler();

  // Idempotência: evita registrar notificações duplicadas para o mesmo pedidoId
  const jaExiste = lista.some((n) => n.pedidoId === Number(dados.pedidoId));
  if (jaExiste) {
    log('warn', 'Notificação duplicada ignorada', { pedidoId: dados.pedidoId });
    return;
  }

  const proximoId = lista.length > 0 ? Math.max(...lista.map((n) => n.id)) + 1 : 1;
  const resumoItens = Array.isArray(dados.itens)
    ? dados.itens.map((i) => `${i.quantidade}x ${i.nome || `Produto #${i.produtoId}`}`).join(', ')
    : 'itens do pedido';

  const novaNotificacao = {
    id: proximoId,
    pedidoId: Number(dados.pedidoId),
    para: dados.cliente.email,
    assunto: `Pedido #${dados.pedidoId} confirmado!`,
    mensagem: `Olá, ${dados.cliente.nome}! Seu pedido #${dados.pedidoId} (${resumoItens}) no valor de R$ ${Number(dados.total || 0).toFixed(2)} foi confirmado.`,
    lida: false,
    criadoEm: new Date().toISOString(),
  };

  lista.push(novaNotificacao);
  db.salvar(lista);

  log('info', 'E-mail simulado registrado com sucesso', {
    id: novaNotificacao.id,
    pedidoId: novaNotificacao.pedidoId,
    para: novaNotificacao.para,
  });
});

app.use(errorHandler);
app.listen(PORT, () => log('info', `Serviço Notificações na porta ${PORT}`));