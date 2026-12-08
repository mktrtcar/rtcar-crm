const {onRequest} = require('firebase-functions/v2/https');
const admin = require('firebase-admin');
if(!admin.apps.length)admin.initializeApp();
const db = admin.firestore();

/* Formularios do site publico (08/12/2026, pedido da Aline - substitui os
   formularios do site da Autoconf antes de www.rtcar.com.br vir para o nosso):
   - tipo 'venda'     -> "Venda seu carro": lead origem 'Compra', direto pra
                         Milena (st atendimento), igual o Compra do Autoconf.
                         A Eva avisa a Milena (ciclo de notificacao do bot).
   - tipo 'interesse' -> "Prefere que a gente te chame?" na pagina do carro:
                         lead origem 'Google + Site' com o carro, st 'ia' - a
                         Eva faz o primeiro contato, igual lead de portal.
   Cliente que ja tem lead ATIVO (mesmo telefone) nao vira lead novo: entra no
   historico do lead existente (e o vendedor e' avisado, se ja estiver com um).
   Anti-robo: campo escondido (hp) + no maximo 1 envio por telefone/tipo/dia
   + so' aceita chamadas vindas do nosso site. */
const ORIGENS=[/^https:\/\/(www\.)?rtcar\.com\.br$/,/^https:\/\/rtcar-site\.(web\.app|firebaseapp\.com)$/,/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/];

const limpa=(s,n)=>String(s||'').replace(/[<>]/g,'').replace(/\s+/g,' ').trim().slice(0,n);
const pad3=n=>String(n).padStart(3,'0');
function agoraBR(){
  const p=Object.fromEntries(new Intl.DateTimeFormat('pt-BR',{timeZone:'America/Sao_Paulo',day:'2-digit',month:'2-digit',year:'numeric',hour:'2-digit',minute:'2-digit',hour12:false}).formatToParts(new Date()).map(x=>[x.type,x.value]));
  return {dia:`${p.day}/${p.month}/${p.year}`,dt:`${p.day}/${p.month}/${p.year} ${p.hour==='24'?'00':p.hour}:${p.minute}`,iso:`${p.year}-${p.month}-${p.day}`};
}
function telBR(d){
  if(d.startsWith('55')&&d.length>=12)d=d.slice(2);
  if(d.length===11)return `(${d.slice(0,2)}) ${d.slice(2,7)}-${d.slice(7)}`;
  if(d.length===10)return `(${d.slice(0,2)}) ${d.slice(2,6)}-${d.slice(6)}`;
  return d;
}

exports.siteContato=onRequest({region:'southamerica-east1',cors:ORIGENS,maxInstances:3,timeoutSeconds:30},async(req,res)=>{
  if(req.method!=='POST'){res.status(405).json({erro:'metodo'});return;}
  const origemReq=String(req.headers.origin||'');
  if(!ORIGENS.some(r=>r.test(origemReq))){res.status(403).json({erro:'origem'});return;}
  const b=req.body||{};
  if(b.hp){res.json({ok:true});return;} // robo preencheu o campo escondido: finge que deu certo e nao grava
  const tipo=b.tipo==='venda'?'venda':(b.tipo==='interesse'?'interesse':'');
  const nome=limpa(b.nome,80);
  let dig=String(b.tel||'').replace(/\D/g,'');
  if(dig.startsWith('55')&&dig.length>=12)dig=dig.slice(2);
  const carro=limpa(b.carro,80),ano=limpa(b.ano,12),km=limpa(b.km,15);
  const veiculo=limpa(b.veiculoTitulo,120),pagina=limpa(b.pagina,300),utm=limpa(b.utm,200);
  if(!tipo||nome.length<2||dig.length<10||dig.length>11||(tipo==='venda'&&carro.length<2)){res.status(400).json({erro:'dados'});return;}

  const telNorm=dig.slice(-8); // mesmo criterio do CRM/Eva (chaveTel = ultimos 8 digitos)
  const t=agoraBR();
  const refEnvio=db.collection('site_contatos').doc(`${dig}_${t.iso}_${tipo}`);
  try{await refEnvio.create({criadoEm:new Date().toISOString(),tipo,nome,tel:dig});}
  catch(e){res.json({ok:true,repetido:true});return;} // ja mandou hoje: nao duplica

  const obs=tipo==='venda'
    ?`Formulário "Venda seu carro" do site — Carro: ${carro}${ano?' · Ano: '+ano:''}${km?' · KM: '+km:''}${utm?'\nOrigem da visita: '+utm:''}`
    :`Formulário "Prefere que a gente te chame?" do site — interesse em: ${veiculo||'(carro não informado)'}${pagina?' ('+pagina+')':''}${utm?'\nOrigem da visita: '+utm:''}`;
  const origem=tipo==='venda'?'Compra':'Google + Site';

  const cand=await db.collection('leads').where('clienteTelNorm','==',telNorm).get();
  const ativo=cand.docs.map(d=>({_id:d.id,...d.data()})).find(l=>!['vendido','perdido'].includes(l.st));
  if(ativo){
    await db.collection('leads').doc(ativo._id).update({historico:[...(ativo.historico||[]),{dt:t.dt,icone:'gold',acao:'🔗 Contato duplicado (formulário do site)',obs,by:'Site'}]});
    if(ativo.st==='atendimento'&&ativo.captador){
      await db.collection('mensagens_avulsas').add({destino:ativo.captador,
        texto:`Só um adendo sobre ${ativo.clienteNome||ativo._id}: preencheu agora o formulário do site${tipo==='venda'?` para VENDER o carro dele (${carro}${ano?' '+ano:''})`:(veiculo?`, com interesse em ${veiculo}`:'')}. Não é lead novo — é o cliente que você já está atendendo (${ativo._id}).`,
        enviadaEm:'',criadaEm:new Date().toISOString()});
    }
    await refEnvio.set({leadId:ativo._id,mesclado:true},{merge:true});
    res.json({ok:true});return;
  }

  let novoId='';
  await db.runTransaction(async tx=>{
    const refSeq=db.collection('leads_config').doc('mk');
    const snap=await tx.get(refSeq);
    const seq=((snap.exists&&snap.data().leadSeq)||0)+1;
    novoId='LEAD-'+pad3(seq);
    tx.set(refSeq,{leadSeq:seq},{merge:true});
    const venda=tipo==='venda';
    tx.set(db.collection('leads').doc(novoId),{
      id:novoId,dt:t.dia,dtISO:t.iso,_criadoEm:new Date().toISOString(),
      st:venda?'atendimento':'ia',by:'',captador:venda?'Milena':'',uid:'',origem,
      clienteNome:nome,clienteTel:telBR(dig),clienteTelNorm:telNorm,clienteEmail:'',
      veiculo:venda?'':veiculo,valor:'',obs,convertido:false,dtVenda:'',motivoPerda:'',
      historico:[{dt:t.dt,icone:'blue',acao:'Lead criado',obs:venda?'Via formulário "Venda seu carro" do site — intenção de compra, atribuído direto à Milena':'Via formulário do site — aguardando a Eva fazer o primeiro contato',by:'Site'}],
      pendente_at:'',pendente_end:'',atendimento_at:venda?new Date().toISOString():'',atendimento_end:'',notificacaoVendedorEm:'',
      formularioSite:tipo,
    });
  });
  await refEnvio.set({leadId:novoId},{merge:true});
  res.json({ok:true});
});
