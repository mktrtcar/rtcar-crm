const {onRequest} = require('firebase-functions/v2/https');
const admin = require('firebase-admin');
if(!admin.apps.length)admin.initializeApp();
const db = admin.firestore();

/* Webmotors - "Integracao de leads com CRM terceiro" (19/10/2026, pedido da
   Aline: tirar a Webmotors do Autoconf e receber os leads direto no CRM).
   A API da Webmotors e' passiva: quando chega um lead de qualquer loja que
   ativou o nosso CRM, ela chama esta "URL de CallBack Notification" so' pra
   avisar; depois o CRM e' que vai buscar o lead no endpoint deles, com o
   usuario "Integrador de API" que a loja cria no Cockpit.

   Fase 1 (esta): so' guarda o aviso bruto em webmotors_callbacks e responde
   200 - ainda nao sabemos o formato real do aviso nem temos credencial de
   homologacao (depende do chamado aberto pela Aline no portal deles). Quando
   a Webmotors liberar o ambiente de teste, a Fase 2 le esses avisos, busca o
   lead na API e cria em leads (mesmo padrao do webhook do Autoconf). Nao
   cria lead nenhum agora. */
exports.webmotorsCallback=onRequest({region:'southamerica-east1'},async(req,res)=>{
  try{
    await db.collection('webmotors_callbacks').add({
      recebidoEm:new Date().toISOString(),
      metodo:req.method,
      query:req.query||{},
      // texto bruto limitado a 20 KB (endereco publico - evita lixo grande no banco)
      corpo:String(req.rawBody||JSON.stringify(req.body||'')).slice(0,20000),
      contentType:req.get('content-type')||'',
      processadoEm:'',
    });
    res.status(200).json({ok:true});
  }catch(e){
    console.error('webmotorsCallback',e);
    res.status(200).json({ok:true}); // nunca devolve erro pra Webmotors - o aviso fica no log
  }
});

/* 27/11/2026 - PUBLICAR ESTOQUE (Manual Integracao Revendedor, SOAP .NET):
   login wsLoginSistemaRevendedor.asmx autenticar(cnpj,email,senha) -> HashAutenticacao
   (vale ~1000 min); estoque wsEstoqueRevendedorWebMotors.asmx (ObterEstoqueAtual,
   IncluirCarro, AlterarCarro, ExcluirCarro, IncluirFotoUrl...). Usuario = o "Integrador
   de API" que a Aline criou no Cockpit em 19/11 (leads.rtcar@gmail.com); a senha fica
   so' no secret WEBMOTORS_INTEGRADOR_SENHA (nunca no codigo nem no chat).
   webmotorsTestarAcesso: SO' LEITURA - autentica e lista o que esta' no ar. */
const {defineSecret}=require('firebase-functions/params');
/* 30/11/2026: a credencial certa pra estoque e' a de Integracoes > Estoque terceiro
   ("RT Car CRM", mktrtcar@gmail.com), criada pela Aline no Cockpit seguindo a Copi.
   Senha so' no secret WEBMOTORS_ESTOQUE_SENHA. */
