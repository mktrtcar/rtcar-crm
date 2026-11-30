const {onRequest} = require('firebase-functions/v2/https');
const {onSchedule} = require('firebase-functions/v2/scheduler');
const admin = require('firebase-admin');
if(!admin.apps.length)admin.initializeApp();
const db = admin.firestore();

/* 30/11/2026 (Aline: "tudo tem que bater em todos, inclusive no termo de venda" -
   "faz essa conferencia e manda um recado no final do dia").
   Os dashboards contam de fontes diferentes: o sistema principal conta os TERMOS
   aprovados (rtcar/termos.T, TRM-xxx) e o CRM conta os LEADS vendidos. So' batem
   quando cada termo esta' ligado ao lead certo. Esta conferencia cruza os dois no
   mes e aponta o que nao bate:
   1. termo sem lead no CRM (venda que nunca passou pelo CRM)
   2. termo ligado a lead que nao esta' como vendido
   3. venda presa em lead de COMPRA (caso TRM-206: Onix do Janderson no lead da Freemont da Milena)
   4. vendedor diferente entre termo e lead
   5. origem diferente entre termo e lead
   6. lead vendido no CRM sem termo aprovado
   So' LE - nao corrige nada. Aviso diario 18h30 (seg-sab) pra Aline via mensagens_avulsas. */
const EMAILS_GESTOR_CV=['contato@rtcar.com.br','marcela@rtcar.com.br','rafael@rtcar.com.br','milena@rtcar.com.br'];
// 30/11/2026: repasse e' venda (o dashboard do termo conta) - so' compra/consignado/teste nao sao venda
const ORIGENS_NAO_VENDA=['compra','consignado','teste'];
const n=s=>String(s||'').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g,'').replace(/[^a-z0-9]/g,'');
const primeiroNome=s=>n(String(s||'').trim().split(/\s+/)[0]);
// nomes de origem do termo x do CRM que sao a mesma coisa
const ORIGEM_IGUAL={olx:'olx',webmotors:'webmotors',litoralcar:'litoralcar',googlesite:'google',google:'google',telefonemeta:'telefone',telefone:'telefone',passantes:'loja',passante:'loja',loja:'loja',mybusinesspostagensparticulares:'mybusiness',mybusiness:'mybusiness'};
const origemN=s=>{const k=n(s);return ORIGEM_IGUAL[k]||k;};
const mesDe=dt=>{const m=String(dt||'').match(/(\d{2})\/(\d{2})\/(\d{4})/);return m?{mes:+m[2],ano:+m[3]}:null;};
const telN=t=>String(t||'').replace(/\D/g,'').slice(-8);

async function conferir(mes,ano){
  const termosDoc=(await db.collection('rtcar').doc('termos').get()).data()||{};
  const termos=(termosDoc.T||[]).filter(t=>{const d=mesDe(t.dt);return d&&d.mes===mes&&d.ano===ano&&t.st==='approved';});
  const leadsArr=(await db.collection('leads').get()).docs.map(d=>({id:d.id,...d.data()}));
  const leads=Object.fromEntries(leadsArr.map(l=>[l.id,l]));
  const itens=[];const usados=new Set();
  for(const t of termos){
    const carro=((t.sv||[])[0]||{});const carroTxt=[carro.mo||carro.m,carro.pl].filter(Boolean).join(' ');
    const base={termo:t.id,vendedor:t.vndNome||'',cliente:t.by||'',carro:carroTxt,origemTermo:t.og||'',dt:t.dt};
    // lead de venda criado depois e ligado pelo termoId (ex.: LEAD-1653 <- TRM-206) vale mais que o crmLeadId do termo
    const porTermo=leadsArr.find(x=>x.termoId===t.id&&x.st==='vendido'&&!ORIGENS_NAO_VENDA.includes(n(x.origem)));
    let l=porTermo||(t.crmLeadId?leads[t.crmLeadId]:null);
    if(!l){
      // tenta achar pelo telefone um lead vendido do mesmo mes
      const tel=telN(t.ph);const cand=tel?leadsArr.filter(x=>telN(x.clienteTel)===tel):[];
      itens.push({...base,tipo:'sem_lead',texto:`${t.id} (${base.vendedor}) - ${carroTxt||'carro'} - sem lead no CRM`+(cand.length?` (telefone bate com ${cand.map(x=>x.id).join(', ')})`:'')});
      continue;
    }
    usados.add(l.id);
    const lo=n(l.origem);
    if(ORIGENS_NAO_VENDA.includes(lo)){
      itens.push({...base,lead:l.id,tipo:'lead_de_compra',texto:`${t.id} (${base.vendedor}) - venda do ${carroTxt||'carro'} ligada ao ${l.id}, que é lead de ${l.origem} (${l.captador||'-'}) - a venda não conta para o vendedor`});
      continue;
    }
    if(l.st!=='vendido')itens.push({...base,lead:l.id,tipo:'lead_nao_vendido',texto:`${t.id} (${base.vendedor}) - termo aprovado, mas o ${l.id} está como "${l.st}" no CRM`});
    if(l.captador&&primeiroNome(l.captador)!==primeiroNome(t.vndNome))itens.push({...base,lead:l.id,tipo:'vendedor',texto:`${t.id} - vendedor no termo: ${t.vndNome||'-'}; no CRM (${l.id}): ${l.captador}`});
    if(t.og&&l.origem&&origemN(t.og)!==origemN(l.origem))itens.push({...base,lead:l.id,tipo:'origem',texto:`${t.id} - origem no termo: ${t.og}; no CRM (${l.id}): ${l.origem}`});
  }
  // leads vendidos no mes sem termo aprovado
  const comTermo=new Set(termos.map(t=>t.crmLeadId).filter(Boolean));
  for(const l of leadsArr){
    if(l.st!=='vendido'||ORIGENS_NAO_VENDA.includes(n(l.origem)))continue;
    const d=mesDe(l.dtVenda);if(!d||d.mes!==mes||d.ano!==ano)continue;
    if(comTermo.has(l.id)||(l.termoId&&termos.some(t=>t.id===l.termoId)))continue;
    itens.push({lead:l.id,vendedor:l.captador||'',cliente:l.clienteNome||'',tipo:'vendido_sem_termo',texto:`${l.id} (${l.captador||'-'}) - ${l.clienteNome||''} está vendido no CRM em ${l.dtVenda}, mas não tem termo aprovado ligado`});
  }
  // resumo por vendedor: termos x CRM
  const porVend={};
  termos.forEach(t=>{const k=primeiroNome(t.vndNome)||'?';(porVend[k]=porVend[k]||{termos:0,crm:0}).termos++;}); // 1 por termo (o lead e' 1 por venda; termo com 2 carros conta 1)
  leadsArr.forEach(l=>{if(l.st!=='vendido'||ORIGENS_NAO_VENDA.includes(n(l.origem)))return;const d=mesDe(l.dtVenda);if(!d||d.mes!==mes||d.ano!==ano)return;const k=primeiroNome(l.captador)||'?';(porVend[k]=porVend[k]||{termos:0,crm:0}).crm++;});
  return{mes,ano,termos:termos.length,itens,porVendedor:porVend};
}

