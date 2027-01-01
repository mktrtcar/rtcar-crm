/* Eloá — atendimento automático a leads novos (coluna "I.A." do kanban).
   Assim que um lead chega (via webhook do Autoconf ou cadastro manual), a Eloá
   já inicia o primeiro contato por IA (Gemini, ver gemini.js), seguindo o
   perfil em persona.md e a base de conhecimento em base-conhecimento.md —
   não existe mais mensagem fixa, nem pra saudação nem pra conversa. Depois
   da mensagem de abertura ainda manda uma foto real do veículo de interesse.
   A IA decide quando encaminhar pra um consultor humano (visita agendada,
   pergunta comercial, pedido explícito do cliente); até lá, o lead permanece
   em "I.A." e a Eloá conduz a conversa sozinha, objetivo principal sendo
   agendar uma visita à loja.

   IMPORTANTE — hospedagem: isso usa WhatsApp via Baileys, que precisa de uma
   conexão permanente (não é uma Cloud Function como o webhook-autoconf). Não
   dá pra rodar com "firebase deploy" — precisa de um processo sempre ligado
   em algum lugar (servidor, VM, ou o computador do Rubens, como hoje). Ver
   README.md desta pasta.

   IMPORTANTE — número de WhatsApp: use uma linha própria para a Eloá,
   diferente da que a Cora/agente de resgate usa. As duas usam a mesma
   biblioteca (Baileys) e não podem compartilhar a mesma pasta ./auth — foi
   exatamente esse conflito que causou bugs recorrentes durante os testes.

   IMPORTANTE — chave de IA: precisa da variável de ambiente
   GOOGLE_AI_API_KEY (ver README.md) pra conversa por IA funcionar. Sem ela,
   a Eloá manda a saudação inicial normalmente, mas não consegue responder
   depois que o cliente escreve algo. As chaves ficam num arquivo .env
   nesta pasta (nunca commitado) — ver .env.example. */
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, downloadMediaMessage, fetchLatestBaileysVersion } = require('@whiskeysockets/baileys');
const P = require('pino')({ level: 'silent' });
const qrcode = require('qrcode');
const { fbList: fbListRaw, fbListWhereIn, fbGet, fbUpdate: fbUpdateRaw, criarComSequencia } = require('./firestore');

/* Cota de leitura do Firestore estourada (02/10/2026: "429 Quota exceeded"
   até em leitura de 1 documento, mesmo com o robô parado). Cada ciclo de 20s
   baixava a coleção inteira de leads ~6 vezes (uma por função de checagem).
   Agora a lista de leads é compartilhada por 15s entre todas as checagens do
   mesmo ciclo, e qualquer escrita (fbUpdate) invalida o cache pra nunca ler
   dado velho depois de uma alteração. Outras coleções passam direto. */
/* 01/01/2027 (custo do Firestore, pedido da Marcela): o ciclo de 20s relia a
   coleção leads INTEIRA (~2.200 docs, 8 páginas de 300) e mensagens_avulsas
   inteira a cada volta — 98% das leituras do projeto (R$ 960 em dez/2026).
   Agora:
   - fbList('leads') devolve só os leads ATIVOS da Eva (st ia a cada ciclo,
     st resgate e atendimento a cada 2 min). Todas as checagens do ciclo filtram
     só esses status, então o resultado é o mesmo.
   - A lista completa (qualquer status) só é usada quando um número chama no
     WhatsApp (tratarContatoNovo) e fica guardada 10 min (fbListLeadsTodos).
   - mensagens_avulsas: busca só as com enviadaEm == '' (todas as rotinas
     gravam assim) e, por segurança, a coleção inteira a cada 15 min.
   - erros_webhook: a cada 5 min.
   Qualquer escrita (fbUpdate) invalida os caches dos ativos. */
const LEADS_CACHE_TTL_MS = 15000;
const ATENDIMENTO_TTL_MS = 2 * 60 * 1000;
const LEADS_TODOS_TTL_MS = 10 * 60 * 1000;
let leadsCache = { em: 0, dados: null };
let atendCache = { em: 0, dados: null };
let todosCache = { em: 0, dados: null };
let cotaEstouradaAte = 0;
function marcarCota(e) {
  if (String(e.message).includes('RESOURCE_EXHAUSTED')) {
    cotaEstouradaAte = Date.now() + 5 * 60 * 1000;
    console.error('⚠️ Firestore: cota de leitura estourada (429) — pausando leituras de leads por 5 min.');
  }
}
async function fbListLeadsAtivos() {
  if (leadsCache.dados && Date.now() - leadsCache.em < LEADS_CACHE_TTL_MS) return leadsCache.dados;
  // Cota diária estourada: não adianta martelar o Firestore a cada checagem (eram ~40 mil erros
  // no log) — espera 5 min antes de tentar de novo.
  if (Date.now() < cotaEstouradaAte) throw new Error('Firestore com cota de leitura estourada — aguardando antes de tentar de novo.');
  try {
    const iaResgate = await fbListWhereIn('leads', 'st', ['ia']);
    if (!atendCache.dados || Date.now() - atendCache.em >= ATENDIMENTO_TTL_MS) {
      atendCache = { em: Date.now(), dados: await fbListWhereIn('leads', 'st', ['atendimento', 'resgate']) };
    }
    const ids = new Set(iaResgate.map((l) => l.id));
    const dados = iaResgate.concat(atendCache.dados.filter((l) => !ids.has(l.id)));
    leadsCache = { em: Date.now(), dados };
    return dados;
  } catch (e) { marcarCota(e); throw e; }
}
async function fbListLeadsTodos() {
  if (!todosCache.dados || Date.now() - todosCache.em >= LEADS_TODOS_TTL_MS) {
    if (Date.now() < cotaEstouradaAte) throw new Error('Firestore com cota de leitura estourada — aguardando antes de tentar de novo.');
    try { todosCache = { em: Date.now(), dados: await fbListRaw('leads') }; } catch (e) { marcarCota(e); throw e; }
  }
  // Os ativos (frescos) têm prioridade sobre a cópia de até 10 min.
  const ativos = await fbListLeadsAtivos();
  const porId = new Map(todosCache.dados.map((l) => [l.id, l]));
  ativos.forEach((l) => porId.set(l.id, l));
  return [...porId.values()];
}
let avulsasTodasEm = 0;
let errosWebhookCache = { em: 0, dados: [] };
async function fbList(col) {
  if (col === 'leads') return fbListLeadsAtivos();
  if (col === 'mensagens_avulsas') {
    if (Date.now() - avulsasTodasEm >= 15 * 60 * 1000) { avulsasTodasEm = Date.now(); return fbListRaw(col); }
    return fbListWhereIn(col, 'enviadaEm', ['']);
  }
  if (col === 'erros_webhook') {
    if (Date.now() - errosWebhookCache.em >= 5 * 60 * 1000) errosWebhookCache = { em: Date.now(), dados: await fbListRaw(col) };
    return errosWebhookCache.dados;
  }
  return fbListRaw(col);
}
async function fbUpdate(col, id, data) {
  leadsCache.dados = null;
  atendCache.dados = null;
  if (col === 'erros_webhook') errosWebhookCache.dados = errosWebhookCache.dados.filter((e) => !(e._docName || '').endsWith('/' + id));
  return fbUpdateRaw(col, id, data);
}
const { gerarResposta, gerarFollowUp, classificarPrimeiraResposta } = require('./claude');
const { gerarNotaDeVoz } = require('./voz');
const { buscarDadosReais } = require('./dadosVeiculo');
const ESTOQUE_RTCAR = require('./estoque.json');
const { atualizarEstoque } = require('./atualizar-estoque');

const INTERVALO_POLL_MS = 20000; // checa leads novos a cada 20s

/* MVP temporário (18/08/2026, a pedido do Rubens; ajustado 19/08/2026 a
   pedido da Aline): enquanto a Eva ainda tem bugs em produção, ela
   cumprimenta e, assim que o cliente responder qualquer coisa pela primeira
   vez, manda a foto do veículo (forçando o envio se já tivermos os dados,
   mesmo sem pedido explícito) e já encaminha pro vendedor — sem continuar a
   conversa completa. O persona.md e o fluxo completo continuam intactos no
   código pra quando quisermos reativar; só mudar isto pra false. */
const MODO_SIMPLES_ATIVO = true;

/* 29/11/2026 (Aline): MADRUGADA = da meia-noite ate' as 6h (horario de Brasilia).
   So' nesse horario a Eva se apresenta como assistente virtual e avisa que
   um consultor chama quando a loja abrir; no resto do dia, nada muda.
   Caso real: Alexandre (LEAD-1622) simulou o Dolphin a 00:47, a Eva
   respondeu como se fosse horario comercial e ele mandou "vai dormir". */
function horaSP(d = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/Sao_Paulo', hour: 'numeric', hourCycle: 'h23', weekday: 'short' }).formatToParts(d).map((x) => [x.type, x.value]));
  return { hora: Number(p.hour), dia: p.weekday };
}
function ehMadrugada(d = new Date()) { const { hora } = horaSP(d); return hora >= 0 && hora < 6; }
// Quando o consultor chama (loja: seg-sex 8h-19h, sab 8h-13h, domingo fechado)
function quandoConsultorChama(d = new Date()) {
  const { dia } = horaSP(d);
  return dia === 'Sun' ? 'na segunda-feira, a partir das 8h' : 'hoje mesmo, a partir das 8h';
}
// Lead que simulou financiamento (portal) ou teve credito no ML: a Eva nunca marca como Perdido
const simulouFinanciamento = (l) => !!(l && (l.simulouFinanciamento || l.creditoML));
/* Telefones da equipe NÃO ficam no código: o repositório do GitHub é público. Vêm do .env
   (ver .env.example), só dígitos com 55+DDD (o "9" extra é testado nas duas formas na hora de enviar). */
function jidDeEnv(valor) {
  const d = String(valor || '').replace(/D/g, '');
  return d ? `${d}@s.whatsapp.net` : null;
}
// avisa o Rubens quando um consultor humano precisa assumir (fallback se o vendedor do rodízio não tiver WhatsApp cadastrado abaixo)
const NOTIFICACAO_PESSOAL = jidDeEnv(process.env.NOTIFICACAO_PESSOAL);

/* WhatsApp de cada vendedor (mesmos nomes do CRM — captador) — usado pra encaminhar/avisar direto
   o vendedor do lead em vez de sempre avisar só o Rubens. No .env:
   WHATSAPP_VENDEDORES='{"Nome":"55DDDNUMERO", ...}' (uma linha só, JSON). A Milena recebe 100% dos
   leads de "Compra" (avaliação/venda do veículo do cliente), fora do rodízio; o Ezequiel recebe por
   transferência manual, também fora do rodízio. */
const WHATSAPP_VENDEDORES = (() => {
  try {
    const o = JSON.parse(process.env.WHATSAPP_VENDEDORES || '{}');
    const mapa = {};
    for (const [nome, tel] of Object.entries(o)) { const j = jidDeEnv(tel); if (j) mapa[nome] = j; }
    return mapa;
  } catch (e) {
    console.error('⚠️ WHATSAPP_VENDEDORES no .env não é um JSON válido — nenhum vendedor vai receber aviso direto:', e.message);
    return {};
  }
})();
console.log(`Config de telefones — vendedores com WhatsApp: ${Object.keys(WHATSAPP_VENDEDORES).join(', ') || '(nenhum!)'} | aviso pessoal: ${NOTIFICACAO_PESSOAL ? 'ok' : 'FALTA NOTIFICACAO_PESSOAL no .env'}`);

/* Até 20/08/2026, o vendedor da vez era sorteado no momento em que o Autoconf
   criava o lead (dentro de webhook-autoconf/index.js) — mesmo que o cliente
   nunca respondesse, o que desequilibrava o rodízio (lead sem resposta
   "gastava" a vez de um vendedor do mesmo jeito que um cliente engajado). A
   pedido do Rubens, o sorteio agora só acontece em encaminharParaConsultor,
   no momento de um encaminhamento de verdade pra atendimento humano — um
   lead nunca respondido não consome vez de ninguém. O webhook-autoconf não
   assina mais vendedor nenhum pra leads que não sejam de "Compra" (deixa
   captador vazio até aqui). */
// Victor entrou desativado (ver leads_config/rodizio.ativos, painel
// Integracoes do CRM) - so participa do sorteio quando a Aline ligar ele
// la. (WhatsApp dele ja cadastrado em WHATSAPP_VENDEDORES acima.)
// 15/12/2026 (Aline): Victor saiu; Isadora (vendedora nova) entrou na esteira.
const RODIZIO_VENDEDORES = ['Janderson', 'Maicon', 'Isadora'];
let filaRodizio = Promise.resolve(); // serializa leitura+escrita do contador — evita dois clientes respondendo quase juntos "empatarem" no mesmo vendedor
function atribuirVendedorRodizio() {
  const proxima = filaRodizio.then(async () => {
    const doc = await fbGet('leads_config', 'rodizio').catch(() => null);
    // 28/08/2026, a pedido da Aline: painel "Integracoes" do CRM deixa
    // tirar um vendedor da fila (ex: nao esta trabalhando hoje) - so entra
    // no sorteio quem nao estiver marcado como false em "ativos". Se todo
    // mundo estiver desligado (erro de operacao), cai no fallback com todo
    // mundo, pra nunca deixar lead sem vendedor nenhum.
    const ativos = RODIZIO_VENDEDORES.filter((n) => !doc || doc.ativos?.[n] !== false);
    const lista = ativos.length ? ativos : RODIZIO_VENDEDORES;
    const idxAtual = (doc && doc.idx) || 0;
    const escolhido = lista[idxAtual % lista.length];
    await fbUpdate('leads_config', 'rodizio', { idx: idxAtual + 1 });
    return escolhido;
  });
  filaRodizio = proxima.catch(() => {}); // erro num sorteio não pode travar a fila pros próximos
  return proxima;
}

/* 26/12/2026 (Aline): lead de carro com vendedor fixo NAO passa pelo rodizio.
   Mustang Mach 1 (RLO4620) -> sempre Rafael (pedido dele). Olha o carro e a
   obs do lead (titulo do anuncio Meta/ML, botao do site). Lead de Compra
   (cliente vendendo o carro dele) continua com a Milena. */
const VENDEDOR_POR_CARRO = [{ re: /mustang/i, vendedor: 'Rafael' }];
function vendedorFixoDoLead(lead) {
  if (!lead || lead.origem === 'Compra') return null;
  const txt = `${lead.veiculo || ''} ${lead.obs || ''}`;
  const regra = VENDEDOR_POR_CARRO.find((r) => r.re.test(txt));
  return regra ? regra.vendedor : null;
}
async function vendedorParaLead(lead) {
  return vendedorFixoDoLead(lead) || atribuirVendedorRodizio();
}

/* Retomada automática de contato (a pedido do Rubens, 19/08/2026) quando o
   cliente não responde depois da última mensagem da Eva. "horas" é o total
   acumulado desde a última mensagem (não incremental).

   Reduzido pra um único passo (22/09/2026, decisão da Aline): o lead agora
   só fica no máximo RESGATE_TIMEOUT_HORAS na coluna "I.A." antes de ir pra
   Resgate (ver getLeadsParaResgatarSemResposta) — não faz mais sentido ter
   4 passos espalhados até 24h como antes, já que o lead nem chega a ficar
   tanto tempo aqui. Um nudge leve na metade do prazo e é isso. */
/* 29/11/2026 (Aline): "a Eva nao pode mandar pra Resgate com 4 horas, a gente
   esta perdendo cliente — tem cliente que nao responde num dia mas responde
   no outro". Agora sao 3 tentativas (2h, +4h, +4h) e depois o lead vai pro vendedor ligar (ver RESGATE_TIMEOUT_HORAS) - em dia de semana, ~21-23h depois.
   "horas" = tempo desde a ULTIMA mensagem da Eva (cada passo conta a partir do
   anterior). As tentativas so saem de dia (HORARIO_FOLLOWUP, 8h-20h59 de SP):
   se o passo vencer de noite, espera ate as 8h. Exemplo: lead 10h -> 12h,
   16h, 20h -> vendedor as 8h do dia seguinte. */