const WM_SENHA=defineSecret('WEBMOTORS_ESTOQUE_SENHA');
const WM_CNPJ='43510524000135';
const WM_EMAIL='mktrtcar@gmail.com';
const WM_LOGIN='https://integracao.webmotors.com.br/wsLoginSistemaRevendedor.asmx';
const WM_ESTOQUE='https://integracao.webmotors.com.br/wsEstoqueRevendedorWebMotors.asmx';
const EMAILS_GESTOR_WM=['contato@rtcar.com.br','marcela@rtcar.com.br','rafael@rtcar.com.br','tiago@rtcar.com.br','milena@rtcar.com.br','rubens@rtcar.com.br','samuelrtcar@gmail.com'];
const xmlEsc=s=>String(s??'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
async function soapWM(url,ns,acao,corpoXml){
  const env=`<?xml version="1.0" encoding="utf-8"?><soap:Envelope xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body><${acao} xmlns="${ns}">${corpoXml}</${acao}></soap:Body></soap:Envelope>`;
  const r=await fetch(url,{method:'POST',headers:{'Content-Type':'text/xml; charset=utf-8',SOAPAction:`"${ns}/${acao}"`},body:env});
  return{status:r.status,xml:await r.text()};
}
// 30/11/2026: antes era template literal e o \s\S virava 'sS' - a tag so' era lida se o conteudo fosse so' letras s/S
const tagWM=(xml,t)=>{const m=String(xml).match(new RegExp('<'+t+'>([\\s\\S]*?)</'+t+'>'));return m?m[1].trim():'';};
async function autenticarWM(){
  const r=await soapWM(WM_LOGIN,'www.webmotors.com.br/wsLoginSistemaRevendedor','autenticar',
    `<cnpj>${WM_CNPJ}</cnpj><email>${xmlEsc(WM_EMAIL)}</email><senha>${xmlEsc(WM_SENHA.value())}</senha>`);
  const hash=tagWM(r.xml,'HashAutenticacao'),codigo=tagWM(r.xml,'CodigoRetorno');
  // Login errado vem com HTTP 200, HashAutenticacao='Erro na Autenticacao' e CodigoRetorno=400
  // 30/11/2026: credencial Estoque terceiro devolve hash valido com CodigoRetorno 500 - aceita o hash e deixa o ObterEstoqueAtual dizer se vale
  const ok=r.status===200&&hash&&!/erro/i.test(hash)&&hash.length>20;
  return{http:r.status,hash:ok?hash:'',codigoRetorno:codigo,mensagem:ok?'':hash,erro:ok?'':(tagWM(r.xml,'faultstring')||r.xml.slice(0,600))};
}
exports.webmotorsTestarAcesso=onRequest({region:'southamerica-east1',cors:true,secrets:[WM_SENHA],timeoutSeconds:120},async(req,res)=>{
  try{
    const tk=String(req.headers.authorization||'').replace(/^Bearer /,'');
    const dec=await admin.auth().verifyIdToken(tk);
    if(!EMAILS_GESTOR_WM.includes(String(dec.email||'').toLowerCase())){res.status(403).json({erro:'Sem permissão'});return;}
    const a=await autenticarWM();
    if(!a.hash){res.json({autenticou:false,http:a.http,codigoRetorno:a.codigoRetorno,mensagem:a.mensagem,erro:a.erro,senhaTamanho:String(WM_SENHA.value()||'').length});return;}
    const e=await soapWM(WM_ESTOQUE,'www.webmotors.com.br/wsEstoqueRevendedorWebMotors','ObterEstoqueAtual',`<pHashAutenticacao>${xmlEsc(a.hash)}</pHashAutenticacao>`);
    const anuncios=(e.xml.match(/<Anuncio>[\s\S]*?<\/Anuncio>/g)||[]).map(x=>({codigo:tagWM(x,'CodigoAnuncio'),placa:tagWM(x,'Placa'),marca:tagWM(x,'Marca'),modelo:tagWM(x,'Modelo'),versao:tagWM(x,'Versao'),ano:tagWM(x,'AnoModelo'),preco:tagWM(x,'Preco'),modalidade:tagWM(x,'Modalidade')}));
    res.json({autenticou:true,codigoRetorno:a.codigoRetorno,estoqueHttp:e.status,total:anuncios.length,anuncios,amostraXml:anuncios.length?'':e.xml.slice(0,1500)});
  }catch(err){console.error('webmotorsTestarAcesso',err);res.status(500).json({erro:err.message});}
});

/* 30/11/2026 (Aline: "pode montar") - PUBLICAR NA WEBMOTORS pelo nosso sistema, com a
   credencial Estoque terceiro "RT Car CRM". Mesmo padrao da OLX: publicacao e' manual,
   carro a carro, pela tela Anuncios, com marca/modelo/versao escolhidos da lista oficial
   da Webmotors. Fotos, km, cor, cambio, combustivel, portas e descricao vem do site.
   - webmotorsStatus: o que esta' no ar (ObterEstoqueAtual) + planos (ObterModalidade)
     + o que o NOSSO sistema mandou (webmotors_anuncios). So' leitura.
   - webmotorsCatalogo: marcas / modelos / versoes (+ cores, cambio, combustivel, portas).
   - webmotorsPublicar: IncluirCarro (ou AlterarCarro se ja' tem codigo) + IncluirFotoUrl.
   - webmotorsDespublicar: ExcluirCarro. */
const NS_WM='www.webmotors.com.br/wsEstoqueRevendedorWebMotors';
let hashWM={v:'',em:0};
async function hashValido(){
  if(hashWM.v&&Date.now()-hashWM.em<8*3600*1000)return hashWM.v; // vale ~1000 min; renova a cada 8h
  const a=await autenticarWM();
  if(!a.hash){const e=new Error('Webmotors recusou o login da credencial RT Car CRM: '+String(a.mensagem||a.erro||'').slice(0,200));e.status=502;throw e;}
  hashWM={v:a.hash,em:Date.now()};return a.hash;
}
async function chamarWM(acao,corpo){
  const h=await hashValido();
  const r=await soapWM(WM_ESTOQUE,NS_WM,acao,`<pHashAutenticacao>${xmlEsc(h)}</pHashAutenticacao>${corpo||''}`);
  if(r.status!==200){const f=tagWM(r.xml,'faultstring');if(/autentica/i.test(f))hashWM={v:'',em:0};const e=new Error(`Webmotors ${acao}: ${f||('HTTP '+r.status)}`);e.status=502;throw e;}
  return r.xml;
}
const blocosWM=(xml,t)=>String(xml).match(new RegExp('<'+t+'>[\\s\\S]*?</'+t+'>','g'))||[];
async function exigirGestorWM(req){
  const tk=String(req.headers.authorization||'').replace(/^Bearer /,'');
  const dec=await admin.auth().verifyIdToken(tk);
  if(!EMAILS_GESTOR_WM.includes(String(dec.email||'').toLowerCase())){const e=new Error('Sem permissão');e.status=403;throw e;}
  return dec;
}
const WM_PRECO_MINIMO=100000;
// numero ou texto ("R$ 99.900,00", "99900") -> 99900
const precoNumWM=v=>typeof v==='number'?Math.round(v):(parseInt(String(v||'').replace(/,\d{1,2}$/,'').replace(/\D/g,''),10)||0);
const placaWM=p=>String(p||'').toUpperCase().replace(/[^A-Z0-9]/g,'');
const placaAntigaWM=p=>/^[A-Z]{3}[0-9][A-J][0-9]{2}$/.test(p)?p.slice(0,4)+'ABCDEFGHIJ'.indexOf(p[4])+p.slice(5):p;
const anuncioDeXml=x=>({codigo:tagWM(x,'CodigoAnuncio'),placa:tagWM(x,'Placa'),marcaId:tagWM(x,'CodigoMarca'),modeloId:tagWM(x,'CodigoModelo'),versaoId:tagWM(x,'CodigoVersao'),
  ano:tagWM(x,'AnoDoModelo'),km:tagWM(x,'Km'),preco:tagWM(x,'PrecoVenda'),modalidade:tagWM(x,'CodigoModalidade'),tipo:tagWM(x,'TipoAnuncio'),alterado:tagWM(x,'DataUltimaAlteracao'),retorno:tagWM(x,'CodigoRetorno')});

exports.webmotorsStatus=onRequest({region:'southamerica-east1',cors:true,secrets:[WM_SENHA],timeoutSeconds:120},async(req,res)=>{
  try{
    await exigirGestorWM(req);
    const xml=await chamarWM('ObterEstoqueAtual','');
    const brutos=blocosWM(xml,'Anuncio');
    // 10/12/2026: ?textos=1 devolve tambem a descricao (Observacao) de cada anuncio -
    // usado para conferir se sobrou telefone antigo (8422/8679) no texto. So' leitura.
    const anuncios=brutos.map(x=>req.query.textos?{...anuncioDeXml(x),observacao:tagWM(x,'Observacao')}:anuncioDeXml(x));
    let planos=[];
    try{planos=blocosWM(await chamarWM('ObterModalidade',''),'ModalidadeWM').map(x=>({codigo:tagWM(x,'CodigoModalidade'),nome:tagWM(x,'Descricao'),tipo:tagWM(x,'TipoAnuncio'),total:tagWM(x,'QuantidadeAnunciosTotal'),usados:tagWM(x,'QuantidadeAnuncios'),fotos:tagWM(x,'PermiteFoto')}));}
    catch(e){planos=[{erro:e.message}];}
    const nossos={};
    (await db.collection('webmotors_anuncios').get()).docs.forEach(d=>{const x=d.data();nossos[d.id]={codigo:x.codigo||'',status:x.status||'',erro:x.erro||'',ultimoEnvio:x.ultimoEnvio||'',fotos:x.fotos||0,modalidade:x.modalidade||''};});
    res.json({conectado:true,anuncios,planos,nossos,amostra:req.query.amostra?(brutos[0]||xml.slice(0,2000)):undefined});
  }catch(e){console.error('webmotorsStatus',e);res.status(e.status||500).json({erro:e.message});}
});

exports.webmotorsCatalogo=onRequest({region:'southamerica-east1',cors:true,secrets:[WM_SENHA],timeoutSeconds:120},async(req,res)=>{
  try{
    await exigirGestorWM(req);
    const {marca,modelo,extra}=req.query;
    if(extra){ // listas fixas: cores, cambio, combustivel, portas (guardadas 7 dias)
      const ref=db.collection('webmotors_config').doc('listas');const s=await ref.get();
      if(s.exists&&!req.query.renovar&&Date.now()-Date.parse(s.data().em||0)<7*864e5){res.json(s.data());return;}
      const ler=async(acao,t,cod)=>blocosWM(await chamarWM(acao,''),t).map(x=>({id:tagWM(x,cod),nome:tagWM(x,'Descricao')}));
      const out={cores:await ler('ObterCores','CorWM','CodigoCor'),cambios:await ler('ObterCambio','TipoCambioWM','CodigoCambio'),
        combustiveis:await ler('ObterCombustivel','CombustivelWM','CodigoCombustivel'),portas:await ler('ObterNumeroPortas','NumeroPortasWM','CodigoPortas'),em:new Date().toISOString()};
      await ref.set(out);res.json(out);return;
    }
    if(modelo){
      const xml=await chamarWM('ObterVersao',`<pCodigoModelo>${xmlEsc(modelo)}</pCodigoModelo><pDataInicioAtualizacao>1900-01-01T00:00:00</pDataInicioAtualizacao><pDataFimAtualizacao>2100-01-01T00:00:00</pDataFimAtualizacao>`);
      res.json({itens:blocosWM(xml,'Versao').map(x=>({id:tagWM(x,'CodigoVersao'),nome:tagWM(x,'NomeVersao'),anos:[...String(x).matchAll(/<AnoModelo>(\d{4})<\/AnoModelo>/g)].map(m=>m[1])}))});return;
    }
    if(marca){res.json({itens:blocosWM(await chamarWM('ObterModelo',`<pCodigoMarca>${xmlEsc(marca)}</pCodigoMarca>`),'ModeloWM').map(x=>({id:tagWM(x,'CodigoModelo'),nome:tagWM(x,'NomeModelo')}))});return;}
    res.json({itens:blocosWM(await chamarWM('ObterMarca',''),'MarcaWM').map(x=>({id:tagWM(x,'CodigoMarca'),nome:tagWM(x,'NomeMarca')}))});
  }catch(e){console.error('webmotorsCatalogo',e);res.status(e.status||500).json({erro:e.message});}
});

async function siteDoCarroWM(v){
  const col=db.collection('site_veiculos');const docs=[];
  const ids=[...new Set([v.placa,v.placaFeed].filter(Boolean).map(placaWM).flatMap(p=>[p,placaAntigaWM(p)]))];
  for(const id of ids){const d=await col.doc(id).get();if(d.exists)docs.push(d.data());(await col.where('placaSistema','==',id).get()).docs.forEach(x=>docs.push(x.data()));}
  docs.sort((a,b)=>((a.oculto?1:0)-(b.oculto?1:0))||(((b.fotos||[]).length)-((a.fotos||[]).length)));
  return docs[0]||null;
}
const normWM=s=>String(s||'').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g,'').trim();
function acharNaLista(lista,txt){
  const t=normWM(txt);if(!t)return null;
  const p=t.split(/\s+/)[0];
  return lista.find(x=>normWM(x.nome)===t)||lista.find(x=>normWM(x.nome)===p)||lista.find(x=>t.includes(normWM(x.nome)))
    ||(p.length>=4?lista.find(x=>normWM(x.nome).slice(0,4)===p.slice(0,4)):null)||null; // Branca x Branco, Prateado x Prata
}
function anuncioXml(a){
  // ordem igual a do tipo Anuncio no WSDL; campos vazios nao vao
  const campos=['CodigoAnuncio','CodigoModalidade','TipoAnuncio','CodigoMarca','CodigoModelo','CodigoVersao','AnoDoModelo','AnoFabricacao','Km','Placa','CodigoCambio','DescricaoCambio','NrPortas','CodigoCor','DescricaoCor','CodigoCombustivel','DescricaoCombustivel','Blindado','AdaptadoDeficientesFisicos','UnicoDono','Alienado','IpvaPago','NaoAceitaTroca','RevisadoOficinaAgendaDoCarro','RevisoesEmConcessionaria','GarantiaDeFabrica','Licenciado','Leilao','PrecoReal','PrecoVenda','Observacao'];
  return '<pAnuncio>'+campos.filter(c=>a[c]!==undefined&&a[c]!==''&&a[c]!==null).map(c=>`<${c}>${xmlEsc(a[c])}</${c}>`).join('')+'</pAnuncio>';
}

