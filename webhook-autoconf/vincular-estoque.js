const {onDocumentWritten} = require('firebase-functions/v2/firestore');
const {onSchedule} = require('firebase-functions/v2/scheduler');
const admin = require('firebase-admin');
if(!admin.apps.length)admin.initializeApp();
const db = admin.firestore();
const bucket = admin.storage().bucket();

/* Fase 2 da integracao site <-> estoque (01/10/2026, pedido da Aline): assim
   que um veiculo entra (ou muda) no estoque do sistema principal
   (rtcar_estoque_publico, mantido pela Marcela), aparece automaticamente no
   nosso site publico tambem - sem foto nenhuma no comeco (a tela "Em
   preparacao" do site ja cobre isso sozinha), ate alguem anexar a foto de
   verdade pelo admin.

   So' cria/atualiza campos que NUNCA foram editados a mao aqui (mesmo
   padrao de camposBloqueados ja usado em sincronizarVeiculosSitePublico) -
   uma vez que alguem mexeu num campo pelo admin do site, essa automacao
   para de sobrescrever ele. "status" vindo de la nunca mexe em "oculto" do
   nosso lado, pra nao esconder/mostrar um carro que o admin ja decidiu
   manualmente.

   So considera disponivel/em_preparacao (mesmo filtro que o CRM ja usa pra
   "veiculo de interesse") - repasse/vendido nao precisam aparecer aqui. */
const STATUS_RELEVANTES=['disponivel','em_preparacao'];
// Preco NAO e' copiado sozinho (02/10/2026, pedido da Aline): preco so' aparece
// no site quando ela puxa/aplica pelo admin (aba "Preco e KM").
const MAPA_CAMPOS={marca:'marca',modelo:'modelo',versao:'versao'};
// 23/10/2026 (pedido da Aline): o site passa a mostrar o preco de todos (com
// opcao "Ocultar preço" no admin) - entao o carro do sistema ja chega com ano,
// km, cor e preco. Campo editado a mao no admin (camposBloqueados) nao e' tocado.
const MARCAS_FIX={'GM - CHEVROLET':'Chevrolet','VW - VOLKSWAGEN':'Volkswagen','VW':'Volkswagen','GM':'Chevrolet','MERCEDES-BENZ':'Mercedes','MERCEDES':'Mercedes','CAOA CHERY/CHERY':'Chery','LAND ROVER':'Land Rover','HARLEY DAVISON':'Harley','HARLEY DAVIDSON':'Harley','KIA':'Kia Motors'};
function tituloMarca(m){const u=String(m||'').trim().toUpperCase();if(MARCAS_FIX[u])return MARCAS_FIX[u];return u.toLowerCase().replace(/(^|[\s\/-])([a-zà-ú])/g,(x,a,b)=>a+b.toUpperCase());}
function modeloLimpo(m){return String(m||'').replace(/^(VW|GM)\s*-\s*\S+\s*/i,'').trim();}

async function apagarDocSite(docSnap){
  const prefixo=`https://storage.googleapis.com/${bucket.name}/`;
  const fotos=docSnap.data().fotos||[];
  await Promise.all(fotos.filter(url=>url.startsWith(prefixo)).map(url=>bucket.file(url.slice(prefixo.length)).delete().catch(()=>{})));
  await docSnap.ref.delete();
}

