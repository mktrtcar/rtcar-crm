const {onDocumentWritten} = require('firebase-functions/v2/firestore');
const admin = require('firebase-admin');
if(!admin.apps.length)admin.initializeApp();
const db = admin.firestore();

/* Fotos do SITE -> SISTEMA (09/12/2026, pedido da Aline: "quando atualizar a foto la' [admin do
   site], pode atualizar aqui [sistema] tambem, automatico"). E' a volta do fotosEstoqueParaSite
   (sistema -> site). Quando a lista de fotos de um carro do site muda (anexar, excluir, arrastar
   pra mudar a ordem no admin), grava a mesma lista (mesmas URLs, mesma ordem, 1a = capa) em
   fotos_estoque/{chave}, que e' o que o sistema mostra no Estoque/Preparacao.

   Sem loop: se a lista do site ja e' igual a do sistema (ex.: foi o proprio fotosEstoqueParaSite
   que gravou), nao faz nada. Chave = id do feed rtcar_estoque_publico (doc do site ou placaSistema).
   So' carro que existe no sistema. A arte "em preparacao" (fora do nosso Storage) nunca vai pro sistema. */
const urlDe=f=>typeof f==='string'?f:(f&&f.url)||'';
const nossas=lista=>(lista||[]).map(urlDe).filter(u=>u&&/rtcarprograma/.test(u)&&!/em-preparacao/i.test(u));

function caminhoDaUrl(u,bucket){
  const a=`https://storage.googleapis.com/${bucket}/`;
  if(u.startsWith(a))return decodeURIComponent(u.slice(a.length).split('?')[0]);
  const m=u.match(/^https:\/\/firebasestorage\.googleapis\.com\/v0\/b\/([^/]+)\/o\/([^?]+)/);
  return m?decodeURIComponent(m[2]):'';
}

exports.siteFotosParaSistema=onDocumentWritten({region:'southamerica-east1',document:'site_veiculos/{id}'},async(event)=>{
  const depois=event.data?.after?.exists?event.data.after.data():null;
  if(!depois)return;
  const antes=event.data?.before?.exists?event.data.before.data():null;
  const urls=nossas(depois.fotos);
  if(JSON.stringify(urls)===JSON.stringify(nossas(antes&&antes.fotos)))return; // fotos nao mudaram
  if(!urls.length)return; // nunca esvazia o sistema por causa do site
  const id=event.params.id;
  let chave='';
  for(const c of [id,depois.placaSistema].filter(Boolean)){
    if((await db.collection('rtcar_estoque_publico').doc(String(c)).get()).exists){chave=String(c);break;}
  }
  if(!chave)return; // carro so' do site (ex.: 0 km fora do estoque)
  const ref=db.collection('fotos_estoque').doc(chave);
  const atual=(await ref.get()).data()||{};
  if(JSON.stringify((atual.fotos||[]).map(urlDe))===JSON.stringify(urls))return; // ja' igual (evita loop)
  const bucket=admin.storage().bucket().name;
  await ref.set({chave,fotos:urls.map(url=>({url,path:caminhoDaUrl(url,bucket)})),
    atualizadoEm:new Date().toISOString(),atualizadoPor:'Admin do site (automático)',doSite:true,doSiteDoc:id},{merge:true});
  console.log(`siteFotosParaSistema: ${id} -> fotos_estoque/${chave} (${urls.length} fotos)`);
});