/* 14/12/2026: o corpo virou publicarWM(v,email), usado pela tela (webmotorsPublicar) e pela
   rotina de preco automatico (webmotorsPrecoAuto). Guarda tambem a modalidade (plano) quando
   ela e' conhecida (veio no pedido ou e' inclusao nova); sem v.modalidade usa a guardada.
   v.exigirRetornoOk (rotina automatica): AlterarCarro com CodigoRetorno diferente de 500 = erro,
   e ai' nao grava nada (o preco antigo fica e tenta de novo na proxima). */
const erroWM=(msg,status,extra)=>Object.assign(new Error(msg),{status:status||500},extra||{});
async function publicarWM(v,email){
  const chave=placaWM(v.placa);
  if(chave.length!==7)throw erroWM('Placa inválida',400);
  const site=await siteDoCarroWM(v);
  const preco=precoNumWM(v.preco||(site&&site.preco));
  const fotos=[...new Set(((site&&site.fotos)||[]).map(u=>typeof u==='string'?u:u&&u.url).filter(Boolean))];
  const anoModelo=String(v.anoModelo||String((site&&site.ano)||'').split('/').pop()||'').replace(/\D/g,'');
  const anoFab=String(v.anoFabricacao||String((site&&site.ano)||'').split('/')[0]||anoModelo).replace(/\D/g,'');
  const falta=[];
  if(!(preco>1))falta.push('preço');
  // 04/12/2026 (regra da Aline): na Webmotors so' carro a partir de R$ 100 mil
  else if(preco<WM_PRECO_MINIMO)throw erroWM('Webmotors: só anunciamos carros a partir de R$ 100.000 (este está R$ '+preco.toLocaleString('pt-BR')+').',422);
  if(!fotos.length)falta.push('fotos no site');
  if(!v.marcaId||!v.modeloId||!v.versaoId)falta.push('marca/modelo/versão da Webmotors');
  if(!anoModelo)falta.push('ano');
  if(falta.length)throw erroWM('Faltam dados: '+falta.join(', '),422);
  const listas=(await db.collection('webmotors_config').doc('listas').get()).data()||{};
  const cor=acharNaLista(listas.cores||[],v.cor||(site&&site.cor));
  const cambio=acharNaLista(listas.cambios||[],v.cambio||(site&&site.cambio));
  // nomes do nosso site -> nomes da Webmotors (Flex = "Gasolina e alcool", Hibrido = "Gasolina e eletrico")
  const SIN_COMB={flex:'gasolina e alcool','alcool e gasolina':'gasolina e alcool','gasolina e alcool':'gasolina e alcool',etanol:'alcool',hibrido:'gasolina e eletrico','hibrido plug-in':'gasolina e eletrico','gasolina e eletrico':'gasolina e eletrico',eletrico:'eletrico',gnv:'gasolina e gas natural'};
  const combSite=normWM(v.combustivel||(site&&site.combustivel));
  const comb=acharNaLista(listas.combustiveis||[],SIN_COMB[combSite]||combSite);
  const portasTxt=String(v.portas||(site&&site.portas)||'4');
  const ref=db.collection('webmotors_anuncios').doc(chave);
  const ant=(await ref.get()).data()||{};
  const codigoExistente=String(v.codigoAnuncio||ant.codigo||'');
  const modalidade=String(v.modalidade||ant.modalidade||'6351');
  // 30/11/2026: igual aos anuncios que ja' estao la' - plano "Anuncio Basico" (6351, 2000 vagas), tipo U (usado), flags S/N = N
  const a={CodigoAnuncio:codigoExistente||undefined,CodigoModalidade:modalidade,TipoAnuncio:v.tipoAnuncio||'U',
    AdaptadoDeficientesFisicos:'N',UnicoDono:'N',Alienado:'N',IpvaPago:'N',NaoAceitaTroca:'N',RevisadoOficinaAgendaDoCarro:'N',RevisoesEmConcessionaria:'N',GarantiaDeFabrica:'N',Licenciado:'N',Leilao:'N',PrecoReal:0,
    CodigoMarca:v.marcaId,CodigoModelo:v.modeloId,CodigoVersao:v.versaoId,AnoDoModelo:anoModelo,AnoFabricacao:anoFab,
    Km:parseInt(String(v.km||(site&&site.km)||'0').replace(/\D/g,''),10)||0,Placa:chave,
    CodigoCambio:cambio&&cambio.id,DescricaoCambio:cambio&&cambio.nome,NrPortas:parseInt(portasTxt,10)||4,
    CodigoCor:cor&&cor.id,DescricaoCor:cor&&cor.nome,CodigoCombustivel:comb&&comb.id,DescricaoCombustivel:comb&&comb.nome,
    Blindado:'N',PrecoVenda:preco,
    Observacao:textoComEvaWM(String((site&&site.descricao)||'Venha conhecer na RT Car, em Brusque/SC!').replace(/\s+/g,' '))};
  if(v.soMontar)return{ok:true,soMontar:true,xml:anuncioXml(a),cor,cambio,comb}; // conferir antes de enviar
  const acao=codigoExistente?'AlterarCarro':'IncluirCarro';
  const xml=await chamarWM(acao,anuncioXml(a));
  const r=anuncioDeXml(xml);
  const codigo=r.codigo&&r.codigo!=='0'?r.codigo:codigoExistente;
  const corpoResp=xml.replace(/^[\s\S]*?<soap:Body>/,'').slice(0,800);
  if(v.exigirRetornoOk&&r.retorno&&r.retorno!=='500')throw erroWM('A Webmotors não aceitou a alteração (retorno '+r.retorno+')',502,{detalhe:corpoResp});
  if(!codigo){
    await ref.set({placa:chave,status:'erro',erro:(r.retorno||corpoResp).slice(0,500),ultimoEnvio:new Date().toISOString(),enviadoPor:email||''},{merge:true});
    throw erroWM('A Webmotors não aceitou o anúncio: '+(r.retorno||'sem código de anúncio'),502,{detalhe:corpoResp});
  }
  // fotos: so' na inclusao (ou quando pedido)
  let fotosOk=0;const errosFoto=[];
  // 01/12/2026 (RAV4 com fotos trocadas): reenviar = apaga as fotos que estao la' antes, senao soma
  if(acao==='AlterarCarro'&&v.reenviarFotos){
    try{
      const fx=await chamarWM('ObterFotosCarro',`<pCodigoAnuncio>${xmlEsc(codigo)}</pCodigoAnuncio>`);
      const ids=[...new Set([...String(fx).matchAll(/<CodigoFoto>(\d+)<\/CodigoFoto>/g)].map(m=>m[1]).filter(x=>x!=='0'))];
      for(const idf of ids){try{await chamarWM('ExcluirFoto',`<pCodigoFoto>${idf}</pCodigoFoto><pCodigoAnuncio>${xmlEsc(codigo)}</pCodigoAnuncio>`);}catch(e){console.warn('excluir foto wm',idf,e.message);}}
    }catch(e){console.warn('obter fotos wm',e.message);}
  }
  if(acao==='IncluirCarro'||v.reenviarFotos){
    for(const u of fotos.slice(0,20)){
      try{
        // 30/11/2026: o IncluirFotoUrl recusou as URLs do nosso Storage (retorno "21|10", sem foto) -
        // manda o ARQUIVO em base64 (IncluirFoto); se ainda falhar, tenta por URL
        let ok=false,ret='';
        try{
          const img=await fetch(u);if(!img.ok)throw new Error('download '+img.status);
          const b64=Buffer.from(await img.arrayBuffer()).toString('base64');
          const fx=await chamarWM('IncluirFoto',`<pByteImage>${b64}</pByteImage><pCodigoAnuncio>${xmlEsc(codigo)}</pCodigoAnuncio>`);
          const cf=tagWM(fx,'CodigoFoto');ok=!!(cf&&cf!=='0');ret='arquivo:'+(tagWM(fx,'CodigoRetorno')||'?');
        }catch(e){ret='arquivo:'+e.message.slice(0,60);}
        if(!ok){
          const fx=await chamarWM('IncluirFotoUrl',`<oUrlImagem>${xmlEsc(u)}</oUrlImagem><pCodigoAnuncio>${xmlEsc(codigo)}</pCodigoAnuncio>`);
          const cf=tagWM(fx,'CodigoFoto');ok=!!(cf&&cf!=='0');if(!ok)ret+=' url:'+(tagWM(fx,'CodigoRetorno')||'?');
        }
        if(ok)fotosOk++;else errosFoto.push(ret);
      }catch(e){errosFoto.push(e.message.slice(0,80));}
    }
  }
  // modalidade so' e' gravada quando conhecida (pedido/guardada ou inclusao nova) - o 6351 "por padrao" num AlterarCarro nao prova o plano atual
  const modalidadeConhecida=v.modalidade||ant.modalidade||acao==='IncluirCarro';
  await ref.set({placa:chave,codigo,status:'enviado',erro:'',retorno:r.retorno||'',escolhidos:{marcaId:v.marcaId,modeloId:v.modeloId,versaoId:v.versaoId},preco,
    ...(modalidadeConhecida?{modalidade}:{}),
    fotos:fotosOk||ant.fotos||0,errosFoto:errosFoto.slice(0,5),ultimoEnvio:new Date().toISOString(),enviadoPor:email||'',...(fotosOk?{fotosUrls:fotos.slice(0,20)}:{})},{merge:true});
  return{ok:true,acao,codigo,retorno:r.retorno||'',fotos:fotosOk,errosFoto:errosFoto.slice(0,5),resposta:corpoResp,precoAntes:ant.preco||0,preco,modalidade};
}
exports.webmotorsPublicar=onRequest({region:'southamerica-east1',cors:true,secrets:[WM_SENHA],timeoutSeconds:300},async(req,res)=>{
  try{
    if(req.method!=='POST'){res.status(405).json({erro:'Use POST'});return;}
    const dec=await exigirGestorWM(req);
    res.json(await publicarWM(req.body||{},dec.email||''));
  }catch(e){console.error('webmotorsPublicar',e);res.status(e.status||500).json({erro:e.message,...(e.detalhe?{detalhe:e.detalhe}:{})});}
});

