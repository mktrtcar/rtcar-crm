const {onRequest} = require('firebase-functions/v2/https');
const {onSchedule} = require('firebase-functions/v2/scheduler');
const admin = require('firebase-admin');
if(!admin.apps.length)admin.initializeApp();
const db = admin.firestore();

const LITORAL_BASE='http://www.litoralcar.com.br/webserver';
const COD_LOJA=process.env.LITORALCAR_COD_LOJA;
function headersLitoral(){
  return{
    Username:process.env.LITORALCAR_USERNAME,
    Password:process.env.LITORALCAR_PASSWORD,
    Accept:'application/json',
    'Accept-Charset':'UTF-8',
    'Content-Type':'application/json',
    /* Sem um User-Agent de navegador, o WAF da LitoralCar (GoCache) responde
       com uma pagina de desafio/recaptcha em vez da API - descoberto testando
       a integracao em 11/09/2026. */
    'User-Agent':'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
  };
}

/* Emails com papel de gestor no CRM (mesmo criterio de isManager() no
   frontend: master/coordenadora/dev) - unica validacao de quem pode acionar
   a publicacao de estoque/consulta de referencias na LitoralCar. */
const EMAILS_GESTOR=['contato@rtcar.com.br','marcela@rtcar.com.br','rafael@rtcar.com.br','tiago@rtcar.com.br','milena@rtcar.com.br','rubens@rtcar.com.br','samuelrtcar@gmail.com']; // Samuel (assistente de marketing, 27/11/2026): publica anuncios e mexe no site

async function exigirGestor(req){
  const auth=req.headers.authorization||'';
  const token=auth.startsWith('Bearer ')?auth.slice(7):null;
  if(!token){const e=new Error('Não autenticado');e.status=401;throw e;}
  const decoded=await admin.auth().verifyIdToken(token);
  if(!decoded.email||!EMAILS_GESTOR.includes(decoded.email.toLowerCase())){
    const e=new Error('Sem permissão');e.status=403;throw e;
  }
  return decoded;
}

// Cabecalho HTTP so aceita ASCII de verdade - qualquer acento (ex: "Elétrico",
// "Camionetes") no JSON mandado via header "Content" faz a LitoralCar
// responder o MESMO erro generico "Parametro 'veiculos' invalido ou nao
// encontrado" (nao consegue nem parsear o header) - achado pela Aline,
// 19/09/2026, publicando um Volvo hibrido ("Gasolina/Elétrico"). Sem tocar
// no acento em si (continua UTF-8 normal no corpo/no nosso banco), so troca
// cada caractere fora do ASCII por escape \uXXXX antes de colocar no
// header - isso e' JSON 100% valido, a LitoralCar decodifica de volta pro
// mesmo caractere igualzinho.
function jsonAsciiSafe(obj){
  return JSON.stringify(obj).replace(/[-￿]/g,c=>'\\u'+('0000'+c.charCodeAt(0).toString(16)).slice(-4));
}
// Limite seguro do header Content (Apache costuma aceitar ~8 KB por campo)
const LIMITE_HEADER=7000;
// Sequencia propria de cod_importacao (identifica o anuncio do nosso lado)
async function proximoCodImportacao(){
  const seqRef=db.collection('litoralcar_config').doc('seq');
  return db.runTransaction(async tx=>{
    const s=await tx.get(seqRef);
    const proximo=((s.exists&&s.data().veiculoSeq)||0)+1;
    tx.set(seqRef,{veiculoSeq:proximo},{merge:true});
    return proximo;
  });
}
async function litoralFetch(acao,metodo,parametro,body){
  const partes=[LITORAL_BASE,acao,metodo];
  if(parametro!==undefined&&parametro!==null)partes.push(parametro);
  partes.push(COD_LOJA);
  const tipo={buscar:'GET',salvar:'POST',alterar:'PUT',excluir:'DELETE'}[acao];
  const headers=headersLitoral();
  // A doc da LitoralCar chama isso de "(Header) Content" - nao e' o corpo
  // (body) da requisicao como toda API normal, e' literalmente um HEADER
  // HTTP chamado "Content" carregando o JSON. Mandar so no body (como
  // qualquer API REST comum faria) fazia a LitoralCar responder "Parametro
  // 'veiculos' invalido ou nao encontrado" - ela nunca olhava o body
  // (achado pela Aline, 16/09/2026, testando publicar de verdade).
  if(body)headers.Content=jsonAsciiSafe(body);
  const resp=await fetch(partes.join('/'),{method:tipo,headers,body:body?JSON.stringify(body):undefined});
  const texto=await resp.text();
  let json;try{json=JSON.parse(texto);}catch{json={raw:texto};}
  return{status:resp.status,body:json};
}

/* Cores da nossa base vem no feminino (Branca, Preta, Vermelha...) mas a
   LitoralCar so aceita a lista fixa deles, toda no masculino (Branco,
   Preto, Vermelho...) - sem isso a cor nunca bate e o veiculo e' recusado. */
const COR_FEMININO_PARA_LITORAL={branca:'Branco',preta:'Preto',vermelha:'Vermelho',amarela:'Amarelo',dourada:'Dourado',roxa:'Roxo',prateada:'Prata'};
function normalizarCor(cor,listaValida){
  if(!cor)return null;
  const alvo=cor.trim().toLowerCase();
  const direta=listaValida.find(v=>v.toLowerCase()===alvo);
  if(direta)return direta;
  const viaMapa=COR_FEMININO_PARA_LITORAL[alvo];
  if(viaMapa){const m=listaValida.find(v=>v.toLowerCase()===viaMapa.toLowerCase());if(m)return m;}
  return null;
}
function parseValorBR(s){
  if(s===undefined||s===null||s==='')return null;
  const n=parseFloat(String(s).replace(/\./g,'').replace(',','.'));
  return isNaN(n)?null:n;
}
function parseKm(s){
  const n=parseInt(String(s||'').replace(/\D/g,''),10);
  return isNaN(n)?0:n;
}
function limparPlaca(p){
  return String(p||'').replace(/[^A-Za-z0-9]/g,'').toUpperCase();
}

