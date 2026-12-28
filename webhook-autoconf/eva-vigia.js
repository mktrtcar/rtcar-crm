const {onSchedule} = require('firebase-functions/v2/scheduler');
const admin = require('firebase-admin');
if(!admin.apps.length)admin.initializeApp();
const db = admin.firestore();

/* Vigia da Eva (08/12/2026, pedido da Aline).
   Problema real (30/11 a 02/12/2026): a Eva ficou sem creditos e os leads das
   nossas integracoes (Na Pista, Mobiauto, ML, OLX, LitoralCar, Webmotors
   e-mail) ficaram parados na coluna I.A. de 3h a 27h, esperando um "oi" que
   nunca saiu. So' o webhook do Autoconf tinha o desvio (BYPASS_EVA_TEMPORARIO),
   e mesmo assim manual.

   Agora, a cada 10 minutos: lead em I.A. que a Eva nao cumprimentou em
   EVA_TOLERANCIA_MIN minutos (ela cumprimenta em segundos, 24h por dia)
   = Eva parada (sem credito, WhatsApp caido, VM fora). Esses leads vao
   direto pro vendedor do rodizio (mesmo doc leads_config/rodizio da Eva e
   dos outros desvios), com historico explicando, e a Aline recebe um aviso
   (no maximo 1 a cada 2h). O aviso ao vendedor fica com
   notificacaoVendedorEm vazio: se o WhatsApp da Eva estiver vivo (caso do
   credito acabado), ela avisa o vendedor no ciclo normal; se estiver caido,
   o lead ja' aparece na coluna do vendedor no CRM. */
const EVA_TOLERANCIA_MIN = 20;
const RODIZIO = ['Janderson','Maicon','Isadora'];

function agoraBR(){
  const p=Object.fromEntries(new Intl.DateTimeFormat('pt-BR',{timeZone:'America/Sao_Paulo',day:'2-digit',month:'2-digit',year:'numeric',hour:'2-digit',minute:'2-digit',hour12:false}).formatToParts(new Date()).map(x=>[x.type,x.value]));
  return `${p.day}/${p.month}/${p.year} ${p.hour==='24'?'00':p.hour}:${p.minute}`;
}

async function encaminharSemEva(ref){
  return db.runTransaction(async tx=>{
    const refRod=db.collection('leads_config').doc('rodizio');
    const [snap,snapRod]=await Promise.all([tx.get(ref),tx.get(refRod)]);
    if(!snap.exists)return null;
    const l=snap.data();
    if(l.st!=='ia'||l.eloaEnviadoEm)return null; // a Eva chegou antes
    const dr=snapRod.exists?snapRod.data():{};
    const ativos=RODIZIO.filter(n=>dr.ativos?.[n]!==false);
    const lista=ativos.length?ativos:RODIZIO;
    const idx=dr.idx||0;
    const captador=lista[idx%lista.length];
    const agora=new Date().toISOString();
    const historico=[...(l.historico||[]),{dt:agoraBR(),icone:'red',acao:'⚠️ Eva sem responder — direto pro vendedor',obs:`A Eva não cumprimentou o cliente em ${EVA_TOLERANCIA_MIN} min (parada: sem crédito, WhatsApp caído ou servidor fora). Encaminhado pelo rodízio para ${captador}.`,by:'Vigia da Eva'}];
    tx.update(ref,{st:'atendimento',captador,atendimento_at:agora,atendimento_end:'',notificacaoVendedorEm:'',evaParadaEncaminhado:agora,historico});
    tx.set(refRod,{idx:idx+1},{merge:true});
    return {id:snap.id,captador,cliente:l.clienteNome||'',origem:l.origem||''};
  });
}

exports.evaVigia=onSchedule({region:'southamerica-east1',schedule:'every 10 minutes',timeZone:'America/Sao_Paulo',timeoutSeconds:120},async()=>{
  const limite=Date.now()-EVA_TOLERANCIA_MIN*60000;
  const snap=await db.collection('leads').where('st','==','ia').get();
  const parados=snap.docs.filter(d=>{
    const l=d.data();
    if(l.eloaEnviadoEm||!l.clienteTel||l.origem==='Teste')return false;
    const criado=d.createTime?d.createTime.toMillis():Date.parse(l._criadoEm||'');
    return criado&&criado<limite;
  });
  if(!parados.length)return;
  const feitos=[];
  for(const d of parados){
    try{const r=await encaminharSemEva(d.ref);if(r)feitos.push(r);}
    catch(e){console.error('evaVigia: erro ao encaminhar',d.id,e.message);}
  }
  if(!feitos.length)return;
  console.warn(`evaVigia: Eva parada? ${feitos.length} lead(s) encaminhado(s) direto pro rodizio:`,feitos.map(f=>`${f.id}->${f.captador}`).join(', '));
  const refEst=db.collection('leads_config').doc('eva_vigia');
  const est=(await refEst.get()).data()||{};
  const total=(est.encaminhadosDesdeAviso||0)+feitos.length;
  if(est.ultimoAvisoEm&&Date.now()-Date.parse(est.ultimoAvisoEm)<2*3600000){
    await refEst.set({encaminhadosDesdeAviso:total,ultimoEncaminhamentoEm:new Date().toISOString()},{merge:true});
    return;
  }
  await db.collection('mensagens_avulsas').add({
    destino:'Aline',
    texto:`⚠️ A EVA PAROU DE RESPONDER — ${feitos.length} lead(s) sem o "oi" dela há mais de ${EVA_TOLERANCIA_MIN} min foram direto pros vendedores pelo rodízio:\n`+feitos.map(f=>`• ${f.id} ${f.cliente} (${f.origem}) → ${f.captador}`).join('\n')+`\n\nConfira o crédito da Anthropic (conta contato@) e se o WhatsApp da Eva está conectado.`,
    enviadaEm:'',criadaEm:new Date().toISOString(),origem:'evaVigia',
  });
  await refEst.set({ultimoAvisoEm:new Date().toISOString(),encaminhadosDesdeAviso:0,ultimoEncaminhamentoEm:new Date().toISOString()},{merge:true});
});