/* 14/12/2026 - TROCAR PLANO (modalidade). O AlterarCarro NAO muda o plano (bug: anuncio
   continuava no plano antigo). A op certa e' TrocarModalidadeCarro(pCodigoAnuncio,
   pCodigoModalidade); a resposta pode trazer CodigoAnuncio2 = codigo NOVO do anuncio
   (se vier diferente e nao-zero, o nosso doc passa a usar ele).
   POST {placa|codigo, modalidade} ou {itens:[{placa|codigo,modalidade}]} (gestor). */
async function trocarPlanoWM(it,email,estoqueCache){
  const modalidade=String(it.modalidade||'').replace(/\D/g,'');
  if(!modalidade)throw erroWM('Modalidade (plano) não informada',400);
  let placa=placaWM(it.placa),codigo=String(it.codigo||'').replace(/\D/g,'');
  const col=db.collection('webmotors_anuncios');
  let ref=placa.length===7?col.doc(placa):null;
  if(ref&&!codigo)codigo=String(((await ref.get()).data()||{}).codigo||'');
  if(!ref&&codigo){const q=await col.where('codigo','==',codigo).limit(1).get();if(!q.empty){ref=q.docs[0].ref;placa=q.docs[0].id;}}
  if(!codigo&&placa){ // nao esta' no nosso banco: procura no que esta' no ar, pela placa
    if(!estoqueCache.lista)estoqueCache.lista=blocosWM(await chamarWM('ObterEstoqueAtual',''),'Anuncio').map(anuncioDeXml);
    const achado=estoqueCache.lista.find(x=>placaAntigaWM(placaWM(x.placa))===placaAntigaWM(placa));
    if(achado)codigo=achado.codigo;
  }
  if(!codigo)throw erroWM('Anúncio da Webmotors não encontrado ('+(it.placa||it.codigo||'?')+')',404);
  const xml=await chamarWM('TrocarModalidadeCarro',`<pCodigoAnuncio>${xmlEsc(codigo)}</pCodigoAnuncio><pCodigoModalidade>${xmlEsc(modalidade)}</pCodigoModalidade>`);
  const bloco=tagWM(xml,'TrocarModalidadeCarroResult')||xml;
  const r={codigoAnuncio:tagWM(bloco,'CodigoAnuncio'),codigoModalidade:tagWM(bloco,'CodigoModalidade'),codigoAnuncio2:tagWM(bloco,'CodigoAnuncio2'),codigoRetorno:tagWM(bloco,'CodigoRetorno')};
  const novoCodigo=r.codigoAnuncio2&&!/^0*$/.test(r.codigoAnuncio2)&&r.codigoAnuncio2!==codigo?r.codigoAnuncio2:'';
  const ok=!r.codigoRetorno||r.codigoRetorno==='500';
  if(ref&&ok)await ref.set({...(placa?{placa}:{}),modalidade:r.codigoModalidade||modalidade,...(novoCodigo?{codigo:novoCodigo,codigoAnterior:codigo}:{}),
    planoTrocadoEm:new Date().toISOString(),planoTrocadoPor:email||'',retornoTrocaPlano:r.codigoRetorno||''},{merge:true});
  else if(ref)await ref.set({retornoTrocaPlano:r.codigoRetorno||'',erroTrocaPlano:'retorno '+(r.codigoRetorno||'?'),erroTrocaPlanoEm:new Date().toISOString()},{merge:true});
  return{placa,codigo,modalidade,ok,novoCodigo,...r,retorno:xml.replace(/^[\s\S]*?<soap:Body>/,'').slice(0,800)};
}
exports.webmotorsTrocarPlano=onRequest({region:'southamerica-east1',cors:true,secrets:[WM_SENHA],timeoutSeconds:300},async(req,res)=>{
  try{
    if(req.method!=='POST'){res.status(405).json({erro:'Use POST'});return;}
    const dec=await exigirGestorWM(req);
    const b=req.body||{};const cache={};
    if(Array.isArray(b.itens)){
      const out=[];
      for(const it of b.itens){try{out.push(await trocarPlanoWM(it,dec.email||'',cache));}catch(e){out.push({placa:it.placa||'',codigo:it.codigo||'',ok:false,erro:e.message});}}
      res.json({total:out.length,ok:out.filter(x=>x.ok).length,out});return;
    }
    res.json(await trocarPlanoWM(b,dec.email||'',cache));
  }catch(e){console.error('webmotorsTrocarPlano',e);res.status(e.status||500).json({erro:e.message});}
});