exports.vincularEstoquePrincipalAoSite=onDocumentWritten({region:'southamerica-east1',document:'rtcar_estoque_publico/{placa}'},async(event)=>{
  const depois=event.data?.after?.exists?event.data.after.data():null;
  const placa=event.params.placa;
  const ref=db.collection('site_veiculos').doc(placa);
  // Contrato do feed 1.2 (29/10/2026): delete de documento NAO e' venda - e'
  // placa corrigida/preenchida (o app apaga o doc antigo e cria outro com o
  // mesmo evId). Nao mexe no site aqui: a criacao do doc novo migra o carro
  // (aplicarSistemaNoSite) e a passada de 30 min oculta o que sumiu de vez.
  if(!depois)return;
  if(!STATUS_RELEVANTES.includes(depois.status)){
    // Vendido/repasse - apaga de verdade do site (doc + fotos no Storage),
    // pedido da Aline, 01/10/2026: carro vendido nao deve continuar
    // aparecendo. So' apaga se o veiculo realmente veio dessa automacao
    // (origemEstoquePrincipal) ou foi vinculado a esse carro do sistema
    // (placaSistema, vinculo feito pela Aline no admin) - nunca mexe num carro
    // cadastrado manualmente sem vinculo.
    const snap=await ref.get();
    if(snap.exists&&snap.data().origemEstoquePrincipal)await apagarDocSite(snap);
    const vinculados=await db.collection('site_veiculos').where('placaSistema','==',placa).get();
    for(const d of vinculados.docs)await apagarDocSite(d);
    return;
  }
  await aplicarSistemaNoSite(placa,depois);
});

/* 29/10/2026 (pedido da Aline): preco R$ 1 (ou 0/vazio) no sistema = carro
   ainda sem preco final -> site mostra "Consulte o preço". Qualquer outro
   valor vai pro site como esta' no sistema. */
function precoDoSistema(p){
  if(typeof p==='number')return p>1?p:'';
  let s=String(p??'').replace(/[^\d.,]/g,'');
  if(s.includes(','))s=s.replace(/\./g,'').replace(',','.');
  else if(/^\d{1,3}(\.\d{3})+$/.test(s))s=s.replace(/\./g,'');
  const n=parseFloat(s);
  return n>1?n:'';
}
function dadosDoSistema(depois,camposBloqueados,atual){
  const dados={};
  Object.entries(MAPA_CAMPOS).forEach(([origem,destino])=>{
    if(!camposBloqueados.includes(destino)&&depois[origem]!==undefined)dados[destino]=depois[origem];
  });
  if(dados.marca)dados.marca=tituloMarca(dados.marca);
  if(dados.modelo)dados.modelo=modeloLimpo(dados.modelo);
  // cor so' preenche quando o site ainda nao tem (nao troca "Branco" por "BRANCA").
  const extras={ano:[depois.anoFabricacao,depois.anoModelo].filter(Boolean).join('/'),km:String(depois.km||'').replace(/\D/g,''),cor:atual?.cor?'':String(depois.cor||'').trim()};
  Object.entries(extras).forEach(([k,v])=>{if(v&&!camposBloqueados.includes(k))dados[k]=v;});
  if(!camposBloqueados.includes('preco'))dados.preco=precoDoSistema(depois.preco);
  /* 12/12/2026 (Aline): toda vez que o preco BAIXA no sistema, o site mostra "de R$ X por R$ Y"
     (o "de" e' o preco que estava no site). Se o preco voltar a subir ate' o "de" ou acima, o "de" sai.
     "de" digitado a mao no admin (camposBloqueados) nao e' tocado. */
  if(dados.preco!==undefined&&!camposBloqueados.includes('precoDe')&&atual){
    const num=x=>{const n=Number(String(x??'').replace(/[^\d]/g,''));return n>1?n:0;};
    const novo=num(dados.preco),antigo=num(atual.preco),deAtual=num(atual.precoDe);
    if(novo&&antigo&&novo<antigo){dados.precoDe=Math.max(antigo,deAtual);dados.precoDeEm=new Date().toISOString();}
    else if(novo&&deAtual&&novo>=deAtual){dados.precoDe='';}
  }
  // Contrato 1.2: evId (identidade fixa do carro), status do sistema (etiqueta
  // "EM PREPARAÇÃO" no site) e alerta de preco <= FIPE (aviso no admin).
  if(depois.evId)dados.evId=depois.evId;
  // 15/12/2026 (Aline): 'statusSistema' em camposBloqueados = admin tirou o selo EM PREPARACAO (fotos adiantadas); o sistema nao recoloca.
  if(!camposBloqueados.includes('statusSistema'))dados.statusSistema=depois.status||'';
  if(depois.precoAbaixoFipe!==undefined)dados.precoAbaixoFipe=!!depois.precoAbaixoFipe;
  // Contrato 1.3 (16/12/2026, Marcela/Aline): carro que ainda nao chegou na loja -> etiqueta "CHEGANDO" no site.
  dados.aChegar=depois.aChegar===true;
  dados.previsaoChegada=dados.aChegar?String(depois.previsaoChegada||'').slice(0,10):'';
  return dados;
}
/* 03/11/2026 (pedido da Aline): combustivel, cambio, portas e carroceria nao
   vem no feed - ficam na Avaliacao do sistema principal (colecao avaliacoes,
   mesmo projeto Firebase), ligada ao carro pela placa. So' le os campos do
   veiculo (nada do cliente). Carro antigo sem avaliacao continua com o que ja
   tem (Autoconf/admin). Campo editado no admin (camposBloqueados) vence. */