/* Fotos: hoje (16/09/2026) as fotos reais dos carros ficam cadastradas no
   Autoconf (inseridas manualmente por lá) - o site novo (site-publico) ja
   baixou copia real de cada uma pra hospedagem propria (nao depende mais
   do CDN do Autoconf, que para de funcionar quando a assinatura for
   cancelada). Por enquanto usamos esse catalogo (so 55 veiculos, extraidos
   uma vez em 07/09) pra achar por aproximacao (marca+modelo, desempate por
   km) o veiculo equivalente e pegar as fotos JA HOSPEDADAS NO NOSSO SITE -
   pedido da Aline: "por enquanto pode puxar do Autoconf [via esse
   catalogo], quando desabilitar vai puxar direto do nosso site proprio"
   (ja fica assim desde já, sem depender do Autoconf ao vivo). Quando o
   site tiver populacao automatica de verdade (Fase 2 do site-publico),
   so trocar SITE_ESTOQUE_URL. */
/* 02/10/2026: o catalogo agora vem direto do Firestore (site_veiculos), ou
   seja, as fotos/edicoes que a Aline faz no admin do site valem aqui tambem.
   Cache de 30s so' pra um lote de publicacao nao reler tudo a cada carro. */
let _catalogoSiteCache=null,_catalogoSiteEm=0;
async function catalogoSite(){
  if(_catalogoSiteCache&&Date.now()-_catalogoSiteEm<30000)return _catalogoSiteCache;
  try{
    const snap=await db.collection('site_veiculos').get();
    _catalogoSiteCache=snap.docs.map(d=>({id:d.id,...d.data()})).filter(v=>!v.oculto);
    _catalogoSiteEm=Date.now();
  }catch(e){
    console.error('Erro ao buscar catalogo do site para fotos:',e);
    _catalogoSiteCache=[];
  }
  return _catalogoSiteCache;
}
function normalizarTextoLitoral(s){return String(s||'').toUpperCase().normalize('NFD').replace(/[̀-ͯ]/g,'').trim();}
// Marca do sistema vem como "VW - VOLKSWAGEN", "GM - CHEVROLET", "MERCEDES-BENZ";
// no site/Autoconf, "VolksWagen", "Chevrolet", "Mercedes". Basta uma palavra em comum.
function mesmaMarca(a,b){
  const pa=normalizarTextoLitoral(a).split(/[^A-Z0-9]+/).filter(p=>p.length>1);
  const pb=new Set(normalizarTextoLitoral(b).split(/[^A-Z0-9]+/).filter(p=>p.length>1));
  return pa.some(p=>pb.has(p));
}

/* Fallback ao vivo: o catalogo estatico (catalogoSite) so tem 55 carros de
   uma extracao unica em 07/09 - muita coisa do estoque atual nao esta la
   (achado 16/09/2026: HB20 BEO-4H98 publicou sem foto por isso). Em vez de
   esperar o site ser recatalogado (tarefa grande, de outra sessao), busca
   direto na listagem publica do Autoconf ao vivo pra achar QUALQUER
   veiculo atual por marca+modelo, e usa o link de foto deles mesmo
   (pedido da Aline: "por enquanto pode puxar do Autoconf"). Cache de 15min
   em memoria por instancia, pra nao rescanear tudo a cada publicacao. */
const AUTOCONF_ESTOQUE_URL='https://rtcar.com.br/estoque';
const AUTOCONF_POR_PAGINA=18;
const AUTOCONF_MAX_PAGINAS=12;
const AUTOCONF_CACHE_TTL_MS=15*60*1000;
let _catalogoAoVivoCache=null,_catalogoAoVivoQuando=0;
function extrairCardsAutoconf(html){
  const veiculos=[];
  // /carros/ e /motos/ (29/10/2026: as Harleys ficam em /motos/ no Autoconf)
  const regex=/<div class="card card-car\s*">[\s\S]*?<a href="(https:\/\/rtcar\.com\.br\/(?:carros|motos)\/[^"]+)"[^>]*>[\s\S]*?<h3[^>]*>([^<]+)<span[^>]*>([^<]+)<\/span><\/h3>/g;
  let m;
  while((m=regex.exec(html)))veiculos.push({pagina:m[1],marca:m[2].trim(),modelo:m[3].trim()});
  return veiculos;
}
/* 16/11/2026: o site do Autoconf (rtcar.com.br) virou Next.js - a pagina
   nao traz mais o array "photos" nem os cards no HTML (so' 1 foto). No dia
   14/11 a rotina de fotos achou so' essa 1 e trocou as galerias inteiras do
   site por 1 foto. Agora le' a API publica do proprio site do Autoconf:
   /api/veiculo?id=ID (fotos, km) e /api/stock (catalogo). O HTML antigo fica
   so' de reserva. */