function textoAviso(r,novos){
  const dif=Object.entries(r.porVendedor).filter(([,v])=>v.termos!==v.crm).map(([k,v])=>`${k[0].toUpperCase()+k.slice(1)}: ${v.termos} no sistema x ${v.crm} no CRM`);
  if(!r.itens.length)return `✅ Conferência de vendas ${String(r.mes).padStart(2,'0')}/${r.ano}: termos e CRM batem (${r.termos} termos aprovados).`;
  return `🔎 Conferência de vendas ${String(r.mes).padStart(2,'0')}/${r.ano}\n${r.itens.length} ponto(s) que não batem entre o termo de venda e o CRM`+(novos?` (${novos} novo(s) hoje)`:'')+':\n\n'
    +r.itens.slice(0,15).map(i=>'• '+i.texto).join('\n')+(r.itens.length>15?`\n… e mais ${r.itens.length-15}`:'')
    +(dif.length?'\n\nVendas por vendedor que não batem:\n'+dif.map(x=>'• '+x).join('\n'):'');
}

exports.conferenciaVendasAgora=onRequest({region:'southamerica-east1',cors:true,timeoutSeconds:120},async(req,res)=>{
  try{
    const tk=String(req.headers.authorization||'').replace(/^Bearer /,'');
    const dec=await admin.auth().verifyIdToken(tk);
    if(!EMAILS_GESTOR_CV.includes(String(dec.email||'').toLowerCase())){res.status(403).json({erro:'Sem permissão'});return;}
    const hoje=new Date(Date.now()-3*3600*1000);
    const mes=+req.query.mes||hoje.getUTCMonth()+1,ano=+req.query.ano||hoje.getUTCFullYear();
    const r=await conferir(mes,ano);
    res.json({...r,aviso:textoAviso(r,0)});
  }catch(e){console.error('conferenciaVendasAgora',e);res.status(500).json({erro:e.message});}
});

exports.conferenciaVendasDiaria=onSchedule({region:'southamerica-east1',schedule:'30 18 * * 1-6',timeZone:'America/Sao_Paulo',timeoutSeconds:300},async()=>{
  const hoje=new Date(Date.now()-3*3600*1000);
  const r=await conferir(hoje.getUTCMonth()+1,hoje.getUTCFullYear());
  const ref=db.collection('leads_config').doc('conferencia_vendas');
  const ant=(await ref.get()).data()||{};
  const chaves=r.itens.map(i=>i.tipo+'|'+(i.termo||'')+'|'+(i.lead||''));
  const novos=chaves.filter(k=>!(ant.chaves||[]).includes(k)).length;
  const texto=textoAviso(r,novos);
  await db.collection('mensagens_avulsas').add({destino:'Aline',texto,enviadaEm:'',criadaEm:new Date().toISOString(),origem:'conferenciaVendas'});
  await ref.set({chaves,em:new Date().toISOString(),total:r.itens.length,mes:r.mes,ano:r.ano});
  console.log(`conferenciaVendasDiaria: ${r.itens.length} divergencia(s), ${novos} nova(s)`);
});
