const {onDocumentWritten} = require('firebase-functions/v2/firestore');
const admin = require('firebase-admin');
if(!admin.apps.length)admin.initializeApp();
const db = admin.firestore();

/* Fotos do anuncio pelo sistema principal (08/12/2026, pedido da Aline).
   A etapa "Fotos" da Preparacao Show Room (sistema da Marcela, v1.11.593)
   ganhou o botao SUBIR FOTOS: as fotos ficam no nosso Firebase
   (Storage fotos_estoque/{chave}/ + Firestore fotos_estoque/{chave}), com
   chave = mesmo id do feed rtcar_estoque_publico (= id do doc no site).
   Antes a Aline cadastrava o carro + fotos no Autoconf so' pra elas chegarem
   no site (sitePuxarFotosAutoconf) - e' o que falta pra cancelar o Autoconf.

   Aqui: cada vez que a lista muda, copia as URLs (na ordem, 1a = capa) pro
   doc do site e pras copias vinculadas a ele (placaSistema - copias que
   vieram do Autoconf e aparecem no lugar do doc do sistema). Marca
   fotosBloqueadas, entao a rotina do Autoconf nao mexe mais nelas. Os
   portais (Webmotors, Na Pista, OLX, ML, LitoralCar) pegam as fotos do site.
   Lista que ficou vazia so' limpa o site se antes tinha foto (exclusao de
   verdade) - doc novo vazio nunca apaga fotos que ja estavam no site. */
const urlsDe=(d)=>((d&&d.fotos)||[]).map(f=>typeof f==='string'?f:f&&f.url).filter(Boolean);

async function aplicarFotosEstoqueNoSite(chave,urls){
  const refs=[];
  const doc=await db.collection('site_veiculos').doc(chave).get();
  if(doc.exists)refs.push(doc.ref);
  (await db.collection('site_veiculos').where('placaSistema','==',chave).get()).docs.forEach(d=>{if(d.id!==chave)refs.push(d.ref);});
  const agora=new Date().toISOString();
  for(const r of refs)await r.set({fotos:urls,fotosBloqueadas:true,fotosDoSistema:true,fotosDoSistemaEm:agora},{merge:true});
  return refs.map(r=>r.id);
}

exports.fotosEstoqueParaSite=onDocumentWritten({region:'southamerica-east1',document:'fotos_estoque/{chave}'},async(event)=>{
  const depois=event.data?.after?.exists?event.data.after.data():null;
  if(!depois)return;
  const antes=event.data?.before?.exists?event.data.before.data():null;
  // Importacao unica do site (importar-fotos-site.js): as fotos do site ja sao essas - nao regrava o site.
  if(!antes&&depois.importadoDoSite)return;
  const urls=urlsDe(depois),urlsAntes=urlsDe(antes);
  if(!urls.length&&!urlsAntes.length)return;
  if(JSON.stringify(urls)===JSON.stringify(urlsAntes)&&antes)return;
  const docs=await aplicarFotosEstoqueNoSite(event.params.chave,urls);
  console.log(`fotosEstoqueParaSite: ${event.params.chave} -> ${urls.length} foto(s) em ${docs.length?docs.join(', '):'(carro ainda nao esta no site - entra quando o sistema criar o doc)'}`);
});