const AUTOCONF_API='https://rtcar.com.br/api';
async function autoconfApi(caminho){
  const controller=new AbortController();const timeout=setTimeout(()=>controller.abort(),10000);
  try{const r=await fetch(AUTOCONF_API+caminho,{headers:{'User-Agent':'Mozilla/5.0',Accept:'application/json'},signal:controller.signal});
    if(!r.ok)return null;return await r.json();}
  catch(e){console.error('autoconfApi '+caminho,e.message||e);return null;}
  finally{clearTimeout(timeout);}
}
async function veiculoAutoconfApi(id){const j=await autoconfApi('/veiculo?id='+encodeURIComponent(id));return j&&String(j.id)===String(id)?j:null;}
async function catalogoAutoconfApi(){
  const todos=[];
  for(let p=1;p<=20;p++){
    const j=await autoconfApi('/stock?pagina='+p+'&registros_por_pagina=100');
    if(!j||!Array.isArray(j.data))return todos.length?todos:null;
    for(const v of j.data)todos.push({pagina:'https://rtcar.com.br/'+(v.tipo_slug==='motos'?'motos':'carros')+'/'+v.marca_slug+'/'+v.modelo_slug+'/'+v.anomodelo+'/'+v.id,marca:String(v.marca_nome||'').trim(),modelo:String(v.modelopai_nome||'').trim(),km:Number(v.km)||0});
    if(!j.total_paginas||p>=j.total_paginas)break;
  }
  return todos;
}
async function buscarCatalogoAoVivo(){
  if(_catalogoAoVivoCache&&(Date.now()-_catalogoAoVivoQuando)<AUTOCONF_CACHE_TTL_MS)return _catalogoAoVivoCache;
  const daApi=await catalogoAutoconfApi();
  if(daApi&&daApi.length){_catalogoAoVivoCache=daApi;_catalogoAoVivoQuando=Date.now();return daApi;}
  const todos=[];
  try{
    for(let pagina=1;pagina<=AUTOCONF_MAX_PAGINAS;pagina++){
      const controller=new AbortController();
      const timeout=setTimeout(()=>controller.abort(),8000);
      let html;
      try{
        const r=await fetch(`${AUTOCONF_ESTOQUE_URL}?registros_por_pagina=${AUTOCONF_POR_PAGINA}&pagina=${pagina}`,{headers:{'User-Agent':'Mozilla/5.0'},signal:controller.signal});
        if(!r.ok)break;
        html=await r.text();
      }finally{clearTimeout(timeout);}
      const veiculos=extrairCardsAutoconf(html);
      if(!veiculos.length)break;
      todos.push(...veiculos);
    }
    _catalogoAoVivoCache=todos;_catalogoAoVivoQuando=Date.now();
  }catch(e){
    console.error('Erro ao buscar catalogo ao vivo do Autoconf:',e);
    if(!_catalogoAoVivoCache)_catalogoAoVivoCache=[];
  }
  return _catalogoAoVivoCache;
}
function extrairIdDaPaginaAutoconf(pagina){const m=String(pagina||'').match(/\/(\d+)\/?$/);return m?m[1]:null;}
async function fotosDaPaginaAutoconf(pagina){
  const id=extrairIdDaPaginaAutoconf(pagina);
  if(!id)return[];
  const api=await veiculoAutoconfApi(id);
  if(api){const urls=(api.fotos||[]).map(f=>f&&(f.url||f.photo_url)).filter(Boolean);if(urls.length)return urls;}
  try{
    const controller=new AbortController();
    const timeout=setTimeout(()=>controller.abort(),8000);
    let html;
    try{
      const r=await fetch(pagina,{headers:{'User-Agent':'Mozilla/5.0'},signal:controller.signal});
      if(!r.ok)return[];
      html=await r.text();
    }finally{clearTimeout(timeout);}
    /* A pagina so renderiza <img> pra um punhado de fotos (as visiveis de
       cara, sem precisar rolar) - as outras ficam SO dentro de um array JS
       "let photos = [...]" (usado pela galeria/lightbox), com barras
       escapadas ("\/") - por isso um regex procurando "veiculos/fotos/..."
       com barra normal so achava essas poucas primeiras e nunca as 14 que
       existem de verdade (achado pela Aline, 17/09/2026: publicou e so
       vieram 5 fotos, o Autoconf tinha 14). Path pega o array "photos" e
       usa o campo "url" (original no S3, sem proxy de resize/filtro - mais
       seguro ainda contra o bloqueio do WAF da LitoralCar). */
    const idxArray=html.search(/(?:var|let|const)\s+photos\s*=\s*\[/);
    if(idxArray>=0){
      const inicio=html.indexOf('[',idxArray);
      const fim=html.indexOf('];',inicio);
      if(fim>inicio){
        try{
          const photos=JSON.parse(html.slice(inicio,fim+1));
          const urls=photos.map(p=>p&&p.url).filter(Boolean);
          if(urls.length)return urls;
        }catch(e){
          console.error('Erro ao parsear array "photos" da pagina do Autoconf:',e);
        }
      }
    }
    // Fallback: se o formato da pagina mudar e o array "photos" sumir/nao
    // parsear, tenta pegar ao menos as fotos visiveis no <img> da pagina.
    const regex=new RegExp(`veiculos/fotos/${id}/([a-f0-9-]+)\\.jpg`,'g');
    const hashes=new Set();
    let m;while((m=regex.exec(html)))hashes.add(m[1]);
    /* SEM "filters:format(jpg)/" no path - a imagem carrega igual (testado,
       mesmo byte a byte), mas o WAF da LitoralCar (GoCache) bloqueia com
       403 "Acesso Bloqueado" qualquer foto cuja URL tenha ":" e "()" no
       caminho (achado pela Aline, 17/09/2026, republicando o HB20 depois
       do fix de fotos ao vivo - o proprio veiculo sem foto nenhuma
       publicava normal, com foto do Autoconf sempre dava erro). */
    return[...hashes].map(h=>`https://resized-images.autoconf.com.br/810x608/veiculos/fotos/${id}/${h}.jpg`);
  }catch(e){
    console.error('Erro ao buscar fotos da pagina do veiculo no Autoconf:',e);
    return[];
  }
}
// Km do carro principal da pagina do Autoconf ("... KM: 114443 km." no texto
// de apresentacao) - a pagina tambem lista km de OUTROS carros (relacionados),
// por isso nao serve pegar qualquer "NNN km".
async function kmDaPaginaAutoconf(pagina){
  const id=extrairIdDaPaginaAutoconf(pagina);
  if(id){const api=await veiculoAutoconfApi(id);if(api&&Number(api.km))return Number(api.km);}
  try{
    const controller=new AbortController();
    const timeout=setTimeout(()=>controller.abort(),8000);
    try{
      const r=await fetch(pagina,{headers:{'User-Agent':'Mozilla/5.0'},signal:controller.signal});
      if(!r.ok)return 0;
      const m=(await r.text()).match(/KM:\s*([\d.]+)\s*km/i);
      return m?parseKm(m[1]):0;
    }finally{clearTimeout(timeout);}
  }catch(e){
    return 0;
  }
}
/* 29/10/2026 (achado pela Aline): pegava o PRIMEIRO carro do Autoconf com a
   mesma marca+modelo - um Onix 2016 sem foto ia sair com as fotos do Onix
   Hatch 2025. Agora so' aceita se o km da pagina bater com o do sistema
   (mesma tolerancia do catalogo do site); sem km pra comparar, nao arrisca. */
async function fotosAoVivoAutoconf(v){
  const pagina=await paginaAoVivoAutoconf(v);
  return pagina?fotosDaPaginaAutoconf(pagina):[];
}
// Pagina do anuncio do MESMO carro no Autoconf (marca+modelo e km ate 6.000 de diferenca).
async function paginaAoVivoAutoconf(v){
  const catalogo=await buscarCatalogoAoVivo();
  const marcaAlvo=normalizarTextoLitoral(v.marca),modeloAlvo=normalizarTextoLitoral(v.modelo);
  const kmAlvo=parseKm(v.km);
  if(!marcaAlvo||!modeloAlvo||!kmAlvo)return null;
  const daMarca=catalogo.filter(c=>mesmaMarca(normalizarTextoLitoral(c.marca),marcaAlvo));
  const mesmoModelo=c=>{const modeloC=normalizarTextoLitoral(c.modelo);return modeloC.includes(modeloAlvo)||modeloAlvo.includes(modeloC);};
  for(const c of daMarca.filter(mesmoModelo)){
    const kmC=await kmDaPaginaAutoconf(c.pagina);
    if(kmC&&Math.abs(kmC-kmAlvo)<=6000)return c.pagina;
  }
  // 29/10/2026: modelo cadastrado diferente nos dois lados (Harley XR 1200X
  // esta' no sistema como modelo "DAVISON") - aceita a mesma marca so' com km
  // quase igual (ate 500 km), e nunca pra carro de km baixo (0 km).
  if(kmAlvo<1000)return null;
  for(const c of daMarca.filter(c=>!mesmoModelo(c))){
    const kmC=await kmDaPaginaAutoconf(c.pagina);
    if(kmC&&Math.abs(kmC-kmAlvo)<=500)return c.pagina;
  }
  return null;
}

// Imagem padrao "Em preparação" (arte da Aline, 29/10/2026) - usada quando
// nao ha nenhuma foto DO PROPRIO carro; trocada pelas fotos reais no proximo
// "Atualizar publicados" depois que elas forem anexadas no admin do site.
const FOTO_EM_PREPARACAO='https://rtcar-site.web.app/fotos/em-preparacao.jpg';

async function fotosParaVeiculo(v){
  const fotos=await fotosDoProprioVeiculo(v);
  return fotos.length?fotos:[FOTO_EM_PREPARACAO];
}
async function fotosDoProprioVeiculo(v){
  const catalogo=await catalogoSite();
  // 0 km fora do estoque (06/11/2026): so' existe no site - fotos do proprio card
  if(v.zeroKmSiteId){const c=catalogo.find(x=>String(x.id)===String(v.zeroKmSiteId));return(c&&c.fotos)||[];}
  // 1) Mesmo carro no site: criado pelo sistema (id = placa), vinculado no
  // admin (placaSistema) ou com placaReal informada.
  const placaAlvo=limparPlaca(v.placa);
  const vinculado=catalogo.find(c=>(c.fotos||[]).length&&(limparPlaca(c.id)===placaAlvo||limparPlaca(c.placaSistema)===placaAlvo||limparPlaca(c.placaReal)===placaAlvo));
  if(vinculado)return vinculado.fotos;
  // 2) Aproximacao marca+modelo - so' aceita se o km bate de perto (ate 6.000
  // km de diferenca), pra nunca pegar foto de OUTRO carro do mesmo modelo.
  const marcaAlvo=normalizarTextoLitoral(v.marca),modeloAlvo=normalizarTextoLitoral(v.modelo);
  if(!marcaAlvo||!modeloAlvo)return[];
  const kmAlvo=parseKm(v.km);
  const candidatos=catalogo.filter(c=>{
    if(!(c.fotos||[]).length)return false;
    const marcaC=normalizarTextoLitoral(c.marca),modeloC=normalizarTextoLitoral(c.modelo);
    if(!(mesmaMarca(marcaC,marcaAlvo)&&(modeloC.includes(modeloAlvo)||modeloAlvo.includes(modeloC))))return false;
    const kmC=parseKm(c.km);
    return kmAlvo&&kmC&&Math.abs(kmC-kmAlvo)<=6000;
  });
  if(!candidatos.length)return fotosAoVivoAutoconf(v);
  candidatos.sort((a,b)=>Math.abs(parseKm(a.km)-kmAlvo)-Math.abs(parseKm(b.km)-kmAlvo));
  return candidatos[0].fotos;
}

/* método marcas/modelos usa um "slug" de categoria diferente do valor
   gravado no veículo (ex: categoria "Carro/Camionetas" vira "carro" aqui). */
const CATEGORIA_PARA_SLUG={
  'Caminhão':'caminhao','Carreta':'carreta','Carro/Camionetas':'carro',
  'Implemento Rod.':'implemento-rodoviario','Moto':'moto','Motor home':'motorhome',
  'Náutica':'nautica','Ônibus':'onibus','Quadriciclo/Triciclo':'quadriciclo-triciclo',
  'Trator/Maquinas':'trator-maquina',
};

/* Referências (categorias/cores/combustíveis) pra tela de revisão no CRM
   sugerir/validar os campos que a LitoralCar exige mas nossa base não tem. */
exports.litoralcarReferencias=onRequest({region:'southamerica-east1',cors:true},async(req,res)=>{
  try{
    await exigirGestor(req);
    const[categorias,cores,combustiveis]=await Promise.all([
      litoralFetch('buscar','categorias'),
      litoralFetch('buscar','cores'),
      litoralFetch('buscar','combustiveis'),
    ]);
    res.json({
      categorias:categorias.body.categorias||[],
      cores:cores.body.cores||[],
      combustiveis:combustiveis.body.combustiveis||[],
    });
  }catch(e){
    console.error(e);
    res.status(e.status||500).json({erro:e.message||String(e)});
  }
});

/* Marcas/modelos aceitos pela LitoralCar para uma categoria - usado pra
   deixar o usuário corrigir a versão/modelo certinho antes de publicar
   (pedido da Aline, 14/09/2026: "eu preciso acertar a versão do carro,
   porque senão eu não posso colocar um carro com informação errada" -
   mesma experiência que ela já tem hoje publicando manualmente pelo
   Autoconf, que sugere e deixa corrigir). */
exports.litoralcarMarcasModelos=onRequest({region:'southamerica-east1',cors:true},async(req,res)=>{
  try{
    await exigirGestor(req);
    const categoria=req.query.categoria;
    const slug=CATEGORIA_PARA_SLUG[categoria];
    if(!slug){res.status(400).json({erro:`Categoria "${categoria}" desconhecida`});return;}
    const[marcasR,modelosR]=await Promise.all([
      litoralFetch('buscar','marcas',slug),
      litoralFetch('buscar','modelos',slug),
    ]);
    res.json({
      marcas:marcasR.body.marcas||[],
      modelos:modelosR.body.modelos||[],
    });
  }catch(e){
    console.error(e);
    res.status(e.status||500).json({erro:e.message||String(e)});
  }
});

/* Publica/atualiza o estoque na LitoralCar. Recebe do CRM a lista de
   veículos "disponível" já revisados (categoria e combustível confirmados
   pelo usuário, já que rtcar_estoque_publico não tem esses dois campos).
   cod_importacao é gerado e mantido aqui (coleção litoralcar_veiculos,
   indexada pela placa) pra saber se cada veículo é novo (salvar) ou já
   publicado antes (alterar). */
exports.litoralcarPublicarEstoque=onRequest({region:'southamerica-east1',cors:true,timeoutSeconds:540},async(req,res)=>{
  if(req.method!=='POST'){res.status(405).send('Method not allowed');return;}
  try{
    await exigirGestor(req);
    const veiculos=req.body.veiculos||[];
    if(!veiculos.length){res.status(400).json({erro:'Nenhum veículo enviado'});return;}

    const refs=await Promise.all([litoralFetch('buscar','cores')]);
    const coresValidas=refs[0].body.cores||[];

    const resultados=[];
    const novos=[];
    const alterados=[];
    const porPlaca={};
    const escolhidosPorPlaca={};
    let chaveAtual=''; // chave do nosso registro (placa, ou ZK<id> no 0 km sem placa)

    for(const v of veiculos){
      const placa=limparPlaca(v.placa);
      const cor=normalizarCor(v.cor,coresValidas);
      const ano=parseInt(v.anoModelo,10)||parseInt(v.anoFabricacao,10)||null;
      const valor=parseValorBR(v.preco);
      if(!cor){resultados.push({placa:v.placa,ok:false,erro:`Cor "${v.cor}" não reconhecida pela LitoralCar`});continue;}
      if(!ano){resultados.push({placa:v.placa,ok:false,erro:'Ano ausente/inválido'});continue;}
      if(!valor||valor<=1){resultados.push({placa:v.placa,ok:false,erro:valor===1?'Preço ainda não definido (R$ 1 no sistema)':'Preço ausente/inválido'});continue;}
      if(!v.categoria||!v.combustivel){resultados.push({placa:v.placa,ok:false,erro:'Categoria ou combustível não informado'});continue;}

      const fotos=await fotosParaVeiculo(v);
      const payload={
        categoria:v.categoria,marca:v.marca,modelo:v.modelo,versao:v.versao||'',
        combustivel:v.combustivel,cor,ano,km:parseKm(v.km),placa:v.zeroKmSiteId?'':placa, // 0 km: sem placa
        valor,situacao:'exibir',
      };
      if(fotos.length)payload.fotos=fotos;
      // O JSON vai num HEADER (Content) e o servidor deles recusa header grande
      // ('Size of a request header field exceeds server limit', 05/11/2026,
      // Jaecoo com muitas fotos): corta fotos do fim ate caber.
      while(payload.fotos&&payload.fotos.length>1&&jsonAsciiSafe({veiculos:[payload]}).length>LIMITE_HEADER)payload.fotos.pop();
      porPlaca[placa]=v.placa;
      escolhidosPorPlaca[placa]={categoria:v.categoria,marca:v.marca,modelo:v.modelo,versao:v.versao||'',combustivel:v.combustivel,...(fotos.length&&fotos[0]!==FOTO_EM_PREPARACAO?{fotosUrls:fotos}:{})};

      const mapRef=db.collection('litoralcar_veiculos').doc(placa);
      const mapSnap=await mapRef.get();
      if(mapSnap.exists&&mapSnap.data().codVeiculo){
        alterados.push({x:{...payload,cod_importacao:mapSnap.data().codImportacao,cod_veiculo:mapSnap.data().codVeiculo},chave:placa});
      }else{
        const codImportacao=await proximoCodImportacao();
        novos.push({x:{...payload,cod_importacao:codImportacao},chave:placa});
      }
    }

    async function processarLote(acao,lote){
      if(!lote.length)return;
      const r=await litoralFetch(acao,'estoque',undefined,{veiculos:lote});
      // Log de depuracao - a LitoralCar as vezes muda o formato da resposta
      // de um jeito que nao esperamos, e sem ver o corpo bruto e' impossivel
      // saber o motivo real de uma falha (achado pela Aline, 16/09/2026).
      console.log(`litoralcar ${acao} status=${r.status} body=`,JSON.stringify(r.body));
      /* Com so 1 veiculo no lote, a LitoralCar as vezes devolve "veiculos"
         como objeto solto em vez de array de 1 item (comum em APIs PHP que
         nao forcam array_values() na resposta) - sem isso, o for..of
         quebrava com "itens is not iterable" (achado pela Aline, 16/09/2026,
         publicando 1 carro por vez). */
      let itens=(r.body&&r.body.veiculos)||[];
      if(!Array.isArray(itens))itens=(itens&&typeof itens==='object')?Object.values(itens):[itens];
      for(const item of itens){
        const vlt=item.veiculo||{};
        // Resposta de erro nao traz a placa - com 1 veiculo por chamada, e' a do lote
        const placa=chaveAtual||limparPlaca(vlt.placa)||(lote.length===1?limparPlaca(lote[0].placa):'');
        const ok=/sucesso/i.test(vlt.status||'');
        // Anuncio que sumiu da LitoralCar (excluido la', ou o codigo guardado
        // ficou velho - Tiguans, 05/11/2026): em vez de falhar, publica de novo
        // como anuncio novo (cod_importacao novo) e atualiza o nosso registro.
        if(!ok&&acao==='alterar'&&lote.length===1&&/Nenhum ve[ií]culo encontrado/i.test(vlt.erro||'')){
          await db.collection('litoralcar_veiculos').doc(placa).set({codVeiculo:admin.firestore.FieldValue.delete(),codAntigoSumiu:Number(lote[0].cod_veiculo)||null},{merge:true});
          const {cod_veiculo,...semCod}=lote[0];
          await processarLote('salvar',[{...semCod,cod_importacao:await proximoCodImportacao()}]);
          continue;
        }
        resultados.push({placa:porPlaca[placa]||placa,ok,status:vlt.status,alertas:vlt.alertas||[],debug:ok?undefined:JSON.stringify(item)});
        if(ok&&vlt.cod_veiculo){
          await db.collection('litoralcar_veiculos').doc(placa).set({
            codImportacao:Number(vlt.cod_importacao),
            codVeiculo:Number(vlt.cod_veiculo),
            ultimoEnvio:new Date().toISOString(),
            ...(escolhidosPorPlaca[placa]||{}),
          },{merge:true});
        }
      }
      if(!itens.length){
        // Sem isso, uma resposta 200 num formato inesperado (sem "veiculos")
        // desaparecia sem deixar rastro nenhum pro usuario - virava "falha
        // desconhecida" no CRM sem nenhuma pista real (achado 16/09/2026).
        lote.forEach(x=>resultados.push({placa:porPlaca[x.placa]||x.placa,ok:false,erro:JSON.stringify(r.body)}));
      }
    }

    // Um veiculo por chamada: varios juntos estouram o limite do header (05/11/2026)
    for(const n of novos){chaveAtual=n.chave;await processarLote('salvar',[n.x]);}
    for(const n of alterados){chaveAtual=n.chave;await processarLote('alterar',[n.x]);}

    res.json({resultados});
  }catch(e){
    console.error(e);
    res.status(e.status||500).json({erro:e.message||String(e)});
  }
});

/* Despublica (remove) um veiculo do estoque na LitoralCar - pedido da
   Aline, 16/09/2026: "depois que publica tem que aparecer despublicar,
   se a gente quiser fazer edicao ou nao publicar mais". Doc da LitoralCar
   (metodo estoque, acao excluir): DELETE .../excluir/estoque/cod_loja,
   Header Content = {veiculos:[{cod_importacao,cod_veiculo}]}. So precisa
   dos dois codigos que ja guardamos em litoralcar_veiculos/{placa} desde
   a primeira publicacao. */
exports.litoralcarDespublicarEstoque=onRequest({region:'southamerica-east1',cors:true,timeoutSeconds:300},async(req,res)=>{
  if(req.method!=='POST'){res.status(405).send('Method not allowed');return;}
  try{
    await exigirGestor(req);
    const placa=limparPlaca(req.body.placa);
    if(!placa){res.status(400).json({erro:'Placa não informada'});return;}
    const mapRef=db.collection('litoralcar_veiculos').doc(placa);
    const mapSnap=await mapRef.get();
    if(!mapSnap.exists||!mapSnap.data().codVeiculo){res.status(400).json({erro:'Veículo não está publicado na LitoralCar'});return;}
    const{codImportacao,codVeiculo}=mapSnap.data();
    const r=await litoralFetch('excluir','estoque',undefined,{veiculos:[{cod_importacao:Number(codImportacao),cod_veiculo:Number(codVeiculo)}]});
    console.log(`litoralcar excluir status=${r.status} body=`,JSON.stringify(r.body));
    let itens=(r.body&&r.body.veiculos)||[];
    if(!Array.isArray(itens))itens=(itens&&typeof itens==='object')?Object.values(itens):[itens];
    const item=itens[0];
    const vlt=(item&&item.veiculo)||{};
    const ok=/excluido|excluído/i.test(vlt.status||'');
    if(ok){
      await mapRef.set({codVeiculo:admin.firestore.FieldValue.delete(),ultimaRemocao:new Date().toISOString()},{merge:true});
      res.json({ok:true,status:vlt.status});
    }else{
      res.json({ok:false,status:vlt.status,alertas:vlt.alertas||[],debug:JSON.stringify(item||r.body)});
    }
  }catch(e){
    console.error(e);
    res.status(e.status||500).json({erro:e.message||String(e)});
  }
});

/* Fotos do site (29/10/2026, pedido da Aline - "a Tiguan tem foto no
   Autoconf"): carro que entra no site pelo estoque do sistema chega sem foto
   (vincularEstoquePrincipalAoSite). Enquanto as fotos ainda forem subidas no
   Autoconf, essa rotina copia pro nosso Storage as fotos DO MESMO carro (mesma
   busca por marca+modelo+km usada na LitoralCar) de quem ainda esta sem foto.
   Nunca mexe em carro com foto, nem em quem teve as fotos editadas no admin
   (fotosBloqueadas). */
/* 29/10/2026 (2a parte, Range Rover 437611): alem de quem esta' sem foto,
   tambem acompanha os carros cujas fotos VIERAM do Autoconf (copias antigas
   com "url" do anuncio, ou as que essa rotina mesma trouxe) - se a lista de
   fotos do anuncio mudar la' (sessao de fotos nova), troca aqui tambem.
   fotosBloqueadas (editadas no admin) continua sendo intocavel. */
async function copiarFotosAutoconf(bucket,docId,urls){
  const lote=Date.now().toString(36);
  const fotos=[];
  for(const url of urls){
    try{
      const r=await fetch(url,{headers:{'User-Agent':'Mozilla/5.0'}});
      if(!r.ok)continue;
      const caminho=`veiculos/${docId}/ac-${lote}-${fotos.length+1}.jpg`;
      await bucket.file(caminho).save(Buffer.from(await r.arrayBuffer()),{metadata:{contentType:'image/jpeg'},public:true});
      fotos.push(`https://storage.googleapis.com/${bucket.name}/${caminho}`);
    }catch(e){
      console.error(`sitePuxarFotosAutoconf ${docId}: erro baixando ${url}`,e);
    }
  }
  return fotos;
}
async function apagarFotosAntigas(bucket,docId,antigas,novas){
  const base=`https://storage.googleapis.com/${bucket.name}/`;
  for(const url of antigas)if(url.startsWith(`${base}veiculos/${docId}/`)&&!novas.includes(url))await bucket.file(url.slice(base.length)).delete().catch(()=>{});
}
const ehPaginaAutoconf=u=>/^https:\/\/(www\.)?rtcar\.com\.br\/(carros|motos)\//.test(String(u||''));

exports.sitePuxarFotosAutoconf=onSchedule({region:'southamerica-east1',schedule:'every 30 minutes',timeZone:'America/Sao_Paulo',timeoutSeconds:540,memory:'512MiB'},async()=>{
  // 09/12/2026 (Aline): a RT Car nao usa mais o Autoconf (rtcar.com.br ja' e' o nosso site desde 08/12
  // e o Autoconf vai ser desligado). Fotos vem so' do sistema (fotos_estoque). Rotina desligada.
  if(true)return;
  const bucket=admin.storage().bucket();
  const snap=await db.collection('site_veiculos').get();
  for(const d of snap.docs){
    const v=d.data();
    if(v.oculto||v.fotosBloqueadas)continue;
    // 30/11/2026: carro so' com a arte "Em preparacao" conta como SEM foto - assim que as fotos
    // reais sobem no Autoconf, elas substituem a arte sozinhas (Aline: Wrangler, Kicks, RAV4)
    const semFoto=!(v.fotos||[]).length||!!v.fotoEmPreparacao;
    let pagina=v.fotosAutoconfPagina||(ehPaginaAutoconf(v.url)?v.url:null);
    // carro do sistema: acha o anuncio do mesmo carro no Autoconf
    if(!pagina&&v.origemEstoquePrincipal&&(semFoto||v.fotosDoAutoconfEm)){
      const est=await db.collection('rtcar_estoque_publico').doc(d.id).get();
      if(est.exists)pagina=await paginaAoVivoAutoconf({...est.data(),placa:d.id});
    }
    if(!pagina)continue;
    const origem=await fotosDaPaginaAutoconf(pagina);
    if(!origem.length)continue; // anuncio saiu do ar ou falhou - mantem o que tem
    if(!semFoto&&JSON.stringify(origem)===JSON.stringify(v.fotosAutoconfOrigem||[]))continue;
    const fotos=await copiarFotosAutoconf(bucket,d.id,origem);
    if(fotos.length<Math.min(origem.length,3))continue; // download falhou - tenta na proxima
    await d.ref.set({fotos,fotosAutoconfOrigem:origem,fotosAutoconfPagina:pagina,fotosDoAutoconfEm:new Date().toISOString(),fotoEmPreparacao:false},{merge:true});
    await apagarFotosAntigas(bucket,d.id,(v.fotos||[]).filter(u=>u!==FOTO_EM_PREPARACAO),fotos);
    console.log(`sitePuxarFotosAutoconf ${d.id}: ${fotos.length} foto(s) do Autoconf (${semFoto?'estava sem foto':'fotos mudaram la'})`);
  }
});

/* O que esta' DE FATO no ar na LitoralCar (05/11/2026, pedido da Aline: "tem
   que deixar o botao certo"). O CRM so' sabia dos anuncios que ELE publicou
   (litoralcar_veiculos); anuncio feito por fora (Autoconf/antigo) aparecia
   como "Publicar" e virava duplicado. Le a vitrine publica da loja (a mesma
   que o site deles usa) e, de quebra, tenta a API (buscar/estoque) pra ver se
   ela devolve placa/cod_importacao - so' leitura. */
exports.litoralcarNoAr=onRequest({region:'southamerica-east1',cors:true,timeoutSeconds:120},async(req,res)=>{
  try{
    await exigirGestor(req);
    const anuncios=[];
    for(let off=0;off<600;off+=15){
      const r=await fetch('https://www.litoralcar.com.br/site/acoesFiltro.php?envio=buscarEstoque',{method:'POST',
        headers:{'Content-Type':'application/x-www-form-urlencoded','User-Agent':headersLitoral()['User-Agent']},
        body:`cod_loja=${COD_LOJA}&limite=15&limitePaginacao=${off}`});
      const j=await r.json().catch(()=>[]);
      const itens=(Array.isArray(j)?j:[]).flat();
      let novo=0;
      for(const x of itens){if(x&&x.cod_veiculo&&!anuncios.find(a=>a.cod===String(x.cod_veiculo))){novo++;
        anuncios.push({cod:String(x.cod_veiculo),marca:x.marca,modelo:x.modelo,versao:x.versao,ano:String(x.ano||''),km:x.km,valor:Number(x.valor)||0,finalPlaca:String(x.final_placa||''),combustivel:x.combustivel});}}
      if(!novo)break;
    }
    let api=null;
    // A API (buscar/estoque) devolve TODOS os anuncios da loja com cod_importacao
    // (inclusive os feitos pelo Autoconf) - e' o que permite identificar pela
    // placa e excluir duplicados. Se responder, completa cada anuncio.
    try{
      const r=await litoralFetch('buscar','estoque');
      let vs=(r.body&&r.body.veiculos)||[];if(!Array.isArray(vs))vs=Object.values(vs||{});
      const porCod={};vs.forEach(x=>{if(x&&x.cod_veiculo)porCod[String(x.cod_veiculo)]=x;});
      anuncios.forEach(a=>{const x=porCod[a.cod];if(x){a.codImportacao=x.cod_importacao!=null?String(x.cod_importacao):'';a.placa=limparPlaca(x.placa||'');}});
      api={status:r.status,total:vs.length,campos:vs[0]?Object.keys(vs[0]):[]};
    }catch(e){api={erro:String(e.message||e)};}
    res.json({total:anuncios.length,anuncios,api});
  }catch(e){console.error(e);res.status(e.status||500).json({erro:e.message||String(e)});}
});

/* Exclui da LitoralCar um anuncio feito FORA do nosso sistema (duplicado do
   Autoconf/antigo, ou de carro vendido) - 05/11/2026, limpeza pedida pela
   Aline. POST {codVeiculo}. Pega o cod_importacao na propria API deles; recusa
   se o anuncio for um dos NOSSOS (esses saem pelo Despublicar normal). */
exports.litoralcarExcluirAnuncioFora=onRequest({region:'southamerica-east1',cors:true,timeoutSeconds:300},async(req,res)=>{
  if(req.method!=='POST'){res.status(405).send('Method not allowed');return;}
  try{
    await exigirGestor(req);
    const codVeiculo=String((req.body&&req.body.codVeiculo)||'').replace(/\D/g,'');
    if(!codVeiculo){res.status(400).json({erro:'Informe codVeiculo'});return;}
    const nossos=(await db.collection('litoralcar_veiculos').where('codVeiculo','==',Number(codVeiculo)).get());
    if(!nossos.empty){res.status(409).json({erro:'Esse anúncio é do nosso sistema - use Despublicar'});return;}
    const r=await litoralFetch('buscar','estoque');
    let vs=(r.body&&r.body.veiculos)||[];if(!Array.isArray(vs))vs=Object.values(vs||{});
    const x=vs.find(v=>String(v.cod_veiculo)===codVeiculo);
    if(!x){res.status(404).json({erro:'Anúncio não está mais na LitoralCar'});return;}
    const e=await litoralFetch('excluir','estoque',undefined,{veiculos:[{cod_importacao:Number(x.cod_importacao)||0,cod_veiculo:Number(codVeiculo)}]});
    console.log(`litoralcar excluir-fora ${codVeiculo} status=${e.status} body=`,JSON.stringify(e.body));
    let itens=(e.body&&e.body.veiculos)||[];if(!Array.isArray(itens))itens=Object.values(itens||{});
    const vlt=(itens[0]&&itens[0].veiculo)||{};
    res.json({ok:/exclu[ií]do/i.test(vlt.status||''),status:vlt.status||'',erro:vlt.erro||'',placa:x.placa,modelo:x.modelo});
  }catch(err){console.error(err);res.status(err.status||500).json({erro:err.message||String(err)});}
});

// Uso interno de outros modulos (alerta de carro sem anuncio). Nao enumeravel:
// o Object.assign do index.js nao copia, entao nao vira funcao no deploy.
Object.defineProperty(exports,'_interno',{enumerable:false,value:{litoralFetch,limparPlaca}});

/* 09/12/2026 (Aline: "pode deixar automatico a troca de fotos nos portais"): a cada 30 min,
   anuncio publicado cuja lista de fotos do site mudou desde o ultimo envio -> troca as fotos
   la' tambem (na ordem do site). Na 1a passada de cada anuncio so' anota a lista atual (nao
   reenvia tudo de uma vez). O Mercado Livre ja' tinha isso (mercadoLivreAtualizarFotosAuto). */
exports.litoralcarFotosAuto=onSchedule({region:'southamerica-east1',schedule:'every 30 minutes',timeZone:'America/Sao_Paulo',timeoutSeconds:540},async()=>{
  const pub=(await db.collection('litoralcar_veiculos').get()).docs.filter(d=>d.data().codVeiculo);
  if(!pub.length)return;
  _catalogoSiteCache=null;const cat=await catalogoSite();
  let coresValidas=null;const log=[];
  for(const d of pub){
    const m=d.data(),chave=d.id;
    const site=chave.startsWith('ZK')?cat.find(c=>String(c.id)===chave.slice(2))
      :cat.find(c=>(c.fotos||[]).length&&[c.id,c.placaSistema,c.placaReal].some(p=>limparPlaca(p)===chave));
    if(!site)continue;
    const fotos=(site.fotos||[]).map(u=>typeof u==='string'?u:u&&u.url).filter(Boolean);
    if(!fotos.length)continue;
    if(!Array.isArray(m.fotosUrls)){await d.ref.set({fotosUrls:fotos},{merge:true});continue;}
    if(JSON.stringify(m.fotosUrls)===JSON.stringify(fotos))continue;
    try{
      if(!m.categoria||!m.combustivel||!m.marca||!m.modelo)throw new Error('faltam categoria/marca/modelo/combustivel da ultima publicacao');
      coresValidas=coresValidas||(((await litoralFetch('buscar','cores')).body||{}).cores||[]);
      const cor=normalizarCor(site.cor,coresValidas);
      const ano=parseInt(String(site.ano||'').split('/').pop(),10)||null;
      const valor=typeof site.preco==='number'?site.preco:parseValorBR(site.preco);
      if(!cor||!ano||!(valor>1))throw new Error('site sem cor/ano/preco valido');
      const payload={categoria:m.categoria,marca:m.marca,modelo:m.modelo,versao:m.versao||'',combustivel:m.combustivel,cor,ano,km:parseKm(site.km),
        placa:chave.startsWith('ZK')?'':chave,valor,situacao:'exibir',fotos:fotos.slice(),cod_importacao:Number(m.codImportacao),cod_veiculo:Number(m.codVeiculo)};
      while(payload.fotos.length>1&&jsonAsciiSafe({veiculos:[payload]}).length>LIMITE_HEADER)payload.fotos.pop();
      const r=await litoralFetch('alterar','estoque',undefined,{veiculos:[payload]});
      let itens=(r.body&&r.body.veiculos)||[];
      if(!Array.isArray(itens))itens=(itens&&typeof itens==='object')?Object.values(itens):[itens];
      const vlt=(itens[0]&&itens[0].veiculo)||{};
      if(!/sucesso/i.test(vlt.status||''))throw new Error('LitoralCar: '+(vlt.erro||vlt.status||JSON.stringify(r.body).slice(0,200)));
      await d.ref.set({fotosUrls:fotos,fotosAtualizadasEm:new Date().toISOString(),erroFotos:''},{merge:true});
      log.push(chave+':'+payload.fotos.length);
    }catch(e){await d.ref.set({erroFotos:String(e.message).slice(0,300),erroFotosEm:new Date().toISOString()},{merge:true});log.push(chave+':erro '+String(e.message).slice(0,80));}
  }
  if(log.length)console.log('litoralcarFotosAuto',log.join(' | '));
});