const FOLLOWUP_STEPS = [
  {
    horas: 2,
    instrucao: 'Retome o contato de forma leve, como continuação natural da conversa, sem parecer cobrança. Pergunte se o cliente conseguiu pensar sobre o veículo ou se ficou alguma dúvida. Mantenha tom tranquilo e disponível.',
  },
  {
    horas: 4,
    instrucao: 'Segunda tentativa, algumas horas depois. Não repita a mensagem anterior. Traga um motivo novo e útil para responder: ofereça mandar mais fotos ou um vídeo do veículo, ou contar algum detalhe (estado, revisões, opcionais). Termine com uma pergunta simples e fácil de responder.',
  },
  {
    horas: 4,
    instrucao: 'Última tentativa por mensagem. Seja breve e cordial. Diga que, se for mais fácil, um consultor pode ligar, e pergunte qual o melhor horário para isso. Deixe claro que o veículo ainda está disponível e que a RT Car está à disposição, sem pressionar.',
  },
];
const HORARIO_FOLLOWUP = { inicio: 8, fim: 21 }; // manda das 8h ate 20h59 (horario de SP)
const podeMandarFollowUpAgora = (d = new Date()) => { const { hora } = horaSP(d); return hora >= HORARIO_FOLLOWUP.inicio && hora < HORARIO_FOLLOWUP.fim; };
const INTERVALO_FOLLOWUP_MS = 15 * 60 * 1000; // checa a cada 15min — steps são em horas, não precisa de granularidade fina

/* Liga/desliga nota de voz nas respostas da conversa (não na saudação
   inicial). Escolha do provedor em voz.js via ELOA_VOZ_PROVEDOR. Ainda não
   testado de ponta a ponta — ver aviso no topo de voz.js. */
const MODO_VOZ = (process.env.ELOA_MODO_VOZ || '').toLowerCase() === 'true';

/* Segunda barreira, além da instrução em persona.md: se por algum motivo a
   IA mesmo assim escrever algo que pareça preço (ex: "R$ 45.000"), a
   mensagem NÃO é enviada — cai direto pro encaminhamento humano. Preço é
   informação sensível demais pra confiar só no comportamento do modelo. */
const PADRAO_PRECO = /r\$\s?\d|\b\d{1,3}(\.\d{3})+\s*reais\b|\bfinanciamento\b|\bparcela(s)?\b|\bentrada de\b/i;

/* Decisão que ficou em aberto na reunião de 07/08/2026 com Aline/Rafa, e foi
   resolvida por ela em 22/09/2026: se o cliente não responder nenhuma
   mensagem da Eloá em RESGATE_TIMEOUT_HORAS, o lead sai de "I.A." e vai pra
   "Resgate" com a tag "nunca respondeu" (ver getLeadsParaResgatarSemResposta
   /resgatarLeadSemResposta, mais abaixo) — antes ficava parado pra sempre.
   Substitui a versão que só rodava no front-end do CRM quando alguém tinha a
   tela do Marketing/I.A. aberta (rtcar-modulos.html,
   resgatarLeadsIaSemRespostaMk, agora desativada) — rodando aqui no eloa-bot
   funciona sempre, e consegue avisar a Aline por WhatsApp na hora. */
/* 29/11/2026 (Aline, 2a mudanca do dia): NENHUM lead vai mais sozinho pra
   Resgate. Depois das 4 mensagens da Eva (saudacao + 3 tentativas) sem
   resposta, o lead vai pra ATENDIMENTO com um vendedor do rodizio, com o
   aviso "CLIENTE NAO RESPONDEU A IA, TENTE UMA LIGACAO" (copia pra Aline).
   Resgate passa a ser decisao do vendedor, depois de tentar ligar.
   So' entrega com a loja aberta (seg-sex 8h-19h, sab 8h-13h): lead que vence
   de noite ou domingo espera a loja abrir, pra o vendedor poder ligar na hora. */
const RESGATE_TIMEOUT_HORAS = 8; // minimo desde a 1a mensagem da Eva (antes ia pra Resgate com 4h)
const RESGATE_HORAS_APOS_ULTIMA = 2; // depois da ultima tentativa, espera mais 2h
function lojaAberta(d = new Date()) {
  const { hora, dia } = horaSP(d);
  if (dia === 'Sun') return false;
  if (dia === 'Sat') return hora >= 8 && hora < 13;
  return hora >= 8 && hora < 19;
}
const WHATSAPP_ALINE = jidDeEnv(process.env.WHATSAPP_ALINE); // vem do .env (ver .env.example)

function normalizarTxt(s) {
  return (s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9 -]/g, ' ').replace(/\s+/g, ' ').trim();
}
function buscarVeiculoEstoque(veiculoTexto) {
  const alvo = normalizarTxt(veiculoTexto);
  if (!alvo) return null;
  let melhor = null, melhorScore = 0;
  ESTOQUE_RTCAR.forEach((item) => {
    // 25/08/2026: antes exigia que TODAS as palavras do texto do lead
    // batessem no nosso estoque.json (marca + modelo curto, ex: "Jaecoo 7
    // Prestige") — mas o texto do lead costuma vir bem mais detalhado (ex:
    // "Jaecoo 7 Prestige1.5 TB 16v Aut (Híbrido)", direto do Autoconf), com
    // palavras de motorização/versão que nunca vão existir no nosso
    // cadastro curto. Isso fazia o match falhar silenciosamente mesmo pro
    // carro certo, e a Eva nunca mandava foto (caso real: Jean Carlos
    // Gattis, LEAD-100, 25/08/2026 — carro certo, mas sem foto). Agora é ao
    // contrário: exige que TODAS as palavras do NOSSO cadastro (que é
    // sempre curto, marca + modelo) apareçam dentro do texto do lead —
    // continua rejeitando "Volvo XC90" pra um estoque com só "Volvo XC60",
    // mas não quebra mais com detalhes extras de versão/motorização.
    // Sem filtro de tamanho mínimo aqui — o nosso cadastro é sempre curto e
    // pode ter tokens de 1-2 caracteres essenciais pra identificar o modelo
    // certo (ex: "XC" e "60" em "Volvo XC 60" — filtrar isso fazia "Volvo
    // XC90" casar errado com "Volvo XC 60", já que só sobrava "volvo").
    const palavrasItem = normalizarTxt(item.b + ' ' + item.m).split(' ').filter(Boolean);
    if (!palavrasItem.length) return;
    const score = palavrasItem.reduce((s, p) => s + (alvo.includes(p) ? 1 : 0), 0);
    if (score === palavrasItem.length && palavrasItem.length > melhorScore) { melhorScore = palavrasItem.length; melhor = item; }
  });
  return melhor;
}
/* Enriquece o lead com dados reais do site (fotos múltiplas + specs), além
   do que já vem do estoque.json. Se a busca no site falhar por qualquer
   motivo, retorna só o que já tinha (marca/modelo/1 foto) — nunca trava a
   conversa por isso. */
/* Acha um veículo do estoque real citado DENTRO de um texto livre (ex: a
   mensagem do cliente) — sem isso, o sistema só teria dados reais do
   veículo original do lead, mesmo quando o cliente muda de assunto pra
   outro veículo no meio da conversa. */
function buscarVeiculoNoTexto(texto) {
  const alvo = normalizarTxt(texto).replace(/\s+/g, '');
  if (!alvo) return null;
  let melhor = null, melhorLen = 0;
  ESTOQUE_RTCAR.forEach((item) => {
    const modelo = normalizarTxt(item.m).replace(/\s+/g, '');
    if (modelo.length >= 3 && alvo.includes(modelo) && modelo.length > melhorLen) { melhor = item; melhorLen = modelo.length; }
  });
  if (melhor) return melhor;
  // Cliente pode citar só a primeira palavra do modelo, sem a variante/trim (ex: "golf" em vez de
  // "Golf GTi", ou "ora"/"208" em vez de "Ora 03 Skin"/"208 Griffe") — sem isso, uma menção real e
  // específica ao veículo não era reconhecida. Mínimo de 3 (não 4) pra cobrir esses dois casos reais.
  // 23/12/2026 (Aline): a 1a palavra so' vale como PALAVRA INTEIRA — antes "golpe" (anuncio
  // de compra: "sem risco de golpe") virava o "Gol" do estoque em todo lead da Milena.
  const palavras = new Set(normalizarTxt(texto).split(' '));
  ESTOQUE_RTCAR.forEach((item) => {
    const primeira = normalizarTxt(item.m).split(' ')[0];
    if (primeira.length >= 3 && palavras.has(primeira) && primeira.length > melhorLen) { melhor = item; melhorLen = primeira.length; }
  });
  return melhor;
}
/* 23/12/2026 (Aline): carro que o CLIENTE quer vender (lead de Compra). Primeiro o estoque;
   se nao achar, uma lista de modelos comuns (o carro do cliente quase nunca esta no nosso
   estoque). So' palavra inteira, nunca o texto do anuncio. Grava "(carro do cliente)". */
const MODELOS_COMUNS = [['Chevrolet','Onix'],['Chevrolet','Prisma'],['Chevrolet','Celta'],['Chevrolet','Corsa'],['Chevrolet','Cruze'],['Chevrolet','Tracker'],['Chevrolet','Spin'],['Chevrolet','S10'],['Chevrolet','Montana'],['Chevrolet','Cobalt'],['Chevrolet','Agile'],['Volkswagen','Gol'],['Volkswagen','Voyage'],['Volkswagen','Fox'],['Volkswagen','Polo'],['Volkswagen','Virtus'],['Volkswagen','Saveiro'],['Volkswagen','Up'],['Volkswagen','T-Cross'],['Volkswagen','Nivus'],['Volkswagen','Jetta'],['Volkswagen','Golf'],['Volkswagen','Amarok'],['Volkswagen','Tiguan'],['Fiat','Uno'],['Fiat','Palio'],['Fiat','Siena'],['Fiat','Strada'],['Fiat','Toro'],['Fiat','Mobi'],['Fiat','Argo'],['Fiat','Cronos'],['Fiat','Pulse'],['Fiat','Fastback'],['Fiat','Fiorino'],['Ford','Ka'],['Ford','Fiesta'],['Ford','Focus'],['Ford','EcoSport'],['Ford','Ranger'],['Ford','Territory'],['Ford','Bronco'],['Toyota','Corolla'],['Toyota','Etios'],['Toyota','Yaris'],['Toyota','Hilux'],['Toyota','SW4'],['Toyota','RAV4'],['Honda','Civic'],['Honda','City'],['Honda','Fit'],['Honda','HR-V'],['Honda','WR-V'],['Honda','CR-V'],['Hyundai','HB20'],['Hyundai','HB20S'],['Hyundai','Creta'],['Hyundai','Tucson'],['Hyundai','ix35'],['Renault','Sandero'],['Renault','Logan'],['Renault','Kwid'],['Renault','Duster'],['Renault','Captur'],['Renault','Oroch'],['Nissan','March'],['Nissan','Versa'],['Nissan','Kicks'],['Nissan','Frontier'],['Jeep','Renegade'],['Jeep','Compass'],['Jeep','Commander'],['Peugeot','208'],['Peugeot','2008'],['Peugeot','3008'],['Citroen','C3'],['Citroen','C4'],['Mitsubishi','L200'],['Mitsubishi','Pajero'],['Mitsubishi','ASX'],['Kia','Sportage'],['Kia','Cerato'],['Kia','Picanto'],['BYD','Dolphin'],['BYD','Song'],['GWM','Haval'],['Caoa Chery','Tiggo']];
function buscarCarroDoCliente(texto) {
  if (!texto) return null;
  const e = buscarVeiculoNoTexto(texto);
  if (e) return e;
  const palavras = new Set(normalizarTxt(texto).split(' '));
  let melhor = null;
  for (const [b, m] of MODELOS_COMUNS) { const k = normalizarTxt(m).replace(/ /g, ''); const k2 = normalizarTxt(m); if ((palavras.has(k) || palavras.has(k2) || (k2.includes(' ') && normalizarTxt(texto).includes(k2))) && (!melhor || m.length > melhor.m.length)) melhor = { b, m }; }
  return melhor;
}

/* Acha o veículo do assunto atual olhando a mensagem mais recente primeiro e,
   se ela não citar nenhum (ex: "sim", "manda foto", "me conta mais"), volta
   no histórico até achar a última vez que o cliente citou um veículo — sem
   isso, o assunto "esquecia" o veículo assim que o cliente parava de repetir
   o nome dele a cada mensagem, e a busca caía de volta pro veículo original
   do lead no meio da conversa (incidente real: cliente pediu fotos do GWM
   Ora, mas como a mensagem "Sim" não citava o nome, vieram fotos do BYD Song
   Plus — o veículo original — em vez do Ora). */
function buscarVeiculoNoHistorico(mensagemAtual, conversa) {
  if (mensagemAtual) {
    const item = buscarVeiculoNoTexto(mensagemAtual);
    if (item) return item;
  }
  for (let i = conversa.length - 1; i >= 0; i--) {
    if (conversa[i].role !== 'user') continue;
    const item = buscarVeiculoNoTexto(conversa[i].texto);
    if (item) return item;
  }
  return null;
}
async function buscarDadosCompletos(lead, mensagemAtual, conversa = []) {
  const item = buscarVeiculoNoHistorico(mensagemAtual, conversa) || buscarVeiculoEstoque(lead.veiculo);
  if (!item) return null;
  // Item do estoque do sistema ja vem com fotos e ficha - so' o formato antigo (site do Autoconf) precisa abrir a pagina.
  if (item.fonte === 'sistema') return { ...item, fotos: item.fotos?.length ? item.fotos : (item.foto ? [item.foto] : []) };
  const reais = await buscarDadosReais(item.pagina);
  return { ...item, ...reais, fotos: reais?.fotos?.length ? reais.fotos : (item.foto ? [item.foto] : []) };
}