const placaCanon=p=>String(p||'').toUpperCase().replace(/[^A-Z0-9]/g,'');
const PROPULSAO_LEGADO={flex:['flex'],gasolina:['gasolina'],etanol:['flex'],diesel:['diesel'],gnv:['gnv'],hibrido:['hibrido'],hibrido_flex:['hibrido','flex'],eletrico:['eletrico']};
const MARCAS_MOTO=/^(HARLEY|DUCATI|TRIUMPH|KAWASAKI|YAMAHA|KTM|ROYAL ENFIELD)/i;
let tecCache={em:0,mapa:null};
async function tecnicosPorPlaca(){
  if(tecCache.mapa&&Date.now()-tecCache.em<5*60*1000)return tecCache.mapa;
  const mapa={};
  const cfg=await db.collection('rtcar').doc('config').get();
  if(cfg.exists&&cfg.data().avModo==='colecao'){
    const s=await db.collection('avaliacoes').select('veiculo.pl','veiculo.combustiveis','veiculo.propulsao','veiculo.portas','veiculo.cambio','veiculo.carroceria','veiculo.opcionais').get();
    s.docs.forEach(d=>{ // ordem do id: a avaliacao mais nova da mesma placa fica por ultimo e vence
      const v=d.data().veiculo||{},p=placaCanon(v.pl);
      if(!p)return;
      const comb=Array.isArray(v.combustiveis)?v.combustiveis:(PROPULSAO_LEGADO[v.propulsao]||[]);
      mapa[p]={avId:d.id,combustiveis:comb,portas:v.portas||'',cambio:v.cambio||'',carroceria:v.carroceria||'',opcionais:opcionaisDaAvaliacao(v.opcionais)};
    });
  }
  tecCache={em:Date.now(),mapa};
  return mapa;
}
// 09/12/2026 (Aline): opcionais marcados pelo Jean na etapa "Dados do Veiculo" da avaliacao
// vao para o site (e dali para a folha de preco). Mesma lista/ordem do AV_OPCIONAIS do sistema (dev.html).
const OPCIONAIS_AVALIACAO=[['ac','Ar-condicionado'],['airbag','Airbag'],['trio','Trio elétrico'],['dirhid','Direção hidráulica'],['direl','Direção elétrica'],
  ['abs','Freios ABS'],['turbo','Turbo'],['blindado','Blindado'],['neblinaF','Farol de neblina'],['teto','Teto solar'],['tetoPan','Teto panorâmico'],
  ['vidros','Vidros elétricos'],['travas','Travas elétricas'],['alarme','Alarme'],['cambioAut','Câmbio automático'],['desemb','Desembaçador traseiro'],
  ['rodasLiga','Rodas de liga leve'],['couro','Bancos de couro'],['multimidia','Central multimídia'],['carplay','CarPlay / Android Auto'],['bluetooth','Bluetooth'],
  ['cameraRe','Câmera de ré'],['sensorEst','Sensor de estacionamento'],['pilotoAut','Piloto automático'],['chavePres','Chave presencial'],['partidaBot','Partida por botão'],
  ['arDigital','Ar-condicionado digital'],['volanteMult','Volante multifuncional'],['computador','Computador de bordo'],['farolLed','Farol de LED'],
  ['bancoEl','Banco elétrico'],['tracao4x4','Tração 4x4'],['seteLug','7 lugares'],['carregInd','Carregador por indução']];