exports.webmotorsDespublicar=onRequest({region:'southamerica-east1',cors:true,secrets:[WM_SENHA],timeoutSeconds:60},async(req,res)=>{
  try{
    if(req.method!=='POST'){res.status(405).json({erro:'Use POST'});return;}
    const dec=await exigirGestorWM(req);
    const b=req.body||{};
    const codigo=String(b.codigo||'').replace(/\D/g,'');const placa=placaWM(b.placa);
    if(!codigo){res.status(400).json({erro:'Código do anúncio não informado'});return;}
    // 03/12/2026: o motivo tem que ser CODIGO numerico ("1" = aceito, retorno 500). Texto ("Vendido")
    // volta "43|58" e o anuncio CONTINUA no ar - por isso nunca mandar texto.
    const motivo=/^\d+$/.test(String(b.motivo||''))?String(b.motivo):'1';
    const xml=await chamarWM('ExcluirCarro',`<pCodigoAnuncio>${codigo}</pCodigoAnuncio><pMotivoExclusao>${motivo}</pMotivoExclusao>`);
    const r=anuncioDeXml(xml);
    if(r.retorno&&r.retorno!=='500'){res.status(502).json({erro:'A Webmotors não tirou o anúncio (retorno '+r.retorno+')',retorno:r.retorno});return;}
    if(placa)await db.collection('webmotors_anuncios').doc(placa).set({status:'removido',removidoEm:new Date().toISOString(),removidoPor:dec.email||'',retornoExclusao:r.retorno||''},{merge:true});
    res.json({ok:true,retorno:r.retorno||''});
  }catch(e){console.error('webmotorsDespublicar',e);res.status(e.status||500).json({erro:e.message});}
});

