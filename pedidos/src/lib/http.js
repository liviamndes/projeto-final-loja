// Chamada REST segura entre serviços.
//
// chamar(url, { method, body, correlationId, timeoutMs, servico })
//   - faz a chamada com TIMEOUT (AbortSignal.timeout), que vale também para a leitura do corpo
//   - sucesso (2xx)                      -> devolve o JSON da resposta (ou null se vier vazio)
//   - erro 4xx do outro serviço          -> lança ApiError com o MESMO status e código dele
//   - fora do ar / timeout / recusou     -> lança ApiError(503, 'SERVICO_INDISPONIVEL')
//   - erro 5xx do outro serviço          -> também vira 503 (o serviço está com problema)
//   - repassa o header x-correlation-id
//   - `servico` é só o nome usado na mensagem de erro (ex.: 'Estoque'); se omitido, usa o host da URL
const { ApiError } = require('./erro');

function nomeDoServico(url, servico) {
  if (servico) return servico;
  try {
    return new URL(url).hostname;
  } catch {
    return 'desconhecido';
  }
}

async function chamar(url, { method = 'GET', body, correlationId, timeoutMs = 2000, servico } = {}) {
  const nome = nomeDoServico(url, servico);
  const indisponivel = () =>
    new ApiError(503, 'SERVICO_INDISPONIVEL', `Serviço ${nome} indisponível no momento`);

  const headers = { Accept: 'application/json' };
  if (correlationId) headers['x-correlation-id'] = correlationId;
  if (body !== undefined) headers['Content-Type'] = 'application/json';

  let status;
  let texto;
  try {
    const resposta = await fetch(url, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    status = resposta.status;
    texto = await resposta.text(); // dentro do try: o timeout também cobre a leitura do corpo
  } catch {
    // conexão recusada, DNS (container parado), timeout, conexão derrubada no meio...
    throw indisponivel();
  }

  let json = null;
  if (texto) {
    try {
      json = JSON.parse(texto);
    } catch {
      json = null;
    }
  }

  if (status >= 200 && status < 300) return json;

  if (status >= 500) throw indisponivel();

  // 4xx: repassa o erro do serviço com o mesmo status e código
  if (json && json.erro) {
    throw new ApiError(status, json.erro, json.mensagem || `Erro retornado pelo serviço ${nome}`);
  }
  throw new ApiError(502, 'RESPOSTA_INVALIDA', `Resposta inesperada do serviço ${nome} (HTTP ${status})`);
}

module.exports = { chamar };
