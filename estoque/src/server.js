const express = require('express');
const path = require('path');
const { Db } = require('./lib/db');
const { ApiError, errorHandler } = require('./lib/erro');
const { log, middleware } = require('./lib/logger');

const PORT = process.env.PORT || 3002;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');

const db = new Db(path.join(DATA_DIR, 'produtos.json'), require('../seed.json'));

const app = express();
app.use(express.json());
app.use(middleware);

// Verificação do status do estoque
app.get('/health', (req, res) => res.json({ servico: 'estoque', status: 'ok' }));

// Consulta de produto a partir do ID
app.get('/produtos/:id', (req, res) => {
  const produto = db.ler().find((p) => p.id === Number(req.params.id));
  if (!produto) 
    throw new ApiError(404, 'PRODUTO_NAO_ENCONTRADO', 'Produto não encontrado');
  res.json(produto);
});

// Consulta do estoque + filtragem por nome de produto
app.get('/produtos', (req, res) => {
  const estoque = db.ler();
  const nome = req.query.nome;
  if(!nome) return res.json(estoque);
  const filtrados = estoque.filter(p => p.nome.toLowerCase().includes(nome.toLowerCase()));
  res.json(filtrados);
});

// Cadastro de novo produto
app.post('/produtos', (req, res) => {
  if(typeof req.body?.nome === 'string' && req.body.nome.trim() !== '' && typeof req.body.preco === 'number' &&
    req.body.preco > 0 && typeof req.body.quantidade === 'number' && req.body.quantidade >= 0) {
    const estoque = db.ler();
    const id = estoque.length + 1;
    const novoProduto = {id: id, nome: req.body.nome, descricao: req.body.descricao, 
                        preco: req.body.preco, quantidade: req.body.quantidade};
    estoque.push(novoProduto);
    db.salvar(estoque);
    res.status(201).json(novoProduto);
  }
  else {
    throw new ApiError(400, 'DADOS_INVALIDOS', 'Dados inválidos');
}
})

// Dar baixa em algum produto a partir do ID
app.post('/produtos/:id/baixa', (req, res) => {
  const estoque = db.ler();
  const produto = estoque.find((p) => p.id === Number(req.params.id));

  if(!produto) throw new ApiError(404, 'PRODUTO_NAO_ENCONTRADO', 'Produto não encontrado');
  if(typeof req.body?.quantidade !== 'number' || !(req.body.quantidade > 0)) 
    throw new ApiError(400, 'DADOS_INVALIDOS', 'Dados inválidos');
  if(req.body.quantidade > produto.quantidade) 
    throw new ApiError(409, 'ESTOQUE_INSUFICIENTE', 'Estoque insuficiente');

  produto.quantidade -= req.body.quantidade;
  db.salvar(estoque);
  res.json(produto);
})

// Repor algum produto a partir do ID
app.post('/produtos/:id/reposicao', (req, res) => {
  const estoque = db.ler();
  const produto = estoque.find((p) => p.id === Number(req.params.id));

  if(!produto) 
    throw new ApiError(404, 'PRODUTO_NAO_ENCONTRADO', 'Produto não encontrado');
  if(typeof req.body?.quantidade !== 'number' || !(req.body.quantidade > 0)) 
    throw new ApiError(400, 'DADOS_INVALIDOS', 'Dados inválidos');

  produto.quantidade += req.body.quantidade;
  db.salvar(estoque);
  res.json(produto);
})

// Edição das características de um produto a partir do ID (nome, descrição e preço)
app.patch('/produtos/:id', (req, res) => {
  const estoque = db.ler();
  const produto = estoque.find((p) => p.id === Number(req.params.id));
  if (!produto) 
    throw new ApiError(404, 'PRODUTO_NAO_ENCONTRADO', 'Produto não encontrado');

  if(req.body.nome !== undefined) {
    const novoNome = req.body.nome;
    if(typeof novoNome == 'string' && novoNome.trim() !== '') produto.nome = novoNome;
    else throw new ApiError(400, 'DADOS_INVALIDOS', 'Dados inválidos');
  }
  if(req.body.descricao !== undefined) {
    const novaDesc = req.body.descricao;
    produto.descricao = novaDesc;
  }
  if(req.body.preco !== undefined) {
    const novoPreco = req.body.preco;
    if(novoPreco > 0 && typeof novoPreco == 'number') produto.preco = novoPreco;
    else throw new ApiError(400, 'DADOS_INVALIDOS', 'Dados inválidos');
  }
  db.salvar(estoque);
  res.json(produto);
})

app.use(errorHandler);
app.listen(PORT, () => log(`Serviço Estoque na porta ${PORT}`));