/* 04/12/2026 - regra da Aline: na Webmotors so' carro a partir de R$ 100 mil.
   De hora em hora confere o preco atual (site_veiculos, que vem do sistema) de cada
   anuncio nosso na Webmotors; se baixou de R$ 100 mil, tira o anuncio (ExcluirCarro
   motivo "1") e avisa a Aline no WhatsApp. Carro sem preco no site nao e' mexido. */
const {onSchedule:onScheduleWM}=require('firebase-functions/v2/scheduler');
async function regraPrecoWM(executar){
  const s=await db.collection('webmotors_anuncios').where('status','==','enviado').get();
  const tirados=[],falhas=[],abaixo=[];
  for(const d of s.docs){
    const a=d.data();if(!a.codigo)continue;
    const site=await siteDoCarroWM({placa:a.placa||d.id});
    const preco=precoNumWM(site&&site.preco);
    if(!(preco>1)||preco>=WM_PRECO_MINIMO)continue;
    const nome=((site&&[site.marca,site.modelo,site.ano].filter(Boolean).join(' '))||'')+' '+(a.placa||d.id)+' R$ '+preco.toLocaleString('pt-BR');
    abaixo.push(nome);if(!executar)continue;
    try{
      const xml=await chamarWM('ExcluirCarro',`<pCodigoAnuncio>${xmlEsc(a.codigo)}</pCodigoAnuncio><pMotivoExclusao>1</pMotivoExclusao>`);
      const r=anuncioDeXml(xml);
      if(r.retorno&&r.retorno!=='500')throw new Error('retorno '+r.retorno);
      await d.ref.set({status:'removido',removidoEm:new Date().toISOString(),removidoPor:'regra 100 mil',motivoRemocao:'preço abaixo de R$ 100 mil ('+preco+')'},{merge:true});
      tirados.push(nome);
    }catch(e){falhas.push(nome+' ('+e.message.slice(0,60)+')');}
  }
  if(executar&&(tirados.length||falhas.length)){
    const NL=String.fromCharCode(10);
    const texto='🚗 Webmotors: carros abaixo de R$ 100 mil tirados do anúncio (regra da loja):'+NL+(tirados.join(NL)||'-')+(falhas.length?NL+NL+'⚠️ Não consegui tirar (tirar à mão):'+NL+falhas.join(NL):'');
    await db.collection('mensagens_avulsas').add({destino:'Aline',texto,enviadaEm:'',criadaEm:new Date().toISOString(),origem:'webmotorsRegraPreco'});
  }
  return {abaixo,tirados,falhas};
}
exports.webmotorsRegraPreco=onScheduleWM({region:'southamerica-east1',schedule:'every 60 minutes',timeZone:'America/Sao_Paulo',secrets:[WM_SENHA],timeoutSeconds:300},async()=>{
  const r=await regraPrecoWM(true);console.log('webmotorsRegraPreco',JSON.stringify(r));
});
exports.webmotorsRegraPrecoVer=onRequest({region:'southamerica-east1',cors:true,secrets:[WM_SENHA],timeoutSeconds:120},async(req,res)=>{
  try{await exigirGestorWM(req);res.json(await regraPrecoWM(false));}catch(e){res.status(e.status||500).json({erro:e.message});}
});

