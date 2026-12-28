const admin = require('firebase-admin');
if(!admin.apps.length)admin.initializeApp();
const db = admin.firestore();

/* 29/11/2026 (Aline): CLIENTE QUE SIMULOU FINANCIAMENTO, em qualquer portal
   (Webmotors/OLX/Na Pista via Autoconf, OLX/Mobiauto por e-mail, Mercado
   Livre), nao passa pela Eva: vai direto pro vendedor com o alerta "LIGUE
   AGORA" (WhatsApp da Eva via mensagens_avulsas, copia pra Aline).
   E quem JA ESTA NO CRM e simula de novo volta pra um vendedor:
   - estava com a Eva / em Resgate / Perdido / sem vendedor -> volta pra
     Atendimento com o vendedor que ja' atendeu (se ainda esta' no rodizio)
     ou com o proximo do rodizio;
   - ja' esta' com vendedor em andamento -> fica com ele, so' recebe o alerta.
   Caso real: Alexandre (LEAD-1622) simulou o Dolphin a meia-noite, a Eva
   respondeu e marcou Perdido; Diego (LEAD-1611) e Rejane (LEAD-1563)
   simularam de novo no ML e ninguem ficou sabendo. */
const RODIZIO=['Janderson','Maicon','Isadora'];
const RE_SIMULACAO=/simula[çc][aã]o\s+de\s+financiamento|simulou\s+(um\s+)?financiamento|simular\s+(o\s+)?financiamento|simula[çc][aã]o\s+de\s+cr[eé]dito/i;
const ehSimulacao=t=>RE_SIMULACAO.test(String(t||''));

function agoraBR(){
  const p=Object.fromEntries(new Intl.DateTimeFormat('pt-BR',{timeZone:'America/Sao_Paulo',day:'2-digit',month:'2-digit',year:'numeric',hour:'2-digit',minute:'2-digit',hour12:false}).formatToParts(new Date()).map(x=>[x.type,x.value]));
  return `${p.day}/${p.month}/${p.year} ${p.hour==='24'?'00':p.hour}:${p.minute}`;
}
async function proximoDoRodizio(){
  let captador='';
  await db.runTransaction(async tx=>{const rr=db.collection('leads_config').doc('rodizio');const s=await tx.get(rr);const dr=s.exists?s.data():{};
    const ativos=RODIZIO.filter(n=>dr.ativos?.[n]!==false);const ls=ativos.length?ativos:RODIZIO;const idx=dr.idx||0;captador=ls[idx%ls.length];tx.set(rr,{idx:idx+1},{merge:true});});
  return captador;
}
// Vendedor que ja' atendeu o cliente, se ainda estiver ativo no rodizio
async function vendedorAindaAtivo(nome){
  if(!nome||!RODIZIO.includes(nome))return'';
  const s=await db.collection('leads_config').doc('rodizio').get();
  return (s.exists&&s.data().ativos?.[nome]===false)?'':nome;
}
const ST_VOLTA=['ia','resgate','perdido'];

function textoAlerta(info,voltou){
  const cab=voltou
    ?'🚨🚨🚨 CLIENTE VOLTOU E SIMULOU FINANCIAMENTO 🚨🚨🚨'
    :'🚨🚨🚨 CLIENTE SIMULOU FINANCIAMENTO 🚨🚨🚨';
  const corpo=voltou
    ?`Esse cliente já estava no CRM e acabou de simular financiamento de novo na ${info.origem}. Ele está decidindo: se ninguém ligar em minutos, ele compra em outra loja.`
    :`Esse cliente acabou de fazer uma simulação de financiamento no anúncio da ${info.origem}. Ele está interessado: se ninguém ligar em minutos, ele compra em outra loja.`;
  return `${cab}\n\n📞 LIGUE AGORA! PARE O QUE ESTÁ FAZENDO E LIGUE!\n${corpo}\n\n👤 Cliente: ${info.nome||'-'}\n📱 Telefone: ${info.telefone||'-'}\n🚗 Carro: ${info.veiculo||'-'}${info.valor?' (anúncio R$ '+info.valor+')':''}${info.detalhe?'\n💳 '+info.detalhe:''}\n🆔 ${info.leadId}`;
}
async function enviarAlerta(leadId,captador,info,voltou){
  const texto=textoAlerta({...info,leadId},voltou);
  const em=new Date().toISOString();
  await db.collection('mensagens_avulsas').add({destino:captador,texto,enviadaEm:'',criadaEm:em,origem:'simulacao'+info.origem,leadId});
  await db.collection('mensagens_avulsas').add({destino:'Aline',texto:`(cópia) Enviado pro ${captador}:\n\n`+texto,enviadaEm:'',criadaEm:em,origem:'simulacao'+info.origem,leadId});
}

