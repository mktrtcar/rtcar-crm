const {onRequest} = require('firebase-functions/v2/https');
const admin = require('firebase-admin');
if(!admin.apps.length)admin.initializeApp();
const db = admin.firestore();

/* Catalogo de carros para o Meta (Facebook/Instagram) - 09/12/2026, pedido da Aline.
   Substitui o feed do Autoconf (autoconf-prod.s3.../facebook/....xml), que o Autoconf
   para de atualizar quando for desligado. Mesmo formato (RSS do Google Merchant,
   que o Gerenciador de Comercio do Meta aceita como "feed de dados" agendado).
   Endereco publico: https://rtcar.com.br/catalogo-meta.xml (rewrite do Hosting).
   Entram os carros visiveis do site com preco e pelo menos uma foto. */

const SITE='https://rtcar.com.br/';
const parsePreco=x=>{
  if(typeof x==='number')return x;
  let s=String(x||'').replace(/[^\d.,]/g,'');
  if(!s)return 0;
  if(s.includes(','))s=s.replace(/\./g,'').replace(',','.');
  else if(/^\d{1,3}(\.\d{3})+$/.test(s))s=s.replace(/\./g,'');
  return parseFloat(s)||0;
};
// Mesma regra do site: precoPor (promocao) vence; R$ 0/1 = sem preco.
const precoDe=v=>{
  if(v.precoOculto)return 0;
  const por=parsePreco(v.precoPor),p=parsePreco(v.preco);
  if(por<=1&&p<=1)return 0;
  return por>1?por:p;
};
const esc=t=>String(t==null?'':t).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&apos;'}[c]));
const urlFoto=f=>typeof f==='string'?f:(f&&f.url)||'';
const cap=t=>String(t||'').toLowerCase().replace(/(^|\s)\S/g,c=>c.toUpperCase());

function itemXml(id,v){
  const fotos=(v.fotos||[]).map(urlFoto).filter(u=>/^https?:\/\//.test(u));
  const preco=precoDe(v);
  if(!fotos.length||!preco)return '';
  const titulo=[v.marca,v.modelo,v.versao].filter(Boolean).join(' ').replace(/\s+/g,' ').trim();
  const km=Number(String(v.km??'').replace(/\D/g,''));
  const partes=[titulo,v.ano,v.combustivel,v.cambio,v.cor?cap(v.cor):'',Number.isFinite(km)&&String(v.km??'')!==''?km.toLocaleString('pt-BR')+' km':'',v.garantia||''].filter(Boolean);
  const opc=(v.opcionais||[]).slice(0,8);
  const desc=partes.join(' · ')+(opc.length?'. Opcionais: '+opc.join(', '):'')+'. RT Car · Otto Renaux, 135 · Brusque/SC.';
  const novo=!!v.zeroKm||(Number.isFinite(km)&&km===0&&String(v.km??'')!=='');
  return '<item>'+
    '<g:id>'+esc(id)+'</g:id>'+
    '<g:title>'+esc(titulo.slice(0,150))+'</g:title>'+
    '<g:description>'+esc(desc.slice(0,5000))+'</g:description>'+
    '<g:availability>in stock</g:availability>'+
    '<g:condition>'+(novo?'new':'used')+'</g:condition>'+
    '<g:link>'+esc(SITE+'#/carro/'+encodeURIComponent(id))+'</g:link>'+
    '<g:image_link>'+esc(fotos[0])+'</g:image_link>'+
    fotos.slice(1,11).map(u=>'<g:additional_image_link>'+esc(u)+'</g:additional_image_link>').join('')+
    '<g:brand>'+esc(v.marca||'RT Car')+'</g:brand>'+
    (v.cor?'<g:color>'+esc(cap(v.cor))+'</g:color>':'')+
    '<g:google_product_category>1267</g:google_product_category>'+
    '<g:price>'+preco.toFixed(2)+' BRL</g:price>'+
    (v.carroceria?'<g:product_type>'+esc(v.carroceria)+'</g:product_type>':'')+
    '</item>';
}

exports.catalogoMeta=onRequest({region:'southamerica-east1',memory:'256MiB',invoker:'public'},async(req,res)=>{
  try{
    const snap=await db.collection('site_veiculos').get();
    const itens=[];
    snap.docs.forEach(d=>{const v=d.data();if(v.oculto)return;const x=itemXml(d.id,v);if(x)itens.push(x);});
    const xml='<?xml version="1.0" encoding="UTF-8"?>'+
      '<rss xmlns:g="http://base.google.com/ns/1.0" version="2.0"><channel>'+
      '<title>RT Car - Estoque</title><description>Carros seminovos RT Car - Brusque/SC</description><link>'+SITE+'</link>'+
      itens.join('')+'</channel></rss>';
    res.set('Content-Type','application/xml; charset=utf-8');
    res.set('Cache-Control','public, max-age=900');
    res.status(200).send(xml);
  }catch(e){
    console.error('catalogoMeta',e);
    res.status(500).send('erro');
  }
});