function hoje() {
  const d = new Date();
  return `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}/${d.getFullYear()}`;
}
// Igual a hoje(), mas com horário — usado só no "dt" de cada evento do
// historico (a pedido do Rubens, 21/08/2026, pra dar pra ver o horário exato
// de cada etapa no painel de acompanhamento, não só o dia).
function agoraDt() {
  const d = new Date();
  return `${hoje()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}
/* Sempre usar só os últimos 8 dígitos como chave pro Map telefone->lead —
   evita depender de o número vir com ou sem o "9" extra do celular
   brasileiro (WhatsApp é inconsistente nisso), mesmo problema já visto e
   corrigido no agente de resgate (Cora) e na demo original da Eloá. */
function chaveTel(tel) {
  return (tel || '').replace(/\D/g, '').slice(-8);
}
function paraJid(tel) {
  const digitos = (tel || '').replace(/\D/g, '');
  if (!digitos) return null;
  const comDDI = digitos.startsWith('55') ? digitos : `55${digitos}`;
  return `${comDDI}@s.whatsapp.net`;
}
/* Numero de celular brasileiro pode estar cadastrado no WhatsApp COM ou SEM
   o "9" extra (o mesmo problema que ja motivou o chaveTel() acima usar só
   os ultimos 8 digitos) — mas cumprimentarLead()/enviarFollowUp() so
   testavam UMA variacao no sock.onWhatsApp(), e se o numero real estivesse
   registrado na outra, a Eva concluia "nao existe no WhatsApp" e nunca
   mais tentava (marcava NUMERO_INVALIDO pra sempre). Incidente real:
   Aline confirmou por telefone que o numero da "Champion Exports" e' de
   uma pessoa de verdade, interessada no carro (20/09/2026). Retorna os
   candidatos de JID a testar, do mais provavel (o numero como veio) pro
   alternativo (com/sem o 9).
*/
function candidatosJid(tel) {
  const digitos = (tel || '').replace(/\D/g, '');
  if (!digitos) return [];
  const semDDI = digitos.startsWith('55') && digitos.length > 11 ? digitos.slice(2) : digitos;
  // DDD são sempre os 2 primeiros dígitos e o resto é o número local (8 ou 9 dígitos). Antes
  // (slice(0,-8)/slice(-9)) o DDD saía com 3 dígitos num número de 11 e a variação "com/sem o 9"
  // nunca era testada de verdade (achado em 10/10/2026, testando o cadastro do Victor).
  const ddd = semDDI.slice(0, 2);
  const numero = semDDI.slice(2);
  const candidatos = [];
  if (numero.length === 9) {
    candidatos.push(`55${ddd}${numero}`); // como veio, com o 9
    candidatos.push(`55${ddd}${numero.slice(1)}`); // variacao sem o 9
  } else if (numero.length === 8) {
    candidatos.push(`55${ddd}${numero}`); // como veio, sem o 9
    candidatos.push(`55${ddd}9${numero}`); // variacao com o 9
  } else {
    candidatos.push(`55${ddd}${numero}`);
  }
  return [...new Set(candidatos)].map((n) => `${n}@s.whatsapp.net`);
}
/* Testa cada candidato no WhatsApp de verdade (sock.onWhatsApp) e devolve o
   primeiro JID que existir de fato, ou null se NENHUMA das variacoes existe
   — so' nesse caso e' seguro concluir NUMERO_INVALIDO. */
async function resolverJidValido(tel) {
  for (const jid of candidatosJid(tel)) {
    try {
      const check = await sock.onWhatsApp(jid.split('@')[0]);
      if (check?.[0]?.exists) return check[0].jid;
    } catch (e) {
      console.error(`Erro ao validar candidato ${jid}:`, e.message);
    }
  }
  return null;
}
// Mesmo formato de retorno do sock.onWhatsApp ([{exists, jid}] ou []), mas testando as
// variações com/sem o 9 — pros avisos aos vendedores, que antes testavam uma forma só.
async function consultarWhatsAppVendedor(numeroCru) {
  const jid = await resolverJidValido(numeroCru);
  return jid ? [{ exists: true, jid }] : [];
}

/* Checkpoint persistido em disco pra nunca mais varrer o backlog inteiro de
   leads antigos "I.A." — incidente real em 07/08/2026: sem isso, a Eloá
   cumprimentou 36 leads reais e antigos na primeira vez que conectou com um
   número de WhatsApp válido. Na primeira execução (arquivo não existe), o
   checkpoint começa em "agora", então nada anterior a isso é processado. */
const CHECKPOINT_PATH = path.join(__dirname, 'ultimo-check.json');
const MAX_SAUDACOES_POR_CICLO = 3; // trava extra: nunca mandar mais que isso de uma vez

function lerCheckpoint() {
  try { return JSON.parse(fs.readFileSync(CHECKPOINT_PATH, 'utf8')).ultimoCheck; } catch { return null; }
}
function salvarCheckpoint(iso) {
  fs.writeFileSync(CHECKPOINT_PATH, JSON.stringify({ ultimoCheck: iso }));
}
let checkpoint = lerCheckpoint();
if (!checkpoint) {
  checkpoint = new Date().toISOString();
  salvarCheckpoint(checkpoint);
  console.log(`Primeira execução — checkpoint iniciado em ${checkpoint}. Leads criados antes disso não serão cumprimentados.`);
}

async function getLeadsNovos() {
  const leads = await fbList('leads');
  return leads
    .filter((l) => l.st === 'ia' && !l.eloaEnviadoEm && l.clienteTel && l.origem !== 'Teste' && l._criadoEm && l._criadoEm > checkpoint)
    .sort((a, b) => a._criadoEm.localeCompare(b._criadoEm))
    .slice(0, MAX_SAUDACOES_POR_CICLO);
}

/* Reprocessa, fora do checkpoint normal, os leads que ficaram marcados
   NUMERO_INVALIDO pelo bug do onWhatsApp() durante a instabilidade de conexão
   de 17/09/2026 (reason 440 em loop fazendo o check responder errado pra
   números válidos). Fica independente de getLeadsNovos
   pra não mexer no avanço do checkpoint — cumprimentarLead decide de novo se
   o número é válido ou não, agora só marcando inválido de verdade com a
   conexão estável (ver CONEXAO_ESTAVEL_MS). Só filtra 'NUMERO_INVALIDO' (não
   o '_CONFIRMADO'): cumprimentarLead(lead, {reconfirmando:true}) grava um
   marcador terminal diferente quando reconfirma que é inválido de verdade —
   sem isso, um número realmente ruim ficava sendo pego pra sempre pelo
   .slice(0, MAX_SAUDACOES_POR_CICLO) e os outros da fila nunca eram
   tentados (achado em 21/09/2026: o total parado não baixava do lugar). */
async function getLeadsInvalidosParaRetentar() {
  const leads = await fbList('leads');
  return leads
    .filter((l) => l.st === 'ia' && l.eloaEnviadoEm === 'NUMERO_INVALIDO' && l.clienteTel && l.origem !== 'Teste')
    .slice(0, MAX_SAUDACOES_POR_CICLO);
}

let sock = null;
let conectadoDesde = 0;
const telParaLeadId = new Map();
/* Reason 440 (conflito de sessão) ficou entrando em loop de reconecta-e-cai
   de novo em segundos (17/09/2026) — nesses momentos o onWhatsApp() responde
   "não existe" pra números que têm WhatsApp de verdade (um lead real foi marcado NUMERO_INVALIDO por engano e o Rubens confirmou por print que o número tinha WhatsApp). Por isso só confiamos numa resposta negativa
   do onWhatsApp pra marcar permanente quando a conexão já está estável há um
   tempo mínimo; do contrário tratamos como o catch (manda mesmo assim). */
const CONEXAO_ESTAVEL_MS = 15000;

/* Reconstroi o mapa telefone->lead a partir do Firestore ao iniciar, pra
   sobreviver a reinicios do processo (o Map em memoria some ao reiniciar) —
   mesmo problema já visto e corrigido no agente de resgate (Cora). */
async function reconstruirTelParaLeadId() {
  const leads = await fbList('leads');
  leads
    .filter((l) => l.st === 'ia' && l.eloaEnviadoEm && l.eloaEnviadoEm !== 'NUMERO_INVALIDO' && l.eloaEnviadoEm !== 'NUMERO_INVALIDO_CONFIRMADO' && l.clienteTel)
    .forEach((l) => {
      const chave = chaveTel(l.clienteTel);
      if (chave) telParaLeadId.set(chave, l.id);
    });
}

/* Envia cada mensagem como bolha separada (texto ou nota de voz, conforme
   MODO_VOZ), com uma pequena pausa entre elas pra imitar cadência humana, e
   mostrando "digitando..."/"gravando áudio..." de verdade enquanto gera.
   `aindaValido()` (opcional) é checado antes de cada bolha — se retornar
   false (o cliente já mandou mensagem nova nesse meio-tempo), interrompe o
   envio das bolhas restantes em vez de terminar de mandar uma resposta que
   já ficou velha. Retorna true se completou, false se foi cancelado no meio. */
async function enviarMensagens(jid, mensagens, aindaValido = () => true) {
  for (let i = 0; i < mensagens.length; i++) {
    if (!aindaValido()) return false;
    if (i > 0) await new Promise((r) => setTimeout(r, 900 + Math.random() * 600));
    if (MODO_VOZ) {
      try {
        await sock.sendPresenceUpdate('recording', jid);
        const audio = await gerarNotaDeVoz(mensagens[i]);
        if (!aindaValido()) return false; // já era antiga quando a voz ficou pronta
        await sock.sendMessage(jid, { audio, mimetype: 'audio/ogg; codecs=opus', ptt: true });
        continue;
      } catch (e) {
        console.error('Nota de voz falhou, mandando texto:', e.message);
      }
    }
    await sock.sendPresenceUpdate('composing', jid);
    await new Promise((r) => setTimeout(r, 500 + Math.random() * 700));
    if (!aindaValido()) return false;
    await sock.sendMessage(jid, { text: mensagens[i] });
  }
  return true;
}

/* Segunda barreira, além da instrução em persona.md: se a resposta da IA
   mesmo assim citar preço/financiamento, ela é substituída e o lead é
   forçado a encaminhar pro consultor — preço é sensível demais pra confiar
   só no comportamento do modelo. */
function garantirSemPreco(mensagens) {
  if (!mensagens.some((m) => PADRAO_PRECO.test(m))) return { mensagens, forcarEncaminhar: false };
  console.warn(`⚠️ Resposta da IA continha preço/financiamento — bloqueada e encaminhada. Texto original: ${JSON.stringify(mensagens)}`);
  return {
    mensagens: ['Isso eu prefiro confirmar certinho com um consultor — já vou te conectar com alguém.'],
    forcarEncaminhar: true,
  };
}

const MAX_FOTOS_ENVIADAS = 3;

/* Manda até 3 fotos reais do veículo (buscadas do site, com fallback pra 1
   foto do estoque.json se a busca falhar) — a primeira com legenda com
   specs reais (ano, km, câmbio, cor), nunca com preço. */
async function enviarFotoVeiculo(jid, dados) {
  if (!dados?.fotos?.length) {
    console.log(`(enviarFotos pedido, mas nenhuma foto encontrada)`);
    return;
  }
  const specs = [dados.cor, dados.ano, dados.km ? `${dados.km} km` : null, dados.cambio, dados.potencia ? `${dados.potencia}cv` : null].filter(Boolean).join(' · ');
  const legenda = `${dados.b} ${dados.m}${specs ? ' — ' + specs : ''}`;
  const fotos = dados.fotos.slice(0, MAX_FOTOS_ENVIADAS);
  for (let i = 0; i < fotos.length; i++) {
    await sock.sendMessage(jid, i === 0 ? { image: { url: fotos[i] }, caption: legenda } : { image: { url: fotos[i] } });
    if (i < fotos.length - 1) await new Promise((r) => setTimeout(r, 1000));
  }
}

/* Retorna true se o lead ficou "resolvido" (cumprimentado OU descartado por
   motivo permanente, ex.: número inválido) e false se falhou por motivo
   transitório (deve ser tentado de novo no próximo ciclo). cicloPoll usa
   esse retorno pra decidir até onde pode avançar o checkpoint. */
async function cumprimentarLead(lead, opts = {}) {
  const jidTentativa = paraJid(lead.clienteTel);
  if (!jidTentativa) return true; // telefone sem dígitos: não adianta tentar de novo
  let jid = jidTentativa;
  try {
    const jidValido = await resolverJidValido(lead.clienteTel);
    if (jidValido) jid = jidValido;
    else if (conectadoDesde && Date.now() - conectadoDesde >= CONEXAO_ESTAVEL_MS) {
      /* Só conclui "inválido" com a conexão estável há CONEXAO_ESTAVEL_MS —
         resolverJidValido engole os erros de cada candidato e devolve null,
         então com a conexão caindo (Motivo 440) um número válido parecia
         inexistente. Na re-checagem (opts.reconfirmando) usa uma flag terminal
         diferente: sem isso, um número realmente sem WhatsApp ficava sendo
         sorteado de novo a cada ciclo pelo getLeadsInvalidosParaRetentar
         (sempre os mesmos 3 primeiros da lista) e os outros nunca eram
         tentados (achado em 21/09/2026). */
      console.log(`⚠️ Número de ${lead.clienteNome} (${lead.clienteTel}) não encontrado no WhatsApp (testadas as variações com/sem o 9) — pulando.`);
      await fbUpdate('leads', lead.id, { eloaEnviadoEm: opts.reconfirmando ? 'NUMERO_INVALIDO_CONFIRMADO' : 'NUMERO_INVALIDO' });
      return true;
    } else {
      console.warn(`Número de ${lead.clienteNome} (${lead.clienteTel}) veio "não encontrado" com conexão instável — tentando mesmo assim em vez de marcar inválido.`);
    }
  } catch (e) {
    console.error('Erro ao validar número, tentando mesmo assim:', e.message);
  }

  const dadosVeiculo = await buscarDadosCompletos(lead);

  let resultado;
  try {
    resultado = await gerarResposta(
      { ...lead, _primeiroContato: true, _dadosVeiculo: dadosVeiculo, _madrugada: ehMadrugada() ? quandoConsultorChama() : '' },
      [],
      '(sem mensagem do cliente ainda — inicie o primeiro contato, conduzindo para o agendamento de visita)',
    );
  } catch (e) {
    console.error(`Erro ao gerar saudação por IA para ${lead.clienteNome}:`, e.message);
    return false; // não manda nada fixo — melhor tentar de novo no próximo ciclo do que mandar mensagem genérica
  }

  const { mensagens } = garantirSemPreco(resultado.mensagens);

  try {
    await enviarMensagens(jid, mensagens);
    let fotosEnviadas = false;
    if (resultado.enviarFotos) {
      await new Promise((r) => setTimeout(r, 1200));
      await enviarFotoVeiculo(jid, dadosVeiculo);
      fotosEnviadas = true;
    }

    telParaLeadId.set(chaveTel(jid.split('@')[0]), lead.id);
    telParaLeadId.set(chaveTel(lead.clienteTel), lead.id);

    const respostaCompleta = mensagens.join(' ');
    const conversaEloa = [{ role: 'model', texto: respostaCompleta }];
    const historico = [...(lead.historico || []), { dt: agoraDt(), icone: 'purple', acao: '🤖 Primeiro contato (Eva)', obs: respostaCompleta, by: 'Eva' }];
    const agoraISO = new Date().toISOString();
    await fbUpdate('leads', lead.id, { eloaEnviadoEm: agoraISO, ultimaMensagemEm: agoraISO, followUpStep: 0, conversaEloa, historico });
    console.log(`✅ Eloá cumprimentou ${lead.clienteNome} (${lead.id}).`);

    // MVP temporário — ver comentário de MODO_SIMPLES_ATIVO no topo do arquivo.
    if (MODO_SIMPLES_ATIVO && fotosEnviadas) {
      await encaminharParaConsultor(
        { ...lead, conversaEloa, historico },
        'Modo simplificado ativo — encaminha direto pro vendedor assim que manda a foto do veículo, sem continuar a conversa.',
      );
    }
    return true;
  } catch (e) {
    console.error(`Erro ao cumprimentar ${lead.clienteNome}:`, e.message);
    return false;
  }
}

/* 24/08/2026, a pedido do Rubens: quando o cliente já resolveu sozinho
   (comprou em outro lugar, ou não tem mais interesse) na própria primeira
   resposta, o lead vai direto pra coluna "Perdidos" do CRM — não faz
   sentido tratar como um encaminhamento novo pro vendedor, nem gerar
   notificação de "lead novo" pra um caso já encerrado. */
async function marcarComoPerdido(lead, motivoPerda) {
  const historico = [...(lead.historico || []), { dt: agoraDt(), icone: 'red', acao: '❌ Perdido (Eva)', obs: motivoPerda, by: 'Eva' }];
  await fbUpdate('leads', lead.id, { st: 'perdido', motivoPerda, historico });
  console.log(`❌ Lead ${lead.id} movido de "I.A." para "Perdido" — ${motivoPerda}`);
}

/* 25/08/2026, a pedido do Rubens: além de tentar preencher campos como
   "veículo" a partir da conversa, manda a conversa inteira até aqui junto
   da notificação — "cerca de todos os lados": mesmo se algum dado não foi
   identificado/propagado corretamente, o vendedor consegue ler o que o
   cliente já disse antes de puxar assunto, sem repetir pergunta. */
function formatarConversaResumo(conversaEloa) {
  if (!conversaEloa || !conversaEloa.length) return '';
  const linhas = conversaEloa.map((m) => `${m.role === 'model' ? 'Eva' : 'Cliente'}: ${m.texto}`);
  return `\n\n📝 Conversa até aqui:\n${linhas.join('\n')}`;
}

async function encaminharParaConsultor(lead, motivoResumo) {
  if (!lead.captador) {
    // Lead ainda não passou pelo rodízio (cliente "não qualificado" até este
    // momento) — sorteia agora, na hora do encaminhamento de verdade.
    lead = { ...lead, captador: await vendedorParaLead(lead) };
  }
  const historico = [...(lead.historico || []), { dt: agoraDt(), icone: 'green', acao: '✅ Encaminhado para esteira (Eva)', obs: motivoResumo, by: 'Eva' }];
  await fbUpdate('leads', lead.id, { st: 'atendimento', atendimento_at: new Date().toISOString(), historico, captador: lead.captador });
  console.log(`✅ Lead ${lead.id} movido de "I.A." para "Atendimento" — vendedor ${lead.captador} — ${motivoResumo}`);

  // Encaminha pro vendedor da vez (lead.captador, atribuído pelo rodízio no
  // Autoconf ou na tela manual do CRM). Resolve o JID de verdade via
  // onWhatsApp — mesma validação que cumprimentarLead já faz — em vez de
  // mandar direto pro JID construído a partir do número puro: mandar sem
  // validar pode "funcionar" sem erro e mesmo assim não entregar nada, se
  // esse número tiver variação do "9" (comum em número brasileiro antigo)
  // (incidente real: notificação pro Janderson não chegou, 18/08/2026).
  // Se o vendedor não tiver WhatsApp cadastrado, ou o número não existir no
  // WhatsApp, cai de volta pro Rubens — nunca deixa um lead sem ninguém avisado.
  const numeroVendedorCru = WHATSAPP_VENDEDORES[lead.captador];
  let vendedorJid = null;
  if (numeroVendedorCru) {
    try {
      const check = await consultarWhatsAppVendedor(numeroVendedorCru);
      if (check?.[0]?.exists) vendedorJid = check[0].jid;
      else console.error(`Número de ${lead.captador} (${numeroVendedorCru}) não encontrado no WhatsApp — encaminhando pro Rubens.`);
    } catch (e) {
      console.error(`Erro ao validar número de ${lead.captador}, encaminhando pro Rubens:`, e.message);
    }
  }

  const destino = vendedorJid || NOTIFICACAO_PESSOAL;
  const texto = (vendedorJid
    ? `🔔 Novo atendimento pra você! A Eva encaminhou ${lead.clienteNome || lead.id} pra você assumir.\nOrigem: ${lead.origem || '-'}\nMotivo: ${motivoResumo}\nVeículo: ${lead.veiculo || '-'}\nTelefone do cliente: ${lead.clienteTel || '-'}`
    : `🔔 A Eva encaminhou ${lead.clienteNome || lead.id} pra atendimento humano (vendedor "${lead.captador || 'não definido'}" sem WhatsApp válido cadastrado — confira o número dele).\nOrigem: ${lead.origem || '-'}\nMotivo: ${motivoResumo}\nVeículo: ${lead.veiculo || '-'}`
  ) + formatarConversaResumo(lead.conversaEloa);

  try {
    await sock.sendMessage(destino, { text: texto });
    // Evento separado do "Encaminhado para esteira" acima — aqui é a confirmação
    // real de que o WhatsApp foi enviado (não é confirmação de entrega/leitura,
    // o Baileys não expõe isso de forma confiável, só que o envio não deu erro).
    const historicoNotif = [
      ...historico,
      {
        dt: agoraDt(),
        icone: 'purple',
        acao: vendedorJid ? `📲 Notificação enviada a ${lead.captador}` : '📲 Notificação enviada (fallback pro Rubens)',
        obs: vendedorJid ? '' : `Vendedor "${lead.captador || 'não definido'}" sem WhatsApp válido cadastrado — confira o número dele.`,
        by: 'Eva',
      },
    ];
    await fbUpdate('leads', lead.id, { historico: historicoNotif, notificacaoVendedorEm: new Date().toISOString() });
  } catch (e) {
    console.error(`Erro ao notificar ${vendedorJid ? lead.captador : 'Rubens'} sobre encaminhamento:`, e.message);
  }
}

/* Cancelamento cooperativo por lead: cada mensagem nova do cliente incrementa
   o turno daquele lead. Se uma resposta ainda em andamento (gerando texto ou
   voz) descobrir que o turno mudou, ela para de mandar bolhas/fotos em vez
   de terminar uma resposta que já ficou desatualizada. Não cancela a
   requisição de rede já em voo (o fetch do Gemini/TTS que já começou
   continua até terminar, só o resultado é descartado). */
const turnoPorLead = new Map();

/* 25/08/2026: se o cliente manda duas mensagens quase juntas (comum —
   "Boa tarde" e, segundos depois, "Desculpa a demora"), duas chamadas de
   responderComIA rodavam em paralelo pro mesmo lead. A primeira salva a
   conversa e SÓ DEPOIS muda o status pra "atendimento" (duas escritas
   separadas no Firestore) — nesse intervalo entre as duas escritas, a
   segunda chamada podia ler "st ainda é ia" + "conversa já tem resposta do
   cliente" e cair no fluxo completo de IA, voltando a negociar (incidente
   real: Adeliria, LEAD-087, 24/08/2026). Serializa por lead — a segunda
   mensagem só começa a ser processada depois que a primeira terminou
   completamente (todas as escritas já aconteceram). */
const filaPorLead = new Map();
function processarMensagemSequencial(leadId, tarefa) {
  const anterior = filaPorLead.get(leadId) || Promise.resolve();
  const atual = anterior.then(tarefa, tarefa);
  filaPorLead.set(leadId, atual.catch(() => {})); // erro numa mensagem nao pode travar a fila das proximas
  return atual;
}

/* 21/12/2026 (Aline): canal de aquisicao a partir de texto livre do cliente
   ("vi no insta", "pelo google", "na olx"...). So' devolve canais que ja existem
   no CRM; o que nao reconhecer fica como esta. */
function canalDoTexto(t) {
  const s = String(t || '');
  if (/instagram|\binsta\b/i.test(s)) return 'Instagram';
  if (/facebook|\bface\b|\bfb\b/i.test(s)) return 'Facebook';
  if (/olx\.com|\bolx\b/i.test(s)) return 'OLX';
  if (/mercado ?livre|\bmlb-?\d/i.test(s)) return 'Mercado Livre';
  if (/webmotors/i.test(s)) return 'WebMotors';
  if (/na ?pista/i.test(s)) return 'Na Pista';
  if (/icarros/i.test(s)) return 'iCarros';
  if (/mobiauto/i.test(s)) return 'Mobiauto';
  if (/litoral ?car/i.test(s)) return 'Litoral Car';
  if (/google|\bsite\b|internet/i.test(s)) return 'Google + Site';
  if (/indica[cç][aã]o|indicou|amig[oa]|conhecid[oa]/i.test(s)) return 'Indicação';
  if (/passei (a[ií] )?na frente|passando na frente|vi a loja/i.test(s)) return 'Passante';
  return '';
}

/* 21/12/2026 (Aline): o lead que chamou direto ja foi pro vendedor, mas a Eva
   perguntou o carro e onde viu a RT Car. Quando o cliente responde, grava no
   lead (so' se o canal ainda for "Telefone" / o carro estiver vazio) e avisa o
   vendedor com a resposta. Nao responde nada ao cliente — o vendedor segue. */
async function preencherCanalECarro(lead, mensagemCliente) {
  if (!lead.contatoEntrante) return;
  const upd = {};
  if (lead.origem === 'Telefone') { const c = canalDoTexto(mensagemCliente); if (c) upd.origem = c; }
  if (!lead.veiculo) { const compra = lead.origem === 'Compra'; const v = compra ? buscarCarroDoCliente(mensagemCliente) : buscarVeiculoNoTexto(mensagemCliente); if (v?.m) upd.veiculo = [v.b, v.m].filter(Boolean).join(' ') + (compra ? ' (carro do cliente)' : ''); }
  if (!Object.keys(upd).length) return;
  const partes = [upd.origem ? `canal ${upd.origem}` : '', upd.veiculo ? `carro ${upd.veiculo}` : ''].filter(Boolean).join(' e ');
  upd.historico = [...(lead.historico || []), { dt: agoraDt(), icone: 'gold', acao: '📝 Eva anotou ' + partes, obs: `Cliente: "${String(mensagemCliente).slice(0, 300)}"`, by: 'Eva' }];
  await fbUpdate('leads', lead.id, upd);
  leadsCache.dados = null;
  console.log(`📝 ${lead.id}: ${partes} (resposta do cliente).`);
  const jv = lead.captador && WHATSAPP_VENDEDORES[lead.captador];
  if (jv && sock) {
    try { await sock.sendMessage(jv, { text: `📝 ${lead.clienteNome || lead.id} (${lead.id}) respondeu à Eva: "${String(mensagemCliente).slice(0, 300)}"${upd.veiculo ? `\nCarro: ${upd.veiculo}` : ''}${upd.origem ? `\nViu a RT Car em: ${upd.origem}` : ''}` }); } catch (e) { console.error(`Aviso ao vendedor (${lead.id}):`, e.message); }
  }
}

async function responderComIA(jid, leadId, mensagemCliente, meuTurno) {
  const leads = await fbList('leads');
  const lead = leads.find((l) => l.id === leadId);
  if (lead && lead.st === 'atendimento') { await preencherCanalECarro(lead, mensagemCliente); return; }
  if (!lead || lead.st !== 'ia') return; // já não está mais em I.A. (evita reprocessar)

  const aindaValido = () => turnoPorLead.get(leadId) === meuTurno;

  const conversa = lead.conversaEloa || [];
  // 22/08/2026: antes checava "conversa.length === 1" (só a saudação existia
  // antes desta troca) - mas isso só cobria quem responde ANTES de qualquer
  // follow-up. Um cliente que só responde depois de 1+ follow-ups (a
  // conversa já tinha mais de 1 mensagem, todas da Eva) escapava do modo
  // simplificado e caía no fluxo completo de IA, voltando a "negociar"
  // como vendedora (caso real: Cláudio/Mateus perguntando por Porsche 911,
  // 22/08/2026). Checar se NENHUMA mensagem anterior é do cliente cobre os
  // dois casos.
  const primeiraRespostaDoCliente = !conversa.some((m) => m.role === 'user');
  const dadosVeiculo = await buscarDadosCompletos(lead, mensagemCliente, conversa);

  /* MVP temporário (18/08/2026, ajustado 19/08/2026 a pedido da Aline): na
     primeira resposta do cliente, a Eva NÃO gera mais uma resposta completa
     via IA — isso fazia ela "trabalhar de vendedora" (comparar modelos,
     perguntar preferência, etc.) mesmo já estando prestes a transferir, o
     oposto do objetivo do modo simplificado (incidente real: Mislene,
     LEAD-009, 19/08/2026 — a Eva comparou Creta x HR-V e perguntou qual ela
     preferia antes de encaminhar). Em vez disso: manda uma mensagem curta e
     neutra, a foto do veículo se já der pra identificar, e já transfere. O
     fluxo completo do persona.md (gerarResposta) continua intacto logo
     abaixo pra quando quisermos reativar — só mudar MODO_SIMPLES_ATIVO pra
     false. */
  if (MODO_SIMPLES_ATIVO && primeiraRespostaDoCliente) {
    const primeiroNome = (lead.clienteNome || '').trim().split(' ')[0];

    // 24/08/2026, a pedido do Rubens: antes de decidir a mensagem fixa,
    // classifica (só um rótulo, sem texto livre — ver classificarPrimeiraResposta)
    // se o cliente já resolveu sozinho, pra não transferir isso pro vendedor
    // como se fosse lead novo.
    const rotulo = await classificarPrimeiraResposta(mensagemCliente);
    // 29/11/2026 (Aline): quem simulou financiamento nunca vira Perdido pela Eva - vai pro vendedor avaliar
    const protegidoSimulacao = simulouFinanciamento(lead) && (rotulo === 'perdido_comprou' || rotulo === 'perdido_sem_interesse');
    const ehPerdido = !protegidoSimulacao && (rotulo === 'perdido_comprou' || rotulo === 'perdido_sem_interesse');
    const madrugada = ehMadrugada();

    // 26/08/2026, a pedido do Rubens: a Eva já sabe, antes de mandar a
    // mensagem, se vai conseguir mandar foto (dadosVeiculo já foi calculado
    // acima) — então a mensagem de transferência já pode citar isso, em vez
    // de ficar genérica mesmo quando a foto está sendo mandada.
    const vaiMandarFoto = !ehPerdido && !!dadosVeiculo?.fotos?.length;
    const quando = quandoConsultorChama();
    const mensagensBase = protegidoSimulacao
      ? [`Sem problema${primeiroNome ? ', ' + primeiroNome : ''}! Vou deixar um consultor da nossa equipe à disposição, caso você queira ver as condições da sua simulação com calma 😊`]
      : ehPerdido
      ? rotulo === 'perdido_comprou'
        ? [`Que ótima notícia${primeiroNome ? ', ' + primeiroNome : ''}! Parabéns pela compra 😊 Obrigada por avisar — qualquer coisa que precisar no futuro, é só chamar!`]
        : [`Sem problema${primeiroNome ? ', ' + primeiroNome : ''}! Fico à disposição se mudar de ideia ou se surgir interesse mais pra frente 😊`]
      : madrugada
        ? (vaiMandarFoto
          ? [`Certo${primeiroNome ? ', ' + primeiroNome : ''}! Vou te mandar as fotos agora 😊 Como estou respondendo de madrugada, já deixei tudo anotado e um consultor da nossa equipe te chama ${quando}, com todos os detalhes.`]
          : [`Entendi${primeiroNome ? ', ' + primeiroNome : ''}! Como estou respondendo de madrugada, já deixei tudo anotado e um consultor da nossa equipe te chama ${quando}, com todos os detalhes 😊`])
      : vaiMandarFoto
        ? [`Certo${primeiroNome ? ', ' + primeiroNome : ''}! Vou te mandar as fotos agora e já te conectar com um consultor da nossa equipe, que te passa todos os detalhes 😊`]
        : [`Entendi${primeiroNome ? ', ' + primeiroNome : ''}! Vou te conectar agora com um consultor da nossa equipe, que já te passa todos os detalhes 😊`];
    // 21/12/2026 (Aline): cliente que chamou direto e nao disse o carro e/ou de onde
    // veio ganha UMA pergunta no fim (sem atrasar o vendedor: o encaminhamento
    // continua imediato). A resposta e' gravada no lead por preencherCanalECarro.
    const perguntaFaltando = (() => {
      if (!lead.contatoEntrante || conversa.length || ehPerdido || protegidoSimulacao) return '';
      const semCanal = !lead.origem || lead.origem === 'Telefone';
      const semCarro = !lead.veiculo && !dadosVeiculo?.m;
      if (semCanal && semCarro) return 'Pra o consultor já chegar sabendo: qual carro te interessou e onde você viu a RT Car (Instagram, Google, algum site, indicação…)?';
      if (semCarro) return 'Pra o consultor já chegar sabendo: qual carro te interessou?';
      if (semCanal) return 'Ah, e só pra eu anotar: onde você viu a RT Car (Instagram, Google, algum site, indicação…)?';
      return '';
    })();
    // Cliente que chamou primeiro (anúncio/WhatsApp direto) nunca recebeu a saudação da Eva - começa com um olá.
    const mensagens = (lead.contatoEntrante && !conversa.length
      ? [madrugada
        ? `Olá${primeiroNome ? ', ' + primeiroNome : ''}! 😊 Aqui é a Eva, assistente virtual da RT Car. Estou respondendo agora porque você chamou — obrigada pelo contato!`
        : `Olá${primeiroNome ? ', ' + primeiroNome : ''}! 😊 Aqui é a Eva, da RT Car. Obrigada pelo contato!`, ...mensagensBase]
      : mensagensBase).concat(perguntaFaltando ? [perguntaFaltando] : []);

    let completou;
    let fotosEnviadas = false;
    try {
      completou = await enviarMensagens(jid, mensagens, aindaValido);
      if (vaiMandarFoto && completou) {
        await enviarFotoVeiculo(jid, dadosVeiculo);
        fotosEnviadas = true;
      }
    } catch (e) {
      console.error(`Erro ao enviar resposta (modo simples) para ${leadId}:`, e.message);
      return;
    }

    if (!completou) { console.log(`[cancelado] lead ${leadId}: parou de mandar a resposta (modo simples) a "${mensagemCliente}" no meio — mensagem nova chegou.`); return; }

    const respostaCompleta = mensagens.join(' ');
    const novaConversa = [...conversa, { role: 'user', texto: mensagemCliente }, { role: 'model', texto: respostaCompleta }];
    const historico = [...(lead.historico || []), { dt: agoraDt(), icone: 'blue', acao: '💬 Conversa Eva', obs: `Cliente: "${mensagemCliente}" · Eva: "${respostaCompleta}"`, by: 'Eva' }];

    // 25/08/2026, a pedido do Rubens: se o cliente disse qual veículo quer
    // (nome ou link reconhecido) e o lead ainda não tinha isso registrado,
    // grava agora — sem isso, o campo "veículo" chegava vazio pro vendedor
    // na notificação, e ele perguntava de novo algo que o cliente já tinha
    // respondido pra Eva, gerando uma repetição chata.
    const veiculoIdentificado = dadosVeiculo?.m ? [dadosVeiculo.b, dadosVeiculo.m].filter(Boolean).join(' ') : null;
    const atualizacoesLead = { conversaEloa: novaConversa, historico, ultimaMensagemEm: new Date().toISOString(), followUpStep: 0 };
    if (veiculoIdentificado && !lead.veiculo) atualizacoesLead.veiculo = veiculoIdentificado;
    await fbUpdate('leads', leadId, atualizacoesLead);

    const leadAtualizado = { ...lead, conversaEloa: novaConversa, historico, ...(atualizacoesLead.veiculo ? { veiculo: atualizacoesLead.veiculo } : {}) };
    if (ehPerdido) {
      const motivoPerda = rotulo === 'perdido_comprou' ? 'Comprou em outro lugar' : 'Sem interesse no momento';
      await marcarComoPerdido(leadAtualizado, motivoPerda);
    } else {
      await encaminharParaConsultor(leadAtualizado, protegidoSimulacao
        ? `Cliente SIMULOU FINANCIAMENTO e respondeu "${String(mensagemCliente).slice(0, 120)}" — a Eva não marca como perdido: vendedor avalia e entra em contato.`
        : `Modo simplificado ativo — encaminha assim que o cliente responde qualquer coisa, sem continuar a conversa${fotosEnviadas ? ' (foto do veículo já enviada)' : ''}${madrugada ? ' — madrugada: cliente avisado que o consultor chama ' + quando : ''}.`);
    }
    return;
  }

  let resultado;
  try {
    resultado = await gerarResposta({ ...lead, _dadosVeiculo: dadosVeiculo }, conversa, mensagemCliente);
  } catch (e) {
    console.error(`Erro ao gerar resposta da IA para ${leadId}:`, e.message);
    if (aindaValido()) await encaminharParaConsultor(lead, `A Eva não conseguiu responder por IA (${e.message}) — encaminhado direto pra não deixar o cliente sem retorno.`);
    return;
  }

  if (!aindaValido()) { console.log(`[cancelado] lead ${leadId}: chegou mensagem nova antes da resposta a "${mensagemCliente}" ficar pronta.`); return; }

  const seguro = garantirSemPreco(resultado.mensagens);
  const mensagens = seguro.mensagens;

  let completou;
  let fotosEnviadas = false;
  try {
    completou = await enviarMensagens(jid, mensagens, aindaValido);
    if (completou && resultado.enviarFotos) {
      await enviarFotoVeiculo(jid, dadosVeiculo);
      fotosEnviadas = true;
    }
  } catch (e) {
    console.error(`Erro ao enviar resposta da IA para ${leadId}:`, e.message);
    return;
  }

  if (!completou) { console.log(`[cancelado] lead ${leadId}: parou de mandar a resposta a "${mensagemCliente}" no meio — mensagem nova chegou.`); return; }

  const respostaCompleta = mensagens.join(' ');
  const novaConversa = [...conversa, { role: 'user', texto: mensagemCliente }, { role: 'model', texto: respostaCompleta }];
  const historico = [...(lead.historico || []), { dt: agoraDt(), icone: 'blue', acao: '💬 Conversa Eva', obs: `Cliente: "${mensagemCliente}" · Eva: "${respostaCompleta}"`, by: 'Eva' }];
  // Cliente respondeu de verdade agora — reseta o relógio do follow-up (zera o
  // step, senão ele retomaria do meio da escada da próxima vez que ficar quieto).
  await fbUpdate('leads', leadId, { conversaEloa: novaConversa, historico, ultimaMensagemEm: new Date().toISOString(), followUpStep: 0 });

  let motivoEncaminhar = null;
  if (resultado.encaminharConsultor || seguro.forcarEncaminhar) {
    motivoEncaminhar = 'Assunto exigia consultor humano (preço/financiamento/pedido do cliente) ou conversa já madura.';
  } else if (MODO_SIMPLES_ATIVO && fotosEnviadas) {
    motivoEncaminhar = 'Modo simplificado ativo — encaminha assim que manda a foto do veículo, sem continuar a conversa.';
  }

  if (motivoEncaminhar) {
    const leadAtualizado = { ...lead, conversaEloa: novaConversa, historico };
    await encaminharParaConsultor(leadAtualizado, motivoEncaminhar);
  }
}

/* 20/08/2026 (a pedido da Aline): qualquer lead que fique em "atendimento"
   JÁ COM VENDEDOR DEFINIDO precisa gerar aviso por WhatsApp pra esse
   vendedor — não importa se é um lead de "Compra" (webhook já cria direto
   em atendimento/Milena) ou se foi cadastrado manualmente por alguém direto
   no CRM, escolhendo o vendedor na hora (esses nunca passam pela Eva, então
   sem este ciclo aqui ninguém nunca avisaria o vendedor). Não conflita com
   getLeadsCadastroManualParaNotificar (que trata o caso contrário: lead em
   atendimento SEM vendedor ainda) — os dois filtros são mutuamente
   exclusivos pelo campo captador. */
async function getLeadsParaNotificarVendedor() {
  const leads = await fbList('leads');
  return leads.filter((l) => l.st === 'atendimento' && l.captador && !l.notificacaoVendedorEm && l.clienteTel);
}

async function notificarVendedorAtribuido(lead) {
  const numeroVendedorCru = WHATSAPP_VENDEDORES[lead.captador];
  let vendedorJid = null;
  if (numeroVendedorCru) {
    try {
      const check = await consultarWhatsAppVendedor(numeroVendedorCru);
      if (check?.[0]?.exists) vendedorJid = check[0].jid;
    } catch (e) {
      console.error(`Erro ao validar número de ${lead.captador} pra notificar lead ${lead.id}:`, e.message);
    }
  }
  const destino = vendedorJid || NOTIFICACAO_PESSOAL;
  const primeiraLinhaObs = (lead.obs || '').split('\n')[0];
  const ehCompra = lead.origem === 'Compra';
  const texto = (vendedorJid
    ? (ehCompra
      ? `🔔 Novo lead de COMPRA (avaliação/venda de veículo) pra você!\nCliente: ${lead.clienteNome || lead.id}\nTelefone: ${lead.clienteTel || '-'}${primeiraLinhaObs ? '\n' + primeiraLinhaObs : ''}`
      : `🔔 Novo lead atribuído pra você!\nCliente: ${lead.clienteNome || lead.id}\nOrigem: ${lead.origem || '-'}\nVeículo: ${lead.veiculo || '-'}\nTelefone: ${lead.clienteTel || '-'}${primeiraLinhaObs ? '\n' + primeiraLinhaObs : ''}`)
    : `🔔 Lead (${lead.clienteNome || lead.id}) sem WhatsApp válido cadastrado pro vendedor "${lead.captador || 'não definido'}" — confira o número dele.\nTelefone do cliente: ${lead.clienteTel || '-'}`
  ) + formatarConversaResumo(lead.conversaEloa);

  try {
    await sock.sendMessage(destino, { text: texto });
    const historico = [
      ...(lead.historico || []),
      {
        dt: agoraDt(),
        icone: 'purple',
        acao: vendedorJid ? `📲 Notificação enviada a ${lead.captador}` : '📲 Notificação enviada (fallback pro Rubens)',
        obs: vendedorJid ? '' : `Vendedor "${lead.captador || 'não definido'}" sem WhatsApp válido cadastrado — confira o número dele.`,
        by: 'Eva',
      },
    ];
    await fbUpdate('leads', lead.id, { notificacaoVendedorEm: new Date().toISOString(), historico });
    console.log(`✅ Notificação enviada pra ${lead.captador || 'Rubens'} (${lead.id}).`);
  } catch (e) {
    console.error(`Erro ao notificar ${lead.captador || 'Rubens'} sobre lead ${lead.id}:`, e.message);
  }
}

/* Leads de cadastro manual (Loja/Carteira de clientes/Passante, a pedido do
   Rubens, 21/08/2026): o webhook-autoconf já cria eles direto em
   st:'atendimento', mas sem vendedor definido (não dá pra saber ainda, pelo
   payload do Autoconf, qual vendedor especificamente cadastrou). Em vez de
   ficar sem ninguém avisado, segue a mesma lógica de qualquer outro
   encaminhamento: sorteia pelo rodízio (mesmo atribuirVendedorRodizio usado
   quando o cliente responde à Eva) e notifica por WhatsApp. */
async function getLeadsCadastroManualParaNotificar() {
  const leads = await fbList('leads');
  return leads.filter((l) => l.st === 'atendimento' && !l.captador && !l.notificacaoVendedorEm && l.clienteTel);
}

async function notificarCadastroManual(lead) {
  const captador = await vendedorParaLead(lead);
  const numeroVendedorCru = WHATSAPP_VENDEDORES[captador];
  let vendedorJid = null;
  if (numeroVendedorCru) {
    try {
      const check = await consultarWhatsAppVendedor(numeroVendedorCru);
      if (check?.[0]?.exists) vendedorJid = check[0].jid;
    } catch (e) {
      console.error(`Erro ao validar número de ${captador} pra notificar cadastro manual ${lead.id}:`, e.message);
    }
  }
  const destino = vendedorJid || NOTIFICACAO_PESSOAL;
  const texto = vendedorJid
    ? `🔔 Novo lead (${lead.origem || 'cadastro manual'}) pra você!\nCliente: ${lead.clienteNome || lead.id}\nTelefone: ${lead.clienteTel || '-'}\nVeículo: ${lead.veiculo || '-'}`
    : `🔔 Lead de cadastro manual (${lead.clienteNome || lead.id}) sem WhatsApp válido cadastrado pro vendedor "${captador}" — confira o número dele.\nTelefone do cliente: ${lead.clienteTel || '-'}`;

  try {
    await sock.sendMessage(destino, { text: texto });
    const historico = [
      ...(lead.historico || []),
      { dt: agoraDt(), icone: 'green', acao: `✅ Vendedor sorteado (${captador})`, obs: `Cadastro manual via Autoconf (${lead.origem || '-'}) — sorteado pelo rodízio, mesma lógica do encaminhamento da Eva.`, by: 'Eva' },
      { dt: agoraDt(), icone: 'purple', acao: vendedorJid ? `📲 Notificação enviada a ${captador}` : '📲 Notificação enviada (fallback pro Rubens)', obs: vendedorJid ? '' : `Vendedor "${captador}" sem WhatsApp válido cadastrado — confira o número dele.`, by: 'Eva' },
    ];
    await fbUpdate('leads', lead.id, { captador, notificacaoVendedorEm: new Date().toISOString(), historico });
    console.log(`✅ Notificação de cadastro manual enviada pra ${captador} (${lead.id}).`);
  } catch (e) {
    console.error(`Erro ao notificar ${captador} sobre cadastro manual ${lead.id}:`, e.message);
  }
}

/* Se o webhook-autoconf falhar de verdade (mesmo com a transação atômica
   que agora protege a criação do lead — 22/08/2026), ele grava um registro
   em erros_webhook em vez de deixar o lead sumir silenciosamente. Aqui a
   Eva fica de olho nesses erros e avisa o Rubens por WhatsApp assim que
   encontrar um novo, pra dar pra recuperar manualmente rápido, sem depender
   de alguém notar por acaso dias depois (foi assim que perdemos o Maycon). */
async function getErrosWebhookParaNotificar() {
  const erros = await fbList('erros_webhook');
  return erros.filter((e) => !e.notificadoEm);
}

async function notificarErroWebhook(erro) {
  const nome = (erro.body && erro.body.name) || 'desconhecido';
  const tel = (erro.body && (erro.body.mobile_phone || erro.body.phone)) || 'desconhecido';
  const texto = `⚠️ Falha ao criar um lead vindo do Autoconf!\nCliente: ${nome}\nTelefone: ${tel}\nErro: ${erro.erro}\nVerifique e recupere manualmente se for um lead real.`;
  const docId = (erro._docName || '').split('/').pop();
  try {
    await sock.sendMessage(NOTIFICACAO_PESSOAL, { text: texto });
    if (docId) await fbUpdate('erros_webhook', docId, { notificadoEm: new Date().toISOString() });
    console.log(`⚠️ Notificação de erro do webhook enviada — cliente ${nome}.`);
  } catch (e) {
    console.error('Erro ao notificar falha do webhook:', e.message);
  }
}

/* Mecanismo simples pra mandar um aviso avulso (não automático) pra um
   vendedor, reaproveitando a conexão do WhatsApp que já está ativa — sem
   isso, não tem como mandar mensagem manual sem arriscar derrubar a sessão
   rodando (Baileys não permite duas conexões na mesma pasta ./auth). Usado
   pela primeira vez em 22/08/2026 pra avisar Janderson/Maicon/Milena sobre
   o efeito colateral das notificações de leads antigos. Documentos são
   criados manualmente na coleção mensagens_avulsas: campo "destino" (nome
   do vendedor, chave de WHATSAPP_VENDEDORES) e "texto" (a mensagem). */
async function getMensagensAvulsasParaEnviar() {
  const msgs = await fbList('mensagens_avulsas');
  return msgs.filter((m) => !m.enviadaEm && m.destino && m.texto);
}

async function enviarMensagemAvulsa(msg) {
  const docId = (msg._docName || '').split('/').pop();
  const numeroVendedorCru = WHATSAPP_VENDEDORES[msg.destino];
  if (!numeroVendedorCru) {
    console.error(`Destino desconhecido pra mensagem avulsa: ${msg.destino}`);
    return;
  }
  let jid = numeroVendedorCru;
  try {
    const check = await consultarWhatsAppVendedor(numeroVendedorCru);
    if (check?.[0]?.exists) jid = check[0].jid;
  } catch (e) {
    console.error(`Erro ao validar número de ${msg.destino} pra mensagem avulsa:`, e.message);
  }
  try {
    await sock.sendMessage(jid, { text: msg.texto });
    if (docId) await fbUpdate('mensagens_avulsas', docId, { enviadaEm: new Date().toISOString() });
    console.log(`✅ Mensagem avulsa enviada pra ${msg.destino}.`);
  } catch (e) {
    console.error(`Erro ao enviar mensagem avulsa pra ${msg.destino}:`, e.message);
  }
}

async function cicloPoll() {
  const inicioDoCiclo = new Date().toISOString();
  let novos = [];
  let ultimoOk = null;
  let todosOk = true;
  try {
    const mensagensAvulsas = await getMensagensAvulsasParaEnviar();
    for (const msg of mensagensAvulsas) await enviarMensagemAvulsa(msg);
  } catch (e) {
    console.error('Erro ao enviar mensagens avulsas:', e.message);
  }
  try {
    const errosParaNotificar = await getErrosWebhookParaNotificar();
    for (const erro of errosParaNotificar) await notificarErroWebhook(erro);
  } catch (e) {
    console.error('Erro ao notificar falhas do webhook:', e.message);
  }
  try {
    const parasNotificar = await getLeadsParaNotificarVendedor();
    for (const lead of parasNotificar) await notificarVendedorAtribuido(lead);
  } catch (e) {
    console.error('Erro ao notificar vendedores sobre leads atribuídos:', e.message);
  }
  try {
    const cadastrosManuaisParaNotificar = await getLeadsCadastroManualParaNotificar();
    for (const lead of cadastrosManuaisParaNotificar) await notificarCadastroManual(lead);
  } catch (e) {
    console.error('Erro ao notificar leads de cadastro manual:', e.message);
  }
  try {
    const invalidosParaRetentar = await getLeadsInvalidosParaRetentar();
    if (invalidosParaRetentar.length) console.log(`Reprocessando ${invalidosParaRetentar.length} lead(s) marcado(s) NUMERO_INVALIDO por engano (bug do dia 17/09/2026).`);
    for (const lead of invalidosParaRetentar) await cumprimentarLead(lead, { reconfirmando: true });
  } catch (e) {
    console.error('Erro ao reprocessar leads marcados como número inválido:', e.message);
  }
  try {
    const paraResgatar = await getLeadsParaResgatarSemResposta();
    for (const lead of paraResgatar) await resgatarLeadSemResposta(lead);
  } catch (e) {
    console.error('Erro ao mover leads sem resposta pra Resgate:', e.message);
  }
  try {
    const paraAvisarAline = await getLeadsResgatadosParaAvisarAline();
    for (const lead of paraAvisarAline) await avisarAlineResgateLead(lead);
  } catch (e) {
    console.error('Erro ao avisar a Aline sobre leads resgatados:', e.message);
  }
  try {
    novos = await getLeadsNovos();
    if (novos.length) console.log(`${novos.length} lead(s) novo(s) — cumprimentando (máx. ${MAX_SAUDACOES_POR_CICLO} por ciclo).`);
    for (const lead of novos) {
      const ok = await cumprimentarLead(lead);
      if (ok) {
        ultimoOk = lead;
      } else {
        todosOk = false;
        break; // não pula pros próximos — mantém a ordem e tenta este de novo no próximo ciclo
      }
    }
  } catch (e) {
    console.error('Erro no ciclo de checagem de leads novos:', e.message);
    todosOk = false;
  }
  /* Avança o checkpoint só depois de processar, e só até onde deu pra
     confirmar sucesso. Se algum lead falhou por motivo transitório (ex.:
     erro 529 "overloaded" da IA — incidente real: lead PATRICK, 18/08/2026),
     o checkpoint NÃO pode passar da hora de criação dele, senão getLeadsNovos
     (_criadoEm > checkpoint) nunca mais o encontra e ele fica abandonado pra
     sempre mesmo sem eloaEnviadoEm. Se todos os leads do lote foram
     resolvidos e o lote bateu no limite de MAX_SAUDACOES_POR_CICLO, pode
     haver mais represados atrás — avança só até o último processado (em vez
     de pular pra "agora"). Sem represamento, avança até o início deste ciclo
     normalmente, nunca além de "agora". */
  if (todosOk) {
    checkpoint = novos.length === MAX_SAUDACOES_POR_CICLO ? novos[novos.length - 1]._criadoEm : inicioDoCiclo;
    salvarCheckpoint(checkpoint);
  } else if (ultimoOk) {
    checkpoint = ultimoOk._criadoEm;
    salvarCheckpoint(checkpoint);
  } // se nem o primeiro lead do lote foi resolvido, o checkpoint fica parado onde estava
  setTimeout(cicloPoll, INTERVALO_POLL_MS);
}

/* Acha leads que a Eva já cumprimentou (ou já conversou) mas que o cliente
   parou de responder — a última mensagem da conversa é da Eva, não dele.
   Não mexe em leads onde o cliente respondeu por último (o fluxo normal via
   responderComIA já cuida desses) nem em quem já recebeu os 4 steps. */
async function getLeadsParaFollowUp() {
  if (!podeMandarFollowUpAgora()) return []; // de noite nao manda: espera as 8h
  // 08/12/2026 (Aline): com a loja aberta quem segue e' o vendedor (2h sem
  // resposta -> vendedor liga, ver getLeadsParaResgatarSemResposta). As
  // tentativas da Eva ficam so' pra quando a loja esta' fechada.
  if (lojaAberta()) return [];
  const leads = await fbList('leads');
  const agora = Date.now();
  return leads.filter((l) => {
    if (l.st !== 'ia' || !l.eloaEnviadoEm || l.eloaEnviadoEm === 'NUMERO_INVALIDO' || l.eloaEnviadoEm === 'NUMERO_INVALIDO_CONFIRMADO') return false;
    if (l.origem === 'Teste') return false;
    const conversa = l.conversaEloa || [];
    if (!conversa.length || conversa[conversa.length - 1].role !== 'model') return false;
    const step = l.followUpStep || 0;
    if (step >= FOLLOWUP_STEPS.length) return false;
    const desde = l.ultimaMensagemEm || l.eloaEnviadoEm;
    const horasPassadas = (agora - new Date(desde).getTime()) / 3600000;
    return horasPassadas >= FOLLOWUP_STEPS[step].horas;
  });
}

/* Leads que a Eloá cumprimentou (ou seguiu com follow-up) mas o cliente
   nunca respondeu nada — última mensagem da conversa é da própria Eloá, e já
   se passaram RESGATE_TIMEOUT_HORAS desde o primeiro contato. */
async function getLeadsParaResgatarSemResposta() {
  if (!lojaAberta()) return []; // vendedor so recebe com a loja aberta
  const leads = await fbList('leads');
  const agora = Date.now();
  return leads.filter((l) => {
    if (l.st !== 'ia' || !l.clienteTel || l.origem === 'Teste') return false;
    if (!l.eloaEnviadoEm || l.eloaEnviadoEm === 'NUMERO_INVALIDO' || l.eloaEnviadoEm === 'NUMERO_INVALIDO_CONFIRMADO') return false;
    const conversa = l.conversaEloa || [];
    // 23/12/2026 (Aline, LEAD-2137): cliente mandou texto + audio seguidos, a resposta do texto foi
    // cancelada pela msg nova e o audio nao foi entendido -> a Eva nunca respondeu e o lead ficou
    // 3 dias parado na I.A. (conversa vazia nao entrava aqui). Agora conversa VAZIA tambem vai pro
    // vendedor depois do prazo; so' fica de fora quem esta no meio de uma conversa com a Eva.
    if (conversa.length && conversa[conversa.length - 1].role !== 'model') return false;
    // 08/12/2026 (Aline): 2h sem resposta desde a ultima mensagem da Eva, com
    // a loja aberta -> vendedor no MESMO dia (antes: 3 tentativas ao longo de
    // ~8h e vendedor so' no dia seguinte). Lead que chega com a loja fechada
    // continua recebendo as tentativas da Eva e vai pro vendedor quando abrir.
    const horasDesdeUltima = (agora - new Date(l.ultimaMensagemEm || l.eloaEnviadoEm).getTime()) / 3600000;
    return horasDesdeUltima >= RESGATE_HORAS_APOS_ULTIMA;
  });
}

/* Tenta achar o JID certo da Aline via onWhatsApp, mas em caso de erro (ex.:
   conexão instável, "Motivo: 440" em loop) manda pro número cru mesmo assim
   em vez de desistir — mesmo padrão de resiliência usado em cumprimentarLead
   (achado em 25/09/2026: as 2 primeiras vezes que o resgate disparou de
   verdade, o aviso falhou silenciosamente por causa disso). */
async function notificarAlineResgate(lead) {
  let destino = WHATSAPP_ALINE;
  try {
    const check = await sock.onWhatsApp(WHATSAPP_ALINE.split('@')[0]);
    if (check?.[0]?.exists) destino = check[0].jid;
  } catch (e) {
    console.error(`Erro ao validar número da Aline pra avisar sobre o resgate de ${lead.id}, tentando mesmo assim:`, e.message);
  }
  const texto = `🔄 Lead movido pra Resgate (não respondeu às ${FOLLOWUP_STEPS.length + 1} mensagens da Eva em ${RESGATE_TIMEOUT_HORAS}h)\nCliente: ${lead.clienteNome || lead.id}\nTelefone: ${lead.clienteTel || '-'}\nVeículo: ${lead.veiculo || '-'}`;
  await sock.sendMessage(destino, { text: texto });
}

async function resgatarLeadSemResposta(lead) {
  const respondeuAlgo = (lead.conversaEloa || []).some((m) => m.role === 'user');
  /* 29/11/2026 (Aline): vendedor NAO recebe lead com numero incorreto, que nao
     da' pra ligar ou sem WhatsApp. Confere de novo na hora (formato + WhatsApp).
     Se a checagem do WhatsApp der erro (conexao instavel), nao decide nada:
     tenta de novo no proximo ciclo, pra nao descartar numero bom por engano. */
  const digitos = String(lead.clienteTel || '').replace(/\D/g, '').replace(/^55(?=\d{10,11}$)/, '');
  let temWhatsApp = false, erroChecagem = false;
  if (digitos.length === 10 || digitos.length === 11) {
    for (const jid of candidatosJid(lead.clienteTel)) {
      try {
        const check = await sock.onWhatsApp(jid.split('@')[0]);
        if (check?.[0]?.exists) { temWhatsApp = true; break; }
      } catch (e) { erroChecagem = true; }
    }
  }
  if (!temWhatsApp && erroChecagem) { console.error(`Não deu pra conferir o WhatsApp de ${lead.id} agora — tenta no próximo ciclo.`); return; }
  if (!temWhatsApp) {
    const motivoInv = 'Número incorreto ou sem WhatsApp — NÃO foi enviado pro vendedor ligar.';
    const historicoInv = [...(lead.historico || []), { dt: agoraDt(), icone: 'purple', acao: '🔄 Movido automaticamente para Resgate', obs: motivoInv, by: 'Eva' }];
    await fbUpdate('leads', lead.id, { st: 'resgate', resgatado: true, numeroInvalido: true, resgateMotivo: motivoInv, historico: historicoInv });
    console.log(`🔄 ${lead.clienteNome} (${lead.id}) número incorreto/sem WhatsApp — Resgate, sem vendedor.`);
    return;
  }
  const captador = await vendedorParaLead(lead);
  const agora = new Date().toISOString();
  const qtdMsgsEva = (lead.conversaEloa || []).filter((m) => m.role === 'model').length || 1;
  const motivo = `Cliente não respondeu ${qtdMsgsEva === 1 ? 'à mensagem' : `às ${qtdMsgsEva} mensagens`} da Eva${respondeuAlgo ? ' (chegou a conversar, depois parou)' : ''} — passado pro vendedor ${captador} tentar uma LIGAÇÃO.`;
  const historico = [...(lead.historico || []), { dt: agoraDt(), icone: 'green', acao: '📞 Não respondeu a Eva — enviado pro vendedor ligar', obs: motivo, by: 'Eva' }];
  // notificacaoVendedorEm ja' preenchido: o aviso e' este aqui (nao o generico de "novo lead")
  await fbUpdate('leads', lead.id, { st: 'atendimento', captador, atendimento_at: agora, atendimento_end: '', naoRespondeuEva: true, naoRespondeuEvaEm: agora, nuncaRespondeu: !respondeuAlgo, notificacaoVendedorEm: agora, historico });
  console.log(`📞 ${lead.clienteNome} (${lead.id}) não respondeu a Eva — passado pro ${captador} ligar.`);
  await avisarVendedorLigar({ ...lead, captador, historico }, respondeuAlgo);
}

async function avisarVendedorLigar(lead, respondeuAlgo) {
  const texto = `📞📞 CLIENTE NÃO RESPONDEU A IA — TENTE UMA LIGAÇÃO 📞📞

A Eva mandou ${Math.max(1, (lead.conversaEloa || []).filter((m) => m.role === 'model').length)} mensagem(ns) e o cliente ${respondeuAlgo ? 'parou de responder' : 'não respondeu nenhuma'}. Muitos clientes não respondem mensagem mas atendem ligação. Ligue agora e registre no CRM se ele atendeu.

👤 Cliente: ${lead.clienteNome || '-'}
📱 Telefone: ${lead.clienteTel || '-'}
🚗 Carro: ${lead.veiculo || '-'}
📍 Origem: ${lead.origem || '-'}
🆔 ${lead.id}`;
  const numeroVendedorCru = WHATSAPP_VENDEDORES[lead.captador];
  let vendedorJid = null;
  if (numeroVendedorCru) {
    try {
      const check = await consultarWhatsAppVendedor(numeroVendedorCru);
      if (check?.[0]?.exists) vendedorJid = check[0].jid;
    } catch (e) {
      console.error(`Erro ao validar número de ${lead.captador} pro aviso de ligação:`, e.message);
    }
  }
  try {
    await sock.sendMessage(vendedorJid || NOTIFICACAO_PESSOAL, { text: texto + formatarConversaResumo(lead.conversaEloa) });
    const historico = [...(lead.historico || []), { dt: agoraDt(), icone: 'purple', acao: vendedorJid ? `📲 Aviso de ligação enviado a ${lead.captador}` : '📲 Aviso de ligação enviado (fallback pro Rubens)', obs: '', by: 'Eva' }];
    await fbUpdate('leads', lead.id, { historico });
  } catch (e) {
    console.error(`Erro ao avisar ${lead.captador} pra ligar pro lead ${lead.id}:`, e.message);
  }
  try {
    let destino = WHATSAPP_ALINE;
    const check = await sock.onWhatsApp(WHATSAPP_ALINE.split('@')[0]).catch(() => null);
    if (check?.[0]?.exists) destino = check[0].jid;
    await sock.sendMessage(destino, { text: `(cópia) Enviado pro ${lead.captador}:

` + texto });
  } catch (e) {
    console.error(`Erro ao mandar cópia pra Aline do aviso de ligação ${lead.id}:`, e.message);
  }
}

/* Resgatar o lead (acima) e avisar a Aline são passos separados de propósito:
   se o aviso falhar (conexão instável, etc.) o lead já saiu de "ia" e não
   pode mais depender do mesmo filtro pra tentar de novo — por isso esse
   segundo filtro próprio, independente, que fica retentando só o aviso até
   conseguir, sem nunca reprocessar o mesmo lead duas vezes (marca
   alineAvisadaResgateEm assim que confirma o envio). */
async function getLeadsResgatadosParaAvisarAline() {
  const leads = await fbList('leads');
  return leads.filter((l) => l.st === 'resgate' && l.resgatado && !l.alineAvisadaResgateEm).slice(0, MAX_SAUDACOES_POR_CICLO);
}

async function avisarAlineResgateLead(lead) {
  try {
    await notificarAlineResgate(lead);
    await fbUpdate('leads', lead.id, { alineAvisadaResgateEm: new Date().toISOString() });
  } catch (e) {
    console.error(`Erro ao avisar a Aline sobre o resgate de ${lead.id}, tenta de novo no próximo ciclo:`, e.message);
  }
}

async function enviarFollowUp(lead) {
  const jidTentativa = paraJid(lead.clienteTel);
  if (!jidTentativa) return;
  let jid = jidTentativa;
  try {
    const jidValido = await resolverJidValido(lead.clienteTel);
    if (jidValido) jid = jidValido;
  } catch (e) {
    console.error(`Erro ao validar número pro follow-up de ${lead.clienteNome}, tentando mesmo assim:`, e.message);
  }

  const conversa = lead.conversaEloa || [];
  const step = lead.followUpStep || 0;
  const { instrucao } = FOLLOWUP_STEPS[step];

  let resultado;
  try {
    resultado = await gerarFollowUp(lead, conversa, instrucao);
  } catch (e) {
    console.error(`Erro ao gerar follow-up (step ${step + 1}) para ${lead.clienteNome}:`, e.message);
    return;
  }

  const { mensagens } = garantirSemPreco(resultado.mensagens);
  try {
    const completou = await enviarMensagens(jid, mensagens);
    if (!completou) return;
    const respostaCompleta = mensagens.join(' ');
    const novaConversa = [...conversa, { role: 'model', texto: respostaCompleta }];
    const historico = [...(lead.historico || []), { dt: agoraDt(), icone: 'purple', acao: `🔁 Follow-up automático (step ${step + 1}/${FOLLOWUP_STEPS.length})`, obs: respostaCompleta, by: 'Eva' }];
    await fbUpdate('leads', lead.id, { conversaEloa: novaConversa, historico, followUpStep: step + 1, ultimaMensagemEm: new Date().toISOString() });
    console.log(`✅ Follow-up (step ${step + 1}/${FOLLOWUP_STEPS.length}) enviado pra ${lead.clienteNome} (${lead.id}).`);
    if (resultado.encaminharConsultor) {
      await encaminharParaConsultor({ ...lead, conversaEloa: novaConversa, historico }, 'Follow-up automático indicou necessidade de consultor.');
    }
  } catch (e) {
    console.error(`Erro ao enviar follow-up pra ${lead.clienteNome}:`, e.message);
  }
}

/* 08/12/2026 (Aline): "se um vendedor nao chamar em 2 horas passa pra outro".
   Lead do rodizio (Janderson/Maicon/Victor) que esta' em Atendimento e o
   vendedor nao registrou NADA no CRM (abrir o WhatsApp do cliente, registrar
   contato, mudar de etapa...) em 2h de LOJA ABERTA desde que foi avisado
   (notificacaoVendedorEm) -> passa pro proximo do rodizio que ainda nao teve
   esse lead. Lead avisado de noite: o relogio so' corre a partir das 8h.
   Se todos os vendedores ativos ja' tiveram o lead, fica com o ultimo e so'
   avisa a Aline. Vale so' pra lead avisado depois que a regra entrou no ar
   (REPASSE_DESDE), pra nao mexer no que ja' estava com os vendedores. */
const REPASSE_HORAS = 2;
const REPASSE_DESDE = process.env.ELOA_REPASSE_DESDE || new Date().toISOString(); // = hora que a Eva ligou com esta versao
function minutosLojaAberta(desdeISO, ate = new Date()) {
  let t = new Date(desdeISO).getTime(); const fim = ate.getTime(); let min = 0;
  if (!(t < fim)) return 0;
  const PASSO = 5 * 60000;
  while (t < fim) { const prox = Math.min(Math.floor(t / PASSO) * PASSO + PASSO, fim); /* passos alinhados de 5 em 5 min */ if (lojaAberta(new Date(t))) min += (prox - t) / 60000; t = prox; }
  return min;
}
function dtHistParaDate(dt) {
  const m = /(\d\d)\/(\d\d)\/(\d{4}) (\d\d):(\d\d)/.exec(dt || '');
  return m ? new Date(`${m[3]}-${m[2]}-${m[1]}T${m[4]}:${m[5]}:00-03:00`) : null;
}
function vendedorAgiuDesde(lead, desdeISO) {
  const desde = new Date(desdeISO).getTime() - 60000; // historico tem precisao de minuto
  return (lead.historico || []).some((h) => {
    if (h.by !== lead.captador) return false;
    const d = dtHistParaDate(h.dt);
    return d && d.getTime() >= desde;
  });
}
async function getLeadsParaRepassar() {
  if (!lojaAberta()) return [];
  // 11/12/2026 (Aline): repasse de 2h DESLIGADO ate' conversar com os vendedores.
  // Religa com leads_config/rodizio.repasse2h = true (sem precisar reiniciar a Eva).
  const cfgRod = await fbGet('leads_config', 'rodizio').catch(() => null);
  if (!cfgRod || cfgRod.repasse2h !== true) return [];
  const leads = (await fbList('leads')).filter((l) => l.st === 'atendimento'); // usa o cache compartilhado do ciclo
  return leads.filter((l) => {
    if (!RODIZIO_VENDEDORES.includes(l.captador) || !l.notificacaoVendedorEm || l.origem === 'Teste') return false;
    if (l.repasseEncerrado) return false;
    if (l.notificacaoVendedorEm < REPASSE_DESDE) return false;
    if (vendedorAgiuDesde(l, l.notificacaoVendedorEm)) return false;
    return minutosLojaAberta(l.notificacaoVendedorEm) >= REPASSE_HORAS * 60;
  }).slice(0, MAX_SAUDACOES_POR_CICLO);
}
async function mandarWhatsAppPessoa(nome, texto) {
  const cru = nome === 'Aline' ? WHATSAPP_ALINE : WHATSAPP_VENDEDORES[nome];
  if (!cru) return false;
  let jid = cru;
  try { const c = await consultarWhatsAppVendedor(cru); if (c?.[0]?.exists) jid = c[0].jid; } catch (e) { /* manda pro numero cru mesmo */ }
  try { await sock.sendMessage(jid, { text: texto }); return true; } catch (e) { console.error(`Erro ao mandar WhatsApp pra ${nome}:`, e.message); return false; }
}
async function repassarLead(lead) {
  const jaTiveram = new Set([...(lead.repasses || []).map((r) => r.de), lead.captador]);
  const doc = await fbGet('leads_config', 'rodizio').catch(() => null);
  const ativos = RODIZIO_VENDEDORES.filter((n) => !doc || doc.ativos?.[n] !== false);
  const candidatos = ativos.filter((n) => !jaTiveram.has(n));
  const resumo = `👤 Cliente: ${lead.clienteNome || '-'}\n📱 Telefone: ${lead.clienteTel || '-'}\n🚗 Carro: ${lead.veiculo || '-'}\n📍 Origem: ${lead.origem || '-'}\n🆔 ${lead.id}`;
  if (!candidatos.length) {
    const historico = [...(lead.historico || []), { dt: agoraDt(), icone: 'red', acao: '⏰ Sem contato em 2h — todos os vendedores já tiveram este lead', obs: `Fica com ${lead.captador}. Aline avisada.`, by: 'Eva' }];
    await fbUpdate('leads', lead.id, { repasseEncerrado: true, historico });
    await mandarWhatsAppPessoa('Aline', `⏰ LEAD SEM CONTATO — já passou por todos os vendedores e ninguém registrou contato no CRM. Ficou com ${lead.captador}.\n\n${resumo}`);
    return;
  }
  // proximo da fila do rodizio entre quem ainda nao teve o lead (nao mexe no idx do rodizio)
  const idx = (doc && doc.idx) || 0;
  let novo = candidatos[0];
  for (let i = 0; i < ativos.length; i++) { const n = ativos[(idx + i) % ativos.length]; if (candidatos.includes(n)) { novo = n; break; } }
  const agora = new Date().toISOString();
  const anterior = lead.captador;
  const repasses = [...(lead.repasses || []), { de: anterior, para: novo, em: agora }];
  const historico = [...(lead.historico || []), { dt: agoraDt(), icone: 'red', acao: `🔁 Repassado de ${anterior} para ${novo}`, obs: `${anterior} não registrou contato com o cliente em ${REPASSE_HORAS}h de loja aberta.`, by: 'Eva' }];
  await fbUpdate('leads', lead.id, { captador: novo, notificacaoVendedorEm: agora, repasses, historico });
  console.log(`🔁 ${lead.id} repassado de ${anterior} para ${novo} (sem contato em ${REPASSE_HORAS}h).`);
  await mandarWhatsAppPessoa(novo, `🔁 LEAD REPASSADO PRA VOCÊ — CHAME AGORA\n\n${anterior} não chamou este cliente em ${REPASSE_HORAS}h, então ele passou pra você. Abra o WhatsApp do cliente pelo CRM (assim fica registrado).\n\n${resumo}`);
  await mandarWhatsAppPessoa(anterior, `⏰ O lead ${lead.id} (${lead.clienteNome || '-'}) passou para ${novo}: não teve contato registrado no CRM em ${REPASSE_HORAS}h.`);
  await mandarWhatsAppPessoa('Aline', `(cópia) 🔁 ${lead.id} repassado de ${anterior} para ${novo} — sem contato em ${REPASSE_HORAS}h.\n\n${resumo}`);
}

async function cicloFollowUp() {
  try {
    const pendentes = await getLeadsParaFollowUp();
    for (const lead of pendentes) await enviarFollowUp(lead);
  } catch (e) {
    console.error('Erro no ciclo de follow-up:', e.message);
  }
  try {
    const paraRepassar = await getLeadsParaRepassar();
    for (const lead of paraRepassar) await repassarLead(lead);
  } catch (e) {
    console.error('Erro no ciclo de repasse de leads sem contato:', e.message);
  }
  setTimeout(cicloFollowUp, INTERVALO_FOLLOWUP_MS);
}

/* 29/08/2026: transcreve nota de voz do cliente via Gemini (multimodal —
   aceita áudio direto, sem precisar de um serviço de transcrição à parte).
   Usa GOOGLE_AI_API_KEY, a mesma chave já configurada pra Eva conversar —
   não precisa de nenhuma chave nova. Efeito colateral aceitável: se essa
   chave ficar sem cota, a transcrição falha e o áudio só é ignorado (mesmo
   comportamento de antes), sem quebrar o resto da conversa. */
async function transcreverAudio(buffer, mimetype) {
  const base64 = buffer.toString('base64');
  const modelo = 'gemini-3.5-flash';
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${modelo}:generateContent?key=${process.env.GOOGLE_AI_API_KEY}`;
  const body = {
    contents: [
      {
        parts: [
          { text: 'Transcreva o áudio abaixo, em português do Brasil. Responda SÓ com a transcrição do que foi falado, sem nenhum comentário, aspas ou formatação extra. Se não der pra entender nada (ruído, silêncio, etc.), responda exatamente: (áudio incompreensível)' },
          { inline_data: { mime_type: mimetype || 'audio/ogg', data: base64 } },
        ],
      },
    ],
  };
  const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error('Falha ao transcrever áudio: ' + (await r.text()));
  const j = await r.json();
  const texto = j.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!texto) throw new Error('Gemini não retornou transcrição: ' + JSON.stringify(j));
  return texto.trim();
}