/* Lead JA EXISTENTE (novo contato com simulacao): decide o vendedor, atualiza
   o lead e manda o alerta. info = {origem, nome, telefone, veiculo, valor, detalhe}.
   Devolve o vendedor. */
async function direcionarSimulacao(leadId,info){
  const ref=db.collection('leads').doc(leadId);
  const l=(await ref.get()).data()||{};
  const agora=new Date().toISOString();
  const volta=ST_VOLTA.includes(l.st)||!l.captador;
  let captador=l.captador||'';
  const campos={simulouFinanciamento:{origem:info.origem,em:agora,veiculo:info.veiculo||'',valorAnuncio:info.valor||''},notificacaoVendedorEm:agora};
  if(volta){
    captador=(await vendedorAindaAtivo(l.captador))||await proximoDoRodizio();
    Object.assign(campos,{st:'atendimento',captador,atendimento_at:agora,atendimento_end:'',motivoPerda:''});
  }
  const estavaEm={ia:'com a Eva',resgate:'em Resgate',perdido:'como Perdido'}[l.st]||'';
  campos.historico=[...(l.historico||[]),{dt:agoraBR(),icone:'green',acao:'💰 SIMULOU FINANCIAMENTO na '+info.origem,
    obs:`${info.veiculo||''}${info.detalhe?' — '+info.detalhe:''} — ${volta?(estavaEm?'estava '+estavaEm+', ':'')+'voltou pro vendedor '+captador:'continua com '+captador}, com aviso de LIGAR AGORA.`,by:info.origem}];
  await ref.update(campos);
  const nome=info.nome||l.clienteNome,telefone=info.telefone||l.clienteTel,veiculo=info.veiculo||l.veiculo;
  // "voltou" = cliente que ja' existia (qualquer status) - o alerta conta que ele voltou
  await enviarAlerta(leadId,captador,{...info,nome,telefone,veiculo},true);
  return captador;
}
/* Lead NOVO criado ja' em atendimento com o vendedor: so' registra e avisa. */
async function avisarLeadNovoSimulou(leadId,captador,info){
  const ref=db.collection('leads').doc(leadId);
  const l=(await ref.get()).data()||{};
  await ref.update({historico:[...(l.historico||[]),{dt:agoraBR(),icone:'green',acao:'💰 SIMULOU FINANCIAMENTO na '+info.origem,
    obs:`${info.veiculo||''}${info.detalhe?' — '+info.detalhe:''} — direto pro vendedor ${captador} (sem passar pela Eva), com aviso de LIGAR AGORA.`,by:info.origem}]});
  await enviarAlerta(leadId,captador,info,false);
}
// Lead mais recente do cliente que ainda nao foi vendido (pra "voltar" quem ja' estava no CRM)
function leadParaVoltar(docs){
  const ls=docs.filter(l=>l.st!=='vendido');
  const ativo=ls.find(l=>!['perdido','resgate'].includes(l.st));
  return ativo||ls.sort((a,b)=>String(b._criadoEm||'').localeCompare(String(a._criadoEm||'')))[0]||null;
}

module.exports={RODIZIO,ehSimulacao,proximoDoRodizio,direcionarSimulacao,avisarLeadNovoSimulou,leadParaVoltar,enviarAlerta};