function opcionaisDaAvaliacao(o){
  if(!o||typeof o!=='object')return [];
  return OPCIONAIS_AVALIACAO.filter(([k])=>o[k]===true).map(([,nome])=>nome);
}
// A avaliacao nova ja' nasce com Flex marcado: Flex junto com outro = o outro
// foi o escolhido de verdade (ex.: Mercedes A200 "flex+gasolina" = Gasolina).
function combustivelSite(lista){
  const c=new Set(lista||[]);
  if(c.has('hibrido')||(c.has('eletrico')&&(c.has('gasolina')||c.has('flex'))))return 'Híbrido';
  if(c.has('eletrico'))return 'Elétrico';
  if(c.has('diesel'))return 'Diesel';
  if(c.has('gasolina'))return 'Gasolina';
  if(c.has('flex'))return 'Flex';
  return '';
}
function dadosTecnicos(tec,depois,bloq,atual){
  const dados={};
  if(!tec)return dados;
  const nomeCarro=`${depois.modelo||''} ${depois.versao||''}`.toUpperCase();
  // "HIBRIDO"/"(HÍB.)" no nome do carro vence (ex.: Haval H6 GT ficou so' com o Flex padrao na avaliacao)
  const comb=/H[IÍ]BRID|(H[IÍ]B.?)/.test(nomeCarro)?'Híbrido':combustivelSite(tec.combustiveis);
  if(comb&&!bloq.includes('combustivel'))dados.combustivel=comb;
  // 'manual' tambem e' o padrao da avaliacao nova (esquecem de trocar): o nome da
  // versao no sistema vence ('AUT.', 'CVT' = automatico; 'MEC.' = manual), e
  // 'manual' da avaliacao so' preenche quando o site nao tem cambio.
  const pelaVersao=/\b(AUT|AUTOM[AÁ]TIC[OA]|CVT|DSG|TIPTRONIC)\b/.test(nomeCarro)?'Automático':/\b(MEC|MANUAL)\b/.test(nomeCarro)?'Manual':'';
  const camb=pelaVersao||((tec.cambio==='automatico'||tec.cambio==='cvt')?'Automático':(tec.cambio==='manual'&&!atual?.cambio?'Manual':''));
  if(camb&&!bloq.includes('cambio'))dados.cambio=camb;
  if(tec.portas&&!MARCAS_MOTO.test(String(depois.marca||''))&&!bloq.includes('portas'))dados.portas=Number(tec.portas)||'';
  if(tec.carroceria&&!bloq.includes('carroceria'))dados.carroceria=tec.carroceria;
  // Opcionais: a avaliacao vence quando tem algum marcado. So' nao mexe se alguem editou
  // os opcionais a mao no admin do site (trava 'opcionais' sem opcionaisFonte).
  // Os copiados do Autoconf em 09/12/2026 (opcionaisFonte 'Autoconf...') sao trocados.
  const opcAv=tec.opcionais||[];
  const opcManual=bloq.includes('opcionais')&&!atual?.opcionaisFonte;
  if(opcAv.length&&!opcManual){dados.opcionais=opcAv;dados.opcionaisFonte='avaliacao';}
  dados.combustiveisSistema=tec.combustiveis||[];
  dados.avaliacaoId=tec.avId;
  return dados;
}
const mudou=(atual,dados)=>Object.entries(dados).some(([k,v])=>String(atual?.[k]??'')!==String(v??''));

async function aplicarSistemaNoSite(placa,depois){
  const ref=db.collection('site_veiculos').doc(placa);
  const existenteSnap=await ref.get();
  let existente=existenteSnap.exists?existenteSnap.data():null;

  // Placa mudou no sistema (mesmo evId, doc com outra chave): leva o carro do
  // site inteiro (fotos, edicoes, oculto) pra chave nova em vez de criar um
  // carro novo sem foto, e aponta as copias do Autoconf pra placa nova.
  if(!existente&&depois.evId){
    const antigos=await db.collection('site_veiculos').where('evId','==',depois.evId).get();
    const antigo=antigos.docs.find(d=>d.id!==placa&&d.data().origemEstoquePrincipal);
    if(antigo){
      existente={...antigo.data()};
      if(existente.ocultoPorSaida){existente.oculto=false;existente.ocultoPorSaida=false;}
      existente.migradoDe=antigo.id;
      await ref.set(existente);
      const copias=await db.collection('site_veiculos').where('placaSistema','==',antigo.id).get();
      for(const c of copias.docs)await c.ref.set({placaSistema:placa},{merge:true});
      const escondidos=await db.collection('site_veiculos').where('ocultoPorVinculo','==',antigo.id).get();
      for(const c of escondidos.docs)if(c.id!==placa)await c.ref.set({ocultoPorVinculo:placa},{merge:true});
      await antigo.ref.delete(); // so' o doc - as fotos sao as mesmas URLs, agora no doc novo
    }
  }

  // 26/11/2026 (Aline): o preco vem SEMPRE do sistema (quem precifica e' o Rafa la').
  // Acaba a regra de 30/10 "carro novo entra sem preco": carro que ficou travado
  // so' por ela (precoManual e preco ainda vazio) volta a receber o preco do sistema.
  // Preco digitado a mao no admin (preco preenchido) continua valendo.
  if(existente&&existente.precoManual&&!String(existente.preco||'').trim()){
    existente={...existente,precoManual:false,camposBloqueados:(existente.camposBloqueados||[]).filter(c=>c!=='preco')};
    await ref.set({precoManual:false,camposBloqueados:existente.camposBloqueados},{merge:true});
  }
  const tec=(await tecnicosPorPlaca())[placaCanon(depois.placa||placa)];
  const dados={...dadosDoSistema(depois,existente?.camposBloqueados||[],existente),...dadosTecnicos(tec,depois,existente?.camposBloqueados||[],existente)};
  dados.origemEstoquePrincipal=true;
  // Carro que a passada de 30 min tinha ocultado por ter sumido do sistema e voltou.
  if(existente?.ocultoPorSaida){dados.oculto=false;dados.ocultoPorSaida=false;}

  if(!existente){
    // Veiculo novo: comeca visivel, sem foto (site mostra "Em preparacao"
    // sozinho), nenhum campo travado ainda.
    dados.oculto=false;
    dados.opcionais=[];
    // 08/12/2026: fotos que ja subiram pelo SUBIR FOTOS da etapa Fotos do sistema
    // (fotos_estoque/{placa}, ver fotos-estoque.js) entram junto com o carro.
    const fe=await db.collection('fotos_estoque').doc(placa).get();
    const fotosSistema=fe.exists?(fe.data().fotos||[]).map(x=>typeof x==='string'?x:x&&x.url).filter(Boolean):[];
    dados.fotos=fotosSistema;
    dados.fotosBloqueadas=fotosSistema.length>0;
    if(fotosSistema.length)dados.fotosDoSistema=true;
    // (26/11/2026: carro novo entra com o preco do sistema - R$ 1 continua "Consulte o preço")
  }
  if(!existente||mudou(existente,dados)){
    // 26/11/2026: o carro pode ter virado repasse/vendido enquanto esta funcao
    // rodava (a passada de 30 min le a lista antes). Sem essa conferencia, o
    // gatilho apagava o carro do site e esta gravacao recriava um pedaco dele
    // (foi o que aconteceu com o Mobi QIU3497: voltou ao site sem fotos e derrubou a pagina).
    const agora=await db.collection('rtcar_estoque_publico').doc(placa).get();
    if(!agora.exists||!STATUS_RELEVANTES.includes(agora.data().status))return;
    if(existente&&!(await ref.get()).exists)return;
    dados.sincronizadoEstoqueEm=new Date().toISOString();
    await ref.set(dados,{merge:true});
  }

  // 29/10/2026: a copia que veio do Autoconf (placaSistema) e' a que aparece
  // no site no lugar desse doc - recebe o mesmo preco/km/ano/cor do sistema
  // (marca/modelo/versao e fotos dela continuam como estao).
  const precoManual=!!(existente&&existente.precoManual);
  const vinculados=await db.collection('site_veiculos').where('placaSistema','==',placa).get();
  for(const d of vinculados.docs){
    let atual=d.data();
    // 26/11/2026: copia travada so' pela regra antiga "sem preco" volta a receber o preco do sistema
    if(!precoManual&&atual.precoManual&&!String(atual.preco||'').trim()){
      atual={...atual,precoManual:false,camposBloqueados:(atual.camposBloqueados||[]).filter(c=>c!=='preco')};
      await d.ref.set({precoManual:false,camposBloqueados:atual.camposBloqueados},{merge:true});
    }
    const dc={...dadosDoSistema(depois,atual.camposBloqueados||[],atual),...dadosTecnicos(tec,depois,atual.camposBloqueados||[],atual)};
    delete dc.marca;delete dc.modelo;delete dc.versao;
    // Carro com preco so' manual: a copia tambem nao recebe o do sistema, e a
    // que ainda nao teve o preco editado no admin perde o preco do Autoconf.
    if(precoManual){
      delete dc.preco;
      if(!(atual.camposBloqueados||[]).includes('preco')){dc.preco='';dc.camposBloqueados=[...(atual.camposBloqueados||[]),'preco'];dc.precoManual=true;}
    }
    if(mudou(atual,dc)){dc.sincronizadoEstoqueEm=new Date().toISOString();await d.ref.set(dc,{merge:true});}
  }
}

// Passada geral a cada 30 min: acerta os carros que ja estavam no site antes
// dessa regra (o gatilho acima so' roda quando o carro muda no sistema).
exports.siteSincronizarComSistema=onSchedule({region:'southamerica-east1',schedule:'every 30 minutes',timeZone:'America/Sao_Paulo',timeoutSeconds:300},async()=>{
  const snap=await db.collection('rtcar_estoque_publico').where('status','in',STATUS_RELEVANTES).get();
  for(const d of snap.docs)await aplicarSistemaNoSite(d.id,d.data());

  // Carro do sistema que esta' no site mas nao existe mais no feed (nem com
  // outra placa, pelo evId) - foi excluido no sistema. Oculta (nao apaga):
  // se voltar, aparece de novo sozinho.
  const ativosId=new Set(snap.docs.map(d=>d.id));
  const ativosEv=new Set(snap.docs.map(d=>d.data().evId).filter(Boolean));
  const site=await db.collection('site_veiculos').where('origemEstoquePrincipal','==',true).get();
  for(const d of site.docs){
    const v=d.data();
    if(v.oculto||ativosId.has(d.id)||(v.evId&&ativosEv.has(v.evId)))continue;
    const noFeed=await db.collection('rtcar_estoque_publico').doc(d.id).get();
    if(noFeed.exists)continue; // vendido/repasse: o gatilho ja' cuida
    await d.ref.set({oculto:true,ocultoPorSaida:true,saiuDoSistemaEm:new Date().toISOString()},{merge:true});
  }
});