/* 11/09/2026, a pedido do Rubens ("preciso que tu mesmo se atualize"):
   busca o catálogo real do site (rtcar.com.br/estoque) e atualiza o
   estoque.json sozinha, sem precisar de ninguém editando à mão. Roda uma
   vez ao iniciar e depois a cada 24h. ESTOQUE_RTCAR é const (a mesma
   referência é usada em todas as funções de busca de veículo), então
   atualiza o CONTEÚDO do array no lugar em vez de reatribuir. */
const INTERVALO_ATUALIZAR_ESTOQUE_MS = 10 * 60 * 1000; // 10 min (estoque do sistema - 23/10/2026; antes 24h lendo o site do Autoconf)
async function cicloAtualizarEstoque() {
  try {
    const fs2 = require('fs');
    const path2 = require('path');
    await atualizarEstoque();
    const novo = JSON.parse(fs2.readFileSync(path2.join(__dirname, 'estoque.json'), 'utf8'));
    ESTOQUE_RTCAR.length = 0;
    ESTOQUE_RTCAR.push(...novo);
    console.log(`✅ Estoque atualizado automaticamente: ${ESTOQUE_RTCAR.length} veículos.`);
  } catch (e) {
    console.error('Erro ao atualizar estoque automaticamente (mantendo o estoque.json atual):', e.message);
  } finally {
    setTimeout(cicloAtualizarEstoque, INTERVALO_ATUALIZAR_ESTOQUE_MS);
  }
}