/* 09/12/2026 (Aline: "pode deixar automatico a troca de fotos nos portais"): a cada 30 min,
   anuncio publicado cuja lista de fotos do site mudou desde o ultimo envio -> troca as fotos
   la' tambem (na ordem do site). Na 1a passada de cada anuncio so' anota a lista atual (nao
   reenvia tudo de uma vez). O Mercado Livre ja' tinha isso (mercadoLivreAtualizarFotosAuto). */
async function wmTrocarFotos(codigo,fotos){
  try{
    const fx=await chamarWM('ObterFotosCarro',`<pCodigoAnuncio>${xmlEsc(codigo)}</pCodigoAnuncio>`);
    const ids=[...new Set([...String(fx).matchAll(/<CodigoFoto>(\d+)<\/CodigoFoto>/g)].map(m=>m[1]).filter(x=>x!=='0'))];
    for(const idf of ids){try{await chamarWM('ExcluirFoto',`<pCodigoFoto>${idf}</pCodigoFoto><pCodigoAnuncio>${xmlEsc(codigo)}</pCodigoAnuncio>`);}catch(e){console.warn('excluir foto wm',idf,e.message);}}
  }catch(e){console.warn('obter fotos wm',e.message);}
  let ok=0;const erros=[];
  for(const u of fotos){
    try{
      let foi=false,ret='';
      try{
        const img=await fetch(u);if(!img.ok)throw new Error('download '+img.status);
        const b64=Buffer.from(await img.arrayBuffer()).toString('base64');
        const fx=await chamarWM('IncluirFoto',`<pByteImage>${b64}</pByteImage><pCodigoAnuncio>${xmlEsc(codigo)}</pCodigoAnuncio>`);
        const cf=tagWM(fx,'CodigoFoto');foi=!!(cf&&cf!=='0');ret='arquivo:'+(tagWM(fx,'CodigoRetorno')||'?');
      }catch(e){ret='arquivo:'+e.message.slice(0,60);}
      if(!foi){
        const fx=await chamarWM('IncluirFotoUrl',`<oUrlImagem>${xmlEsc(u)}</oUrlImagem><pCodigoAnuncio>${xmlEsc(codigo)}</pCodigoAnuncio>`);
        const cf=tagWM(fx,'CodigoFoto');foi=!!(cf&&cf!=='0');if(!foi)ret+=' url:'+(tagWM(fx,'CodigoRetorno')||'?');
      }
      if(foi)ok++;else erros.push(ret);
    }catch(e){erros.push(e.message.slice(0,80));}
  }
  return{ok,erros};
}
exports.webmotorsFotosAuto=onScheduleWM({region:'southamerica-east1',schedule:'every 30 minutes',timeZone:'America/Sao_Paulo',secrets:[WM_SENHA],timeoutSeconds:540},async()=>{
  const snap=await db.collection('webmotors_anuncios').where('status','==','enviado').get();
  const log=[];let trocados=0;
  for(const d of snap.docs){
    const a=d.data();if(!a.codigo)continue;
    const site=await siteDoCarroWM({placa:a.placa||d.id});
    if(!site||site.oculto)continue;
    const fotos=[...new Set(((site.fotos)||[]).map(u=>typeof u==='string'?u:u&&u.url).filter(Boolean))].slice(0,20);
    if(!fotos.length)continue;
    if(!Array.isArray(a.fotosUrls)){await d.ref.set({fotosUrls:fotos},{merge:true});continue;}
    if(JSON.stringify(a.fotosUrls)===JSON.stringify(fotos))continue;
    if(trocados>=4){log.push(d.id+':fica pra proxima');continue;} // envio de foto e' lento (arquivo por arquivo)
    trocados++;
    try{
      const r=await wmTrocarFotos(a.codigo,fotos);
      if(!r.ok)throw new Error('nenhuma foto aceita: '+r.erros.slice(0,3).join(', '));
      await d.ref.set({fotosUrls:fotos,fotos:r.ok,errosFoto:r.erros.slice(0,5),fotosAtualizadasEm:new Date().toISOString(),erroFotos:''},{merge:true});
      log.push(d.id+':'+r.ok);
    }catch(e){await d.ref.set({erroFotos:String(e.message).slice(0,300),erroFotosEm:new Date().toISOString()},{merge:true});log.push(d.id+':erro '+String(e.message).slice(0,80));}
  }
  if(log.length)console.log('webmotorsFotosAuto',log.join(' | '));
});

/* 10/12/2026 (Aline): "em todos os anuncios eu acho bacana ter o telefone ... em qualquer
   portal, se der para colocar o telefone, a gente coloca" - e o contato e' sempre a Eva
   (Milena so' em "venda seu carro", que nao tem na Webmotors). Troca 8422/8679 pelo da Eva
   e, se o texto nao tiver o numero dela, acrescenta uma frase no fim. */
