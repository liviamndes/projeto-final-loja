//   node scripts/demo.js -> com pausas (apresentação)
//   node scripts/demo.js --rapido -> sem pausas (teste)
const { execSync } = require('node:child_process');
const readline = require('node:readline');

const URL_CLIENTES = process.env.CLIENTES_URL || 'http://localhost:3001';
const URL_ESTOQUE = process.env.ESTOQUE_URL || 'http://localhost:3002';
const URL_PEDIDOS = process.env.PEDIDOS_URL || 'http://localhost:3003';
const URL_NOTIFICACOES = process.env.NOTIF_URL || 'http://localhost:3004';
const RAPIDO = process.argv.includes('--rapido');

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
const dormir = (ms) => new Promise((r) => setTimeout(r, ms));

// Pausa entre cenários (para o grupo explicar). No modo --rapido não pausa.
const pausar = (msg = '\nPressione [ENTER] para continuar...') =>
  RAPIDO ? Promise.resolve() : new Promise((resolve) => rl.question(msg, resolve));

function cenario(titulo) {
  console.log(titulo);
  console.log('---------------------------------');
}

// Faz a requisição, mostra tudo e confere o status esperado.
// Nunca lança erro: se o serviço estiver fora, devolve status 0.
async function req(metodo, url, body = null, esperado = null) {
  console.log(`\n> ${metodo} ${url}`);
  if (body) console.log('Payload:', JSON.stringify(body));
  let status = 0;
  let dados = null;
  try {
    const r = await fetch(url, {
      method: metodo,
      headers: { 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(8000), // nunca trava a apresentação
    });
    status = r.status;
    dados = await r.json().catch(() => null);
    console.log(`< Status: ${status}`);
    console.log('Resposta:', JSON.stringify(dados, null, 2));
  } catch (e) {
    console.log('Sem resposta (serviço offline?):', e.message);
  }
  if (esperado !== null) {
    console.log(status === esperado ? `  [OK] esperado (${esperado})` : `  [ERRO] esperava ${esperado}`);
  }
  return { status, dados };
}

const quantidadeDe = async (id) => {
  try {
    return (await (await fetch(`${URL_ESTOQUE}/produtos/${id}`, { signal: AbortSignal.timeout(3000) })).json()).quantidade;
  } catch {
    return undefined;
  }
};

// Liga/desliga container. Se o docker falhar, pede para fazer manualmente.
async function docker(acao, servico) {
  console.log(`\n$ docker compose ${acao} ${servico}`);
  try {
    execSync(`docker compose ${acao} ${servico}`, { stdio: 'inherit' });
  } catch {
    console.log('Falha ao rodar o docker por aqui.');
    await new Promise((r) => rl.question('Rode o comando acima em outro terminal e dê [ENTER]...', r));
  }
}

async function esperarVoltar(url, nome) {
  for (let i = 0; i < 20; i++) {
    try {
      const r = await fetch(`${url}/health`, { signal: AbortSignal.timeout(1000) });
      if (r.ok) return console.log(`  ${nome} voltou ao ar.`);
    } catch {}
    await dormir(1000);
  }
  console.log(`  Aviso: ${nome} não voltou em 20s.`);
}

async function executarDemo() {
  console.log('---------');
  console.log('DEMONSTRAÇÃO LOJA');
  console.log('---------');

  // 0. HEALTH CHECK
  cenario('0) Verificando se os serviços estão no ar');
  await req('GET', `${URL_CLIENTES}/health`, null, 200);
  await req('GET', `${URL_ESTOQUE}/health`, null, 200);
  await req('GET', `${URL_PEDIDOS}/health`, null, 200);
  await req('GET', `${URL_NOTIFICACOES}/health`, null, 200);
  await pausar();

  // PREPARAÇÃO: cliente e produto novos a cada execução.
  cenario('Preparação: cadastrando Cliente e Produto');
  const resCliente = await req('POST', `${URL_CLIENTES}/clientes`,
    { nome: 'Ana Silva', email: `ana+${Date.now()}@exemplo.com` }, 201);
  const resProduto = await req('POST', `${URL_ESTOQUE}/produtos`,
    { nome: 'Teclado Mecânico', descricao: 'Switch azul', preco: 250.0, quantidade: 5 }, 201);

  const clienteId = resCliente.dados?.id;
  const produtoId = resProduto.dados?.id;
  if (!clienteId || !produtoId) {
    console.log('\nPreparação falhou (confira se Clientes e Estoque estão no ar). Abortando.');
    return rl.close();
  }
  await pausar();

  // 1. FLUXO FELIZ
  cenario('CENÁRIO 1: Fluxo feliz (comprar 2 de 5 unidades)');
  const antes = await quantidadeDe(produtoId);
  console.log(`Estoque ANTES: ${antes}`);
  const ok = await req('POST', `${URL_PEDIDOS}/pedidos`,
    { clienteId, itens: [{ produtoId, quantidade: 2 }] }, 201);
  console.log(`\nEstoque DEPOIS: ${await quantidadeDe(produtoId)} (esperado ${antes - 2})`);
  console.log('\nNotificação recebida via MQTT (aguardando 1s):');
  await dormir(1000);
  await req('GET', `${URL_NOTIFICACOES}/notificacoes?pedidoId=${ok.dados?.id}`, null, 200);
  await pausar();

  // 2. SEM ESTOQUE
  cenario('CENÁRIO 2: Sem estoque (10 unidades, só há 3)');
  await req('POST', `${URL_PEDIDOS}/pedidos`,
    { clienteId, itens: [{ produtoId, quantidade: 10 }] }, 409);
  await pausar();

  // 3. COMPENSAÇÃO
  cenario('CENÁRIO 3: Compensação (1o item ok, 2o item sem estoque no mesmo pedido)');
  const antesComp = await quantidadeDe(produtoId);
  console.log(`Estoque do teclado ANTES: ${antesComp}`);
  await req('POST', `${URL_PEDIDOS}/pedidos`,
    { clienteId, itens: [{ produtoId, quantidade: 1 }, { produtoId: 4, quantidade: 1 }] }, 409);
  const depoisComp = await quantidadeDe(produtoId);
  console.log(`Estoque do teclado DEPOIS: ${depoisComp} ${depoisComp !== undefined && depoisComp === antesComp ? '[OK - baixa desfeita]' : '[ERRO - inconsistente]'}`);
  console.log('  (produto 4 = Fone de Ouvido, estoque 0 no seed)');
  await pausar();

  // 4. CLIENTE INEXISTENTE
  cenario('CENÁRIO 4: Cliente inexistente');
  await req('POST', `${URL_PEDIDOS}/pedidos`,
    { clienteId: 999999, itens: [{ produtoId, quantidade: 1 }] }, 404);
  await pausar();

  // 5. DADOS INVÁLIDOS
  cenario('CENÁRIO 5: Dados inválidos (pedido sem itens)');
  await req('POST', `${URL_PEDIDOS}/pedidos`, { clienteId, itens: [] }, 400);
  await pausar();

  // 6. ESTOQUE FORA DO AR
  cenario('CENÁRIO 6: Estoque fora do ar (esperado 503 SERVICO_INDISPONIVEL)');
  await docker('stop', 'estoque');
  const t0 = Date.now();
  await req('POST', `${URL_PEDIDOS}/pedidos`,
    { clienteId, itens: [{ produtoId, quantidade: 1 }] }, 503);
  console.log(`Pedidos respondeu em ${Date.now() - t0} ms (timeout funcionando, não travou)`);
  await docker('start', 'estoque');
  await esperarVoltar(URL_ESTOQUE, 'Estoque');
  console.log('\nTentando de novo com o Estoque de volta:');
  await req('POST', `${URL_PEDIDOS}/pedidos`,
    { clienteId, itens: [{ produtoId, quantidade: 1 }] }, 201);
  await pausar();

  // 7. NOTIFICAÇÕES FORA DO AR
  cenario('CENÁRIO 7: Notificações fora do ar (o aviso chega depois, MQTT qos 1)');
  await docker('stop', 'notificacoes');
  const p = await req('POST', `${URL_PEDIDOS}/pedidos`,
    { clienteId, itens: [{ produtoId, quantidade: 1 }] }, 201);
  console.log('\nPedido criado normalmente; mensagem ficou guardada no broker.');
  await docker('start', 'notificacoes');
  await esperarVoltar(URL_NOTIFICACOES, 'Notificações');
  await dormir(2000);
  console.log('\nNotificação entregue depois que o serviço voltou:');
  await req('GET', `${URL_NOTIFICACOES}/notificacoes?pedidoId=${p.dados?.id}`, null, 200);

  cenario('FIM DA DEMONSTRAÇÃO');
  rl.close();
}

executarDemo();