let pollJaIniciado = false;
function iniciarPollUmaVez() {
  if (pollJaIniciado) return;
  pollJaIniciado = true;
  cicloPoll();
  cicloFollowUp();
  cicloAtualizarEstoque();
}

/* Retenta com backoff exponencial — criado depois de repetidos casos reais
   (setembro/2026) em que uma falha passageira de DNS/rede bem na hora do
   boot (getaddrinfo ENOTFOUND identitytoolkit.googleapis.com, ao autenticar
   no Firestore) derrubava o processo inteiro sem nenhuma tentativa nova,
   deixando a Eloá fora do ar até alguém religar na mão. */
async function tentarComRetry(fn, tentativas = 5, esperaMs = 5000) {
  for (let i = 0; i < tentativas; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i === tentativas - 1) throw e;
      console.error(`Tentativa ${i + 1}/${tentativas} falhou, tentando de novo em ${esperaMs / 1000}s:`, e.message);
      await new Promise((r) => setTimeout(r, esperaMs));
      esperaMs *= 2;
    }
  }
}

let primeiroBootFeito = false; // start() roda de novo a cada reconexão (connection.update abaixo) — sem essa
// trava, o retry de reconstruirTelParaLeadId (e o próprio rebuild) repetia a cada reconexão, e com a
// conexão instável caindo a cada poucos segundos isso virou um consumo extra de CPU/memória sem necessidade
// (achado em 30/09/2026, processo com 2 dias no ar chegando a 293% de CPU). Só precisa rodar uma vez.
/* Cliente que chama PRIMEIRO no WhatsApp da Eva (20/10/2026, pedido da Aline:
   os anuncios da Meta vao mandar o botao "Enviar mensagem" pro numero da Eva,
   e hoje ela ignorava quem ela nao tinha cumprimentado - o lead ficava sem
   resposta e precisava ser cadastrado a mao no CRM).
   - grupo, status, canal e numero da propria equipe: ignora;
   - telefone que ja tem lead ABERTO no CRM: nao duplica - se o lead esta na
     I.A., a Eva responde normalmente; se ja esta com vendedor, so' registra no
     historico e avisa o vendedor;
   - telefone novo: cria o lead na coluna I.A. (origem Facebook/Instagram
     quando a mensagem veio de um anuncio, senao "Telefone"), ja marcado como
     abordado (o ciclo normal nao manda saudacao de novo) e responde na hora
     pelo mesmo caminho de sempre (modo simples: ola + encaminha pro rodizio).
   Leads que chegam pelo Autoconf/portais nao passam por aqui - continuam
   exatamente como antes (saudacao pela Eva no ciclo de 20s). */