const LINHA_EVA_WM='Fale com a gente pelo WhatsApp (47) 99281-2847.';
function textoComEvaWM(t){
  let x=String(t||'').replace(/(?:\(\s*)?47\s*\)?\s*9?\s?9123[\s.-]?8422/g,'(47) 99281-2847')
    .replace(/(?:\(\s*)?47\s*\)?\s*9?\s?9993[\s.-]?8679/g,'(47) 99281-2847').trim();
  if(!/9281[\s.-]?2847/.test(x))x=(x?x+' ':'')+LINHA_EVA_WM;
  if(x.length>1500)x=x.slice(0,1500-LINHA_EVA_WM.length-1).replace(/\s+\S*$/,'')+' '+LINHA_EVA_WM;
  return x;
}
const desescXmlWM=s=>String(s||'').replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&quot;/g,'"').replace(/&apos;/g,"'").replace(/&amp;/g,'&');
// Reenvia (AlterarCarro) so' com o texto ajustado, mantendo todos os outros campos como
// estao na Webmotors. ?simular=1 so' mostra; body {codigos:[...]} limita a alguns anuncios.
exports.webmotorsTextoContato=onRequest({region:'southamerica-east1',cors:true,secrets:[WM_SENHA],timeoutSeconds:540},async(req,res)=>{
  try{
    await exigirGestorWM(req);
    const simular=req.query.simular==='1';
    const so=Array.isArray(req.body&&req.body.codigos)?req.body.codigos.map(String):null;
    const brutos=blocosWM(await chamarWM('ObterEstoqueAtual',''),'Anuncio');
    const campos=['CodigoAnuncio','CodigoModalidade','TipoAnuncio','CodigoMarca','CodigoModelo','CodigoVersao','AnoDoModelo','AnoFabricacao','Km','Placa','CodigoCambio','DescricaoCambio','NrPortas','CodigoCor','DescricaoCor','CodigoCombustivel','DescricaoCombustivel','Blindado','AdaptadoDeficientesFisicos','UnicoDono','Alienado','IpvaPago','NaoAceitaTroca','RevisadoOficinaAgendaDoCarro','RevisoesEmConcessionaria','GarantiaDeFabrica','Licenciado','Leilao','PrecoReal','PrecoVenda','Observacao'];
    const out=[];
    for(const b of brutos){
      // so' os campos do proprio anuncio (antes da lista de opcionais, que tambem tem <Descricao>)
      const topo=b.split('<Opcional>')[0];
      const a={};campos.forEach(c=>{const v=tagWM(topo,c);if(v!=='')a[c]=desescXmlWM(v);});
      if(so&&!so.includes(a.CodigoAnuncio))continue;
      const novo=textoComEvaWM(a.Observacao);
      if(novo===a.Observacao){out.push({codigo:a.CodigoAnuncio,placa:a.Placa,ok:'já tinha'});continue;}
      if(simular){out.push({codigo:a.CodigoAnuncio,placa:a.Placa,antes:a.Observacao,depois:novo});continue;}
      try{
        const r=anuncioDeXml(await chamarWM('AlterarCarro',anuncioXml({...a,Observacao:novo})));
        out.push({codigo:a.CodigoAnuncio,placa:a.Placa,retorno:r.retorno||'',ok:!r.retorno||r.retorno==='500'});
      }catch(e){out.push({codigo:a.CodigoAnuncio,placa:a.Placa,erro:String(e.message).slice(0,200)});}
    }
    res.json({total:brutos.length,out});
  }catch(e){console.error('webmotorsTextoContato',e);res.status(e.status||500).json({erro:e.message});}
});

/* 14/12/2026 (Aline: preco mudou no sistema/site -> muda em todos os portais sozinho): a cada
   30 min, anuncio enviado cujo preco do site e' diferente do ultimo enviado -> AlterarCarro com o
   preco novo (publicarWM, sem fotos). Abaixo de R$ 100 mil nao mexe (o webmotorsRegraPreco tira).
   CUIDADO com o plano: antes de alterar le o plano ATUAL no ObterEstoqueAtual (1x por rodada) e
   manda ele, pra nunca rebaixar um anuncio acelerado pro 6351. Anuncio que nao esta' no ar ou
   sem plano conhecido: pula e registra no log. */
exports.webmotorsPrecoAuto=onScheduleWM({region:'southamerica-east1',schedule:'every 30 minutes',timeZone:'America/Sao_Paulo',secrets:[WM_SENHA],timeoutSeconds:540},async()=>{
  const snap=await db.collection('webmotors_anuncios').where('status','==','enviado').get();
  let estoque=null;const feitos=[],log=[];
  for(const d of snap.docs){
    const a=d.data();if(!a.codigo)continue;
    try{
      const site=await siteDoCarroWM({placa:a.placa||d.id,placaFeed:d.id});
      if(!site||site.oculto)continue;
      const novo=precoNumWM(site.preco),antes=precoNumWM(a.preco);
      if(!(novo>1)||novo===antes)continue;
      if(novo<WM_PRECO_MINIMO){log.push(d.id+':abaixo de 100 mil (regra tira)');continue;}
      if(!estoque){const m={};blocosWM(await chamarWM('ObterEstoqueAtual',''),'Anuncio').map(anuncioDeXml).forEach(x=>{if(x.codigo)m[x.codigo]=x;});estoque=m;}
      const noAr=estoque[String(a.codigo)];
      if(!noAr){log.push(d.id+':não está no ar ('+a.codigo+')');continue;}
      const modalidade=noAr.modalidade||a.modalidade||'';
      if(!modalidade){log.push(d.id+':plano desconhecido - não mexe');continue;}
      const esc=a.escolhidos||{};
      const r=await publicarWM({placa:a.placa||d.id,placaFeed:d.id,marcaId:esc.marcaId||noAr.marcaId,modeloId:esc.modeloId||noAr.modeloId,versaoId:esc.versaoId||noAr.versaoId,
        preco:novo,codigoAnuncio:a.codigo,modalidade,tipoAnuncio:noAr.tipo||'U',exigirRetornoOk:true},'automático (preço do site)');
      feitos.push(`${[site.marca,site.modelo,site.ano].filter(Boolean).join(' ')} ${a.placa||d.id}: R$ ${antes.toLocaleString('pt-BR')} → R$ ${novo.toLocaleString('pt-BR')}`.trim());
      log.push(d.id+':'+antes+'->'+novo+' plano '+modalidade+' retorno '+(r.retorno||'-'));
    }catch(e){log.push(d.id+':erro '+String(e.message).slice(0,100));}
  }
  console.log('webmotorsPrecoAuto',JSON.stringify({total:snap.size,atualizados:feitos.length,log}));
  if(!feitos.length)return;
  const NL=String.fromCharCode(10);
  await db.collection('mensagens_avulsas').add({destino:'Aline',texto:'💲 Preços atualizados automaticamente em Webmotors:'+NL+feitos.join(NL),enviadaEm:'',criadaEm:new Date().toISOString(),origem:'webmotorsPrecoAuto'});
});

// 21/12/2026: usado pela rotina despublicar-vendidos.js (tirar carro vendido da Webmotors)
Object.defineProperty(exports,'_interno',{enumerable:false,value:{chamarWM,anuncioDeXml,xmlEsc}});
