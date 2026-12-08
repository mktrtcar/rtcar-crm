const {onRequest} = require('firebase-functions/v2/https');
const admin = require('firebase-admin');
const crypto = require('crypto');
if(!admin.apps.length)admin.initializeApp();
const db = admin.firestore();
const bucket = admin.storage().bucket();

/* Importacao UNICA das fotos que ja estao no site para o sistema (08/12/2026,
   pedido da Aline): cada carro em estoque (feed rtcar_estoque_publico com
   status disponivel/em_preparacao) que ainda nao tem fotos_estoque/{placa}
   recebe uma COPIA propria das fotos do site (doc do carro ou copia
   placaSistema - a que tiver mais fotos), na mesma ordem (1a = capa), em
   Storage fotos_estoque/{placa}/. Copia de verdade (arquivo novo), entao
   nao some quando o carro vende nem se mexerem no site.

   Nao mexe no site: o doc nasce com importadoDoSite:true e o gatilho
   fotosEstoqueParaSite ignora essa primeira gravacao (as fotos do site ja
   sao essas). Carro que ja tem fotos_estoque (subidas pelo SUBIR FOTOS) e'
   pulado. So' Aline/Marcela. GET sem ?executar=1 so' lista o que faria. */
const PODE=['contato@rtcar.com.br','marcela@rtcar.com.br'];
const STATUS=['disponivel','em_preparacao'];

function caminhoDaUrl(u){
  u=typeof u==='string'?u:(u&&u.url)||'';
  const a=`https://storage.googleapis.com/${bucket.name}/`;
  if(u.startsWith(a))return decodeURIComponent(u.slice(a.length).split('?')[0]);
  const m=u.match(/^https:\/\/firebasestorage\.googleapis\.com\/v0\/b\/([^/]+)\/o\/([^?]+)/);
  if(m&&m[1]===bucket.name)return decodeURIComponent(m[2]);
  return null; // foto de fora do nosso Storage (ex.: imagem "em preparacao" do site) - nao copia
}

exports.importarFotosSiteParaSistema=onRequest({region:'southamerica-east1',cors:true,timeoutSeconds:540,memory:'1GiB'},async(req,res)=>{
  try{
    const tk=(req.headers.authorization||'').replace(/^Bearer /,'');
    const dec=await admin.auth().verifyIdToken(tk);
    if(!PODE.includes(String(dec.email||'').toLowerCase())){res.status(403).json({erro:'sem permissao'});return;}
  }catch(e){res.status(401).json({erro:'login'});return;}
  const executar=req.query.executar==='1';
  const [feed,site,jaTem]=await Promise.all([
    db.collection('rtcar_estoque_publico').where('status','in',STATUS).get(),
    db.collection('site_veiculos').get(),
    db.collection('fotos_estoque').get(),
  ]);
  const existentes=new Set(jaTem.docs.filter(d=>(d.data().fotos||[]).length).map(d=>d.id));
  const docs=site.docs.map(d=>({id:d.id,...d.data()}));
  const rel={carros:0,fotos:0,pulados:[],semFoto:[],feitos:[],erros:[]};
  for(const f of feed.docs){
    const chave=f.id;
    if(existentes.has(chave)){rel.pulados.push(chave);continue;}
    const cand=docs.filter(d=>d.id===chave||d.placaSistema===chave);
    cand.sort((a,b)=>((b.fotos||[]).length-(a.fotos||[]).length)||((a.oculto?1:0)-(b.oculto?1:0)));
    const caminhos=((cand[0]&&cand[0].fotos)||[]).map(caminhoDaUrl).filter(Boolean);
    if(!caminhos.length){rel.semFoto.push(chave);continue;}
    rel.carros++;rel.fotos+=caminhos.length;
    if(!executar){rel.feitos.push(`${chave}: ${caminhos.length}`);continue;}
    try{
      const fotos=[];const ts=Date.now();
      for(let i=0;i<caminhos.length;i++){
        const destino=`fotos_estoque/${chave}/${ts}_${String(i).padStart(2,'0')}_site.jpg`;
        const token=crypto.randomUUID();
        await bucket.file(caminhos[i]).copy(bucket.file(destino));
        await bucket.file(destino).setMetadata({contentType:'image/jpeg',cacheControl:'public,max-age=31536000',metadata:{firebaseStorageDownloadTokens:token,importadoDe:caminhos[i]}});
        fotos.push({url:`https://firebasestorage.googleapis.com/v0/b/${bucket.name}/o/${encodeURIComponent(destino)}?alt=media&token=${token}`,path:destino});
      }
      // create(): se alguem subiu fotos pelo sistema nesse meio tempo, nao sobrescreve
      await db.collection('fotos_estoque').doc(chave).create({chave,fotos,importadoDoSite:true,importadoDeDoc:cand[0].id,atualizadoEm:new Date().toISOString(),atualizadoPor:'Importação do site (Claude)'});
      rel.feitos.push(`${chave}: ${fotos.length}`);
    }catch(e){rel.erros.push(`${chave}: ${e.message}`);}
  }
  res.json({executado:executar,...rel});
});