const contatosNovosEmAndamento = new Set();
const ultimoAvisoVendedor = new Map(); // leadId -> ms (no maximo 1 aviso a cada 6h por lead)
function telefonesDaEquipe() {
  const set = new Set(Object.values(WHATSAPP_VENDEDORES).map((j) => chaveTel(j.split('@')[0])));
  if (NOTIFICACAO_PESSOAL) set.add(chaveTel(NOTIFICACAO_PESSOAL.split('@')[0]));
  return set;
}
function dadosDoAnuncio(msg) {
  for (const v of Object.values(msg.message || {})) {
    const ad = v && typeof v === 'object' && v.contextInfo && v.contextInfo.externalAdReply;
    if (ad && (ad.sourceType === 'ad' || ad.sourceId || ad.sourceUrl)) return ad;
  }
  return null;
}
// Cliente querendo VENDER o carro dele pra loja (anuncio de compra).
function intencaoDeVenda(t) {
  const s = String(t || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
  return /\b(quero|gostaria de|queria|pretendo|preciso)\s+(de\s+)?vender\b/.test(s)
    || /\bvender\s+(o\s+|meu\s+|minha\s+|o meu\s+|a minha\s+)?(carro|veiculo|moto|caminhonete|automovel|camionete)\b/.test(s)
    || /\b(compramos|compra-se|compramos seu)\s+(seu\s+)?(carro|veiculo)\b/.test(s);
}
function formatarTelBR(digitos) {
  let d = String(digitos || '').replace(/\D/g, '');
  if (d.startsWith('55') && d.length >= 12) d = d.slice(2);
  if (d.length === 11) return `(${d.slice(0, 2)}) ${d.slice(2, 7)}-${d.slice(7)}`;
  if (d.length === 10) return `(${d.slice(0, 2)}) ${d.slice(2, 6)}-${d.slice(6)}`;
  return d;
}
async function tratarContatoNovo(msg, jid, jidTel, chave) {
  if (!chave || /@(g\.us|broadcast|newsletter)$/.test(jid) || jid === 'status@broadcast') return;
  if (!/@s\.whatsapp\.net$/.test(jidTel)) { console.log(`[contato novo] ${jid} sem telefone visível (LID) — ignorado.`); return; }
  if (telefonesDaEquipe().has(chave)) return;
  const texto = msg.message.conversation || msg.message.extendedTextMessage?.text || '';
  const ehAudio = !!msg.message.audioMessage;
  if (!texto && !ehAudio) return; // figurinha, reação, foto sem legenda: não abre lead
  if (contatosNovosEmAndamento.has(chave)) return;
  contatosNovosEmAndamento.add(chave);
  try {
    const leads = await fbListLeadsTodos(); // qualquer status (cópia de até 10 min + ativos frescos)
    let aberto = leads.find((l) => chaveTel(l.clienteTel) === chave && !['vendido', 'perdido'].includes(l.st));
    // Lead fora dos ativos pode estar na cópia de até 10 min: relê só ele antes de gravar o histórico.
    if (aberto && !['ia', 'resgate', 'atendimento'].includes(aberto.st)) {
      const fresco = await fbGet('leads', aberto.id).catch(() => null);
      if (fresco) aberto = { ...aberto, ...fresco };
      if (['vendido', 'perdido'].includes(aberto.st)) aberto = null;
    }
    if (aberto && aberto.st === 'ia') {
      // Lead de portal que chamou no WhatsApp antes da saudacao da Eva sair: marca como abordado
      // (o ciclo nao manda a saudacao depois) e responde com o ola, igual contato novo.
      if (!aberto.eloaEnviadoEm) { await fbUpdate('leads', aberto.id, { eloaEnviadoEm: new Date().toISOString(), contatoEntrante: true, conversaEloa: aberto.conversaEloa || [] }); }
      telParaLeadId.set(chave, aberto.id);
    } else if (aberto) {
      const historico = [...(aberto.historico || []), { dt: agoraDt(), icone: 'gold', acao: '📩 Cliente chamou no WhatsApp da Eva', obs: texto || '(áudio)', by: 'Eva' }];
      await fbUpdate('leads', aberto.id, { historico });
      const ult = ultimoAvisoVendedor.get(aberto.id) || 0;
      if (aberto.captador && Date.now() - ult > 6 * 3600 * 1000) {
        ultimoAvisoVendedor.set(aberto.id, Date.now());
        const jv = WHATSAPP_VENDEDORES[aberto.captador];
        if (jv && sock) await sock.sendMessage(jv, { text: `📩 ${aberto.clienteNome || aberto.id} (${aberto.id}) mandou mensagem no WhatsApp da Eva: "${(texto || '(áudio)').slice(0, 300)}". Ele já é seu lead — responda o cliente pelo seu WhatsApp.` });
      }
      console.log(`[contato novo] ${aberto.id} já está com vendedor — registrado e avisado.`);
      return;
    } else {
      const ad = dadosDoAnuncio(msg);
      const urlAd = String((ad && (ad.sourceUrl || ad.mediaUrl)) || '');
      // 19/12/2026 (Aline): cliente que manda o link/mensagem pronta de um portal (OLX, Mercado Livre...)
      // direto no WhatsApp da Eva conta como esse canal, nao como "Telefone".
      const portalTexto = (t) => {
        const s = String(t || '');
        if (/olx\.com|na olx|da olx|\bolx\b/i.test(s)) return 'OLX';
        if (/mercadoli[vb]re|mercadolivre|\bmlb-?\d|mercado livre/i.test(s)) return 'Mercado Livre';
        if (/webmotors/i.test(s)) return 'WebMotors';
        if (/napista|na pista/i.test(s)) return 'Na Pista';
        if (/icarros/i.test(s)) return 'iCarros';
        if (/mobiauto/i.test(s)) return 'Mobiauto';
        if (/litoral ?car/i.test(s)) return 'Litoral Car';
        return '';
      };
      const origem = ad ? (/instagram/i.test(urlAd) ? 'Instagram' : 'Facebook') : (portalTexto(texto) || (/vi no site|google/i.test(texto) ? 'Google + Site' : 'Telefone')); // mensagem pronta do botao do site ou do anuncio do Google ("Vi no Google...", 30/11/2026)
      const tituloAd = ad ? [ad.title, ad.body].filter(Boolean).join(' — ') : '';
      const veiculoAd = (tituloAd && buscarVeiculoNoTexto(tituloAd)) || (texto && buscarVeiculoNoTexto(texto)) || null;
      // 31/10/2026 (pedido da Aline): anuncio de COMPRA ("vendemos seu carro")
      // apontando pro numero da Eva -> lead vai direto pra Milena (igual Compra
      // do Autoconf), sem rodizio. Reconhece pela mensagem pronta do anuncio
      // ("Quero vender meu carro") ou pelo titulo do anuncio.
      const ehCompra = intencaoDeVenda(`${texto} ${tituloAd}`);
      const veiculoLead = ehCompra ? buscarCarroDoCliente(texto) : veiculoAd;
      const agora = new Date();
      const digitos = jidTel.split('@')[0];
      const novoId = await criarComSequencia('leads_config', 'mk', 'leadSeq', 'leads', (seq) => {
        const id = `LEAD-${String(seq).padStart(3, '0')}`;
        return { id, dados: {
          id, dt: hoje(), dtISO: agora.toISOString().slice(0, 10), _criadoEm: agora.toISOString(),
          st: ehCompra ? 'atendimento' : 'ia', by: '', captador: ehCompra ? 'Milena' : '', uid: '', origem: ehCompra ? 'Compra' : origem, ...(ehCompra && ad ? { origemCanal: 'Marketing Compra' } : {}), // 23/12/2026 (Aline): anuncio de compra = canal Marketing Compra (antes ficava em branco)
          clienteNome: (msg.pushName || '').trim(), clienteTel: formatarTelBR(digitos), clienteTelNorm: chave, clienteEmail: '',
          // 23/12/2026 (Aline): lead de COMPRA so' leva carro se o CLIENTE citar (nunca o texto do anuncio)
          // e o canal (Facebook/Instagram) vai no inicio da obs, porque a origem fica "Compra".
          veiculo: veiculoLead ? [veiculoLead.b, veiculoLead.m].filter(Boolean).join(' ') + (ehCompra ? ' (carro do cliente)' : '') : '',
          valor: '', obs: (ehCompra ? `Canal: ${origem}${ad ? ' (anúncio de compra)' : ''}. ` : '') + (ad ? `Veio do anúncio: ${tituloAd || urlAd}${urlAd ? ' (' + urlAd + ')' : ''}` : 'Cliente chamou direto no WhatsApp da Eva.'),
          convertido: false, dtVenda: '', motivoPerda: '',
          historico: [{ dt: agoraDt(), icone: 'blue', acao: 'Lead criado', obs: `Cliente chamou primeiro no WhatsApp da Eva${ad ? ' (anúncio ' + origem + ')' : ''}${ehCompra ? ' — intenção de venda do veículo, atribuído direto à Milena' : ''}: "${(texto || '(áudio)').slice(0, 300)}"`, by: 'Eva' }],
          pendente_at: '', pendente_end: '', atendimento_at: ehCompra ? agora.toISOString() : '', atendimento_end: '', notificacaoVendedorEm: '',
          contatoEntrante: true, eloaEnviadoEm: agora.toISOString(), ultimaMensagemEm: agora.toISOString(), followUpStep: 0, conversaEloa: [],
        } };
      });
      leadsCache.dados = null;
      telParaLeadId.set(chave, novoId);
      console.log(`✅ Contato novo virou lead: ${novoId} (${ehCompra ? 'Compra → Milena' : origem}) — ${msg.pushName || digitos}`);
      if (ehCompra) {
        // A Eva so' avisa o cliente; o aviso pra Milena sai pelo ciclo de
        // notificarVendedorAtribuido (lead em atendimento com captador).
        const primeiro = (msg.pushName || '').trim().split(/\s+/)[0];
        if (sock) await sock.sendMessage(jid, { text: `Olá${primeiro ? ', ' + primeiro : ''}! Aqui é a Eva, da RT Car 😊 Que bom que você quer vender seu veículo! Já passei seu contato para a Milena, da nossa equipe de avaliação, e ela vai falar com você em instantes.` });
        return;
      }
    }
  } finally {
    contatosNovosEmAndamento.delete(chave);
  }
  // Responde pelo caminho normal (mesmo que o cliente que respondeu a saudação).
  const leadId = telParaLeadId.get(chave);
  if (!leadId) return;
  const meuTurno = (turnoPorLead.get(leadId) || 0) + 1;
  turnoPorLead.set(leadId, meuTurno);
  if (texto) return processarMensagemSequencial(leadId, () => responderComIA(jid, leadId, texto, meuTurno));
  return processarMensagemSequencial(leadId, async () => {
    try {
      const buffer = await downloadMediaMessage(msg, 'buffer', {});
      const t = await transcreverAudio(buffer, msg.message.audioMessage.mimetype);
      if (t && !/áudio incompreensível/i.test(t)) await responderComIA(jid, leadId, `[Áudio transcrito] ${t}`, meuTurno);
    } catch (e) { console.error(`Erro ao transcrever áudio de ${leadId}:`, e.message); }
  });
}

async function start() {
  if (!primeiroBootFeito) {
    primeiroBootFeito = true;
    try {
      await tentarComRetry(reconstruirTelParaLeadId);
    } catch (e) {
      // Não deixa a falta desse mapa (só usado pra rotear resposta de lead já
      // cumprimentado) derrubar o boot inteiro — ele se preenche sozinho
      // conforme a Eloá for conversando com leads novos.
      console.error('Não consegui reconstruir o mapa telefone->lead depois de várias tentativas — seguindo mesmo assim:', e.message);
    }
  }
  const { state, saveCreds } = await useMultiFileAuthState('./auth');
  // 01/12/2026: o WhatsApp passou a recusar a versao antiga (erro 405 em loop desde 30/11 21:20).
  // Usa sempre a versao mais nova publicada pelo Baileys; se nao conseguir buscar, usa a de 01/12/2026.
  let waVersion=global.__waVersion||[2,3000,1056491763];
  if(!global.__waVersion)try{const v=await Promise.race([fetchLatestBaileysVersion(),new Promise((_,r)=>setTimeout(()=>r(new Error('timeout')),8000))]);if(v&&Array.isArray(v.version)){waVersion=v.version;global.__waVersion=waVersion;}}catch(e){console.warn('Versao do WhatsApp: usando a fixa',e.message);}
  console.log('Versao do WhatsApp Web:',waVersion.join('.'));
  sock = makeWASocket({ auth: state, logger: P, printQRInTerminal: false, version: waVersion });
  sock.ev.on('creds.update', saveCreds);

  // Código de pareamento é mais robusto que QR (não expira em segundos) —
  // usado só se ELOA_TEL estiver definida no .env; senão cai no QR normal.
  const telPareamento = process.env.ELOA_TEL;
  if (!state.creds.registered && telPareamento) {
    try {
      await new Promise((r) => setTimeout(r, 3000)); // deixa o socket estabilizar antes de pedir o código
      const codigo = await sock.requestPairingCode(telPareamento);
      console.log(`\n=== CÓDIGO DE PAREAMENTO: ${codigo} ===`);
      console.log(`No WhatsApp desse número: Aparelhos conectados → Conectar um aparelho → Conectar com número de telefone → digite ${codigo}\n`);
    } catch (e) {
      console.error('Erro ao solicitar código de pareamento:', e.message);
    }
  }

  sock.ev.on('connection.update', (update) => {
    const { connection, lastDisconnect, qr } = update;
    if (qr && !telPareamento) {
      qrcode.toFile('./qr.png', qr, { width: 400 }, (err) => {
        if (!err) console.log('\n=== NOVO QR CODE em ./qr.png ===\n');
      });
    }
    if (connection === 'close') {
      conectadoDesde = 0;
      const reason = lastDisconnect?.error?.output?.statusCode;
      console.log('Conexão fechada. Motivo:', reason);
      if (reason !== DisconnectReason.loggedOut) start();
      else console.log('Sessão desconectada. Apague ./auth e rode de novo.');
    } else if (connection === 'open') {
      conectadoDesde = Date.now();
      console.log(`\n✅ ELOÁ CONECTADA — ${sock.user?.id}`);
      console.log(`Checando leads novos a cada ${INTERVALO_POLL_MS / 1000}s.\n`);
      iniciarPollUmaVez();
    }
  });

  sock.ev.on('messages.upsert', (m) => {
    const msg = m.messages[0];
    if (!msg.message || msg.key.fromMe) return;
    const jid = msg.key.remoteJid;
    const jidTel = msg.key.remoteJidAlt || msg.key.remoteJid;
    const chave = chaveTel(jidTel.split('@')[0]);
    const leadId = telParaLeadId.get(chave);
    if (!leadId) { tratarContatoNovo(msg, jid, jidTel, chave).catch((e) => console.error('Erro no contato novo:', e.message)); return; }
    const texto = msg.message.conversation || msg.message.extendedTextMessage?.text;
    if (texto) {
      const meuTurno = (turnoPorLead.get(leadId) || 0) + 1;
      turnoPorLead.set(leadId, meuTurno);
      processarMensagemSequencial(leadId, () => responderComIA(jid, leadId, texto, meuTurno)).catch(console.error);
      return;
    }
    // 29/08/2026, a pedido do Rubens: cliente que responde por nota de voz
    // antes só era ignorado (nem respondia, nem contava como resposta —
    // caso real: Thiago, LEAD-189, 28/08/2026, respondeu por áudio e a Eva
    // nunca soube). Transcreve via Gemini e trata como mensagem de texto
    // normal daqui pra frente. Figurinha/foto/reação continuam ignoradas —
    // só áudio ganha esse tratamento.
    if (msg.message.audioMessage) {
      const meuTurno = (turnoPorLead.get(leadId) || 0) + 1;
      turnoPorLead.set(leadId, meuTurno);
      processarMensagemSequencial(leadId, async () => {
        let textoTranscrito;
        try {
          const buffer = await downloadMediaMessage(msg, 'buffer', {});
          textoTranscrito = await transcreverAudio(buffer, msg.message.audioMessage.mimetype);
        } catch (e) {
          console.error(`Erro ao transcrever áudio de ${leadId}:`, e.message);
          return;
        }
        if (!textoTranscrito || /áudio incompreensível/i.test(textoTranscrito)) {
          console.log(`[áudio] não deu pra entender o áudio de ${leadId} — ignorando.`);
          return;
        }
        console.log(`[áudio] transcrito de ${leadId}: "${textoTranscrito}"`);
        await responderComIA(jid, leadId, `[Áudio transcrito] ${textoTranscrito}`, meuTurno);
      }).catch(console.error);
    }
  });
}

start().catch((e) => console.error('Erro ao iniciar Eloá:', e));
