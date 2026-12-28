const {onRequest} = require('firebase-functions/v2/https');
const admin = require('firebase-admin');

admin.initializeApp();
const db = admin.firestore();
const SIM=require('./simulacao'); // depois do initializeApp (o modulo so' inicializa se ninguem inicializou)

function pad3(n){return String(n).padStart(3,'0');}
function hojeBR(){const d=new Date();return `${String(d.getDate()).padStart(2,'0')}/${String(d.getMonth()+1).padStart(2,'0')}/${d.getFullYear()}`;}
function hojeISO(){return new Date().toISOString().slice(0,10);}
// Igual a hojeBR(), mas com horario - usado so no "dt" do evento de historico
// (21/08/2026, a pedido do Rubens, pra dar pra ver o horario exato de cada
// etapa no painel de acompanhamento, nao so o dia).
// Cloud Functions roda em UTC - sem fixar o fuso, o horario saia 3h adiantado
// em relacao a Brasilia (02/10/2026, achado ao medir tempo de resposta).
function agoraBR(){
  const p=Object.fromEntries(new Intl.DateTimeFormat('pt-BR',{timeZone:'America/Sao_Paulo',day:'2-digit',month:'2-digit',year:'numeric',hour:'2-digit',minute:'2-digit',hour12:false}).formatToParts(new Date()).map(x=>[x.type,x.value]));
  return `${p.day}/${p.month}/${p.year} ${p.hour==='24'?'00':p.hour}:${p.minute}`;
}

// 25/08/2026: contato feito pelo botao de WhatsApp direto na pagina de um
// carro especifico nao vem com "interested_in_vehicle" preenchido - o unico
// lugar que menciona o veiculo e' o link da pagina, dentro de "message"
// (ex: "...pagina: https://rtcar.com.br/carros/ford/fiesta-se-1-6-16v-flex-5p/2018/1092057").
// Sem isso, esses leads ficavam sem nenhum veiculo de interesse gravado.
function veiculoDaUrlDaPagina(mensagem){
  const m=(mensagem||'').match(/rtcar\.com\.br\/carros\/([a-z0-9-]+)\/([a-z0-9-]+)\/(\d{4})\//i);
  if(!m)return '';
  const titleCase=s=>s.split('-').map(p=>p.charAt(0).toUpperCase()+p.slice(1)).join(' ');
  return `${titleCase(m[1])} ${titleCase(m[2])} ${m[3]}`;
}
function montarVeiculo(lead){
  const v=(lead.interested_in_vehicle||[])[0];
  if(v)return [v.brand,v.model,v.version].filter(Boolean).join(' ');
  return veiculoDaUrlDaPagina(lead.message);
}

// So os ultimos 8 digitos - mesmo criterio ja usado no eloa-bot (chaveTel)
// pra nao depender de DDI/"9" extra do celular brasileiro.
function normalizarTel(tel){
  const digitos=(tel||'').replace(/\D/g,'');
  return digitos.slice(-8)||null;
}

function montarObs(lead){
  const partes=[];
  if(lead.message)partes.push(lead.message);
  if(lead.negotiation_type)partes.push(`Tipo: ${lead.negotiation_type}`);
  const av=(lead.evaluated_vehicles||[])[0];
  if(av)partes.push(`Avaliação: ${[av.brand,av.model,av.year].filter(Boolean).join(' ')}${av.plate?' - placa '+av.plate:''}`);
  partes.push(`Autoconf lead #${lead.lead_id}${lead.store?' · '+lead.store:''}`);
  return partes.join('\n');
}

exports.autoconfWebhook = onRequest({region:'southamerica-east1'}, async (req,res)=>{
  if(req.method!=='POST'){res.status(405).send('Method not allowed');return;}
  const body=req.body||{};
  if(!body.lead_id){res.status(400).send('lead_id ausente');return;}

  try{
    /* 27/08/2026, a pedido da Aline: cadastro feito na tela de "Avaliacao"
       do Autoconf (avaliar um carro que o cliente quer vender/trocar - ver
       app.autoconf.com.br/avaliacao/create) nao e' um lead novo de verdade -
       o carro ja fica registrado la dentro do proprio Autoconf, e a
       avaliacao em si acontece depois, direto no CRM. Esse webhook so
       dispara como aviso de rotina do sistema deles; criar lead aqui so
       duplicava a informacao sem necessidade nenhuma. Identificado pelo
       campo "evaluated_vehicles" vir preenchido. */
    if(Array.isArray(body.evaluated_vehicles)&&body.evaluated_vehicles.length){
      res.status(200).send('cadastro de avaliacao, ignorado (nao vira lead)');
      return;
    }

    const dup=await db.collection('leads').where('autoconfLeadId','==',body.lead_id).limit(1).get();
    if(!dup.empty){res.status(200).send('duplicado, ignorado');return;}

    /* Intencao de compra (negotiation_type "Compra") vai 100% pra Milena,
       pula a triagem da I.A. e nao entra no rodizio Janderson/Maicon. */
    const intencaoCompra=(body.negotiation_type_slug||body.negotiation_type||'').toLowerCase()==='compra';
    const origemBruta=(body.origins&&body.origins[0]&&body.origins[0].nome)||'Outra';

    /* 22/08/2026, a pedido do Rubens: mesmo cliente contata por mais de uma
       plataforma (ex: Mercado Livre e depois Webmotors) — sem isso, cada
       contato virava um lead novo e independente, a Eva cumprimentava duas
       vezes pelo mesmo WhatsApp, e a resposta do cliente só "grudava" no
       lead mais recente (o mapa telefone->lead do eloa-bot é sobrescrito a
       cada saudação) — o lead mais antigo ficava zumbi, recebendo follow-up
       sozinho pra sempre. Agora, se já existe um lead ATIVO (IA ou
       Atendimento) com o mesmo telefone, não cria lead novo nenhum — só
       mescla a informação no lead existente. Se o lead antigo já estava
       Vendido/Perdido, conta como contato novo de verdade (não é
       duplicado, é uma nova oportunidade). */
    const telNorm=normalizarTel(body.mobile_phone||body.phone);
    // 29/11/2026 (Aline): cliente que SIMULOU FINANCIAMENTO (ex.: Webmotors "demonstrou interesse ao realizar uma
    // simulacao de financiamento") nao passa pela Eva - vai direto pro vendedor com alerta LIGUE AGORA, e quem ja'
    // esta' no CRM (ate' Perdido/Resgate) volta pro vendedor. Regra em simulacao.js.
    const simulou=!intencaoCompra&&(SIM.ehSimulacao(body.message)||SIM.ehSimulacao(montarObs(body)));
    const infoSim={origem:origemBruta,nome:body.name||'',telefone:body.mobile_phone||body.phone||'',veiculo:montarVeiculo(body)};
    if(telNorm){
      const candidatos=await db.collection('leads').where('clienteTelNorm','==',telNorm).get();
      const docsCand=candidatos.docs.map(d=>({_id:d.id,...d.data()}));
      const ativo=docsCand.find(l=>l.st==='ia'||l.st==='atendimento')||(simulou?SIM.leadParaVoltar(docsCand):null);
      if(ativo&&simulou){
        await db.collection('leads').doc(ativo._id).update({historico:[...(ativo.historico||[]),{dt:agoraBR(),icone:'gold',acao:'🔗 Contato duplicado (outra plataforma)',
          obs:`Cliente entrou em contato de novo via ${origemBruta}${infoSim.veiculo?` — interesse em: ${infoSim.veiculo}`:''}, com SIMULAÇÃO DE FINANCIAMENTO (Autoconf lead #${body.lead_id}).`,by:'Autoconf'}],
          ...(!ativo.veiculo&&infoSim.veiculo?{veiculo:infoSim.veiculo}:{})});
        await SIM.direcionarSimulacao(ativo._id,infoSim);
        res.status(200).send('mesclado com lead existente (simulou)');
        return;
      }
      if(ativo){
        const origemNova=(body.negotiation_type_slug||body.negotiation_type||'').toLowerCase()==='compra'?'Compra':((body.origins&&body.origins[0]&&body.origins[0].nome)||'Outra');
        const veiculoNovo=montarVeiculo(body);
        const historicoNovo=[...(ativo.historico||[]),{
          dt:agoraBR(),
          icone:'gold',
          acao:'🔗 Contato duplicado (outra plataforma)',
          obs:`Cliente também entrou em contato via ${origemNova}${veiculoNovo?` — interesse em: ${veiculoNovo}`:''}. Mesclado com este atendimento (Autoconf lead #${body.lead_id}).`,
          by:'Autoconf',
        }];
        const atualizacoes={historico:historicoNovo};
        if(!ativo.veiculo&&veiculoNovo)atualizacoes.veiculo=veiculoNovo;
        await db.collection('leads').doc(ativo._id).update(atualizacoes);

        if(ativo.st==='atendimento'&&ativo.captador){
          await db.collection('mensagens_avulsas').add({
            destino:ativo.captador,
            texto:`Só um adendo sobre ${ativo.clienteNome||ativo._id}: ele também entrou em contato agora via ${origemNova}${veiculoNovo?`, demonstrando interesse em ${veiculoNovo}`:''}. Não é um lead novo — é o mesmo cliente que você já está atendendo (${ativo._id}).`,
            enviadaEm:'',
            criadaEm:new Date().toISOString(),
          });
        }

        res.status(200).send('mesclado com lead existente');
        return;
      }
    }

    /* 20/08/2026: leads com essas origens sao, na pratica, clientes que o
       vendedor ja atende pessoalmente e cadastrou manualmente no CRM — o
       Autoconf so foi usado por engano/costume pra registrar o contato.
       Nao devem ir pra Eva (ela nao sabe que ja existe atendimento humano
       rolando) nem entrar no rodizio (nao sao leads novos de verdade). Ficam
       em "atendimento" sem vendedor, pra alguem confirmar manualmente. */
    const ORIGENS_CADASTRO_MANUAL=['Loja','Carteira de clientes','Passante'];
    const cadastroManual=!intencaoCompra&&ORIGENS_CADASTRO_MANUAL.includes(origemBruta);

    const origem=intencaoCompra?'Compra':origemBruta;
    const vaiDiretoAtendimento=intencaoCompra||cadastroManual;

    // ATIVADO 20/09/2026, DESATIVADO 23/09/2026 a pedido da Aline (repos o
    // credito da Anthropic - "pode tirar o desvio e deixa os 3 vendedores
    // no rodizio"). Ficou ativo entre 20 e 23/09/2026, enquanto os
    // creditos da Anthropic estavam zerados e a Eva nao conseguia gerar
    // nenhuma resposta - nesse periodo, leads normais pulavam direto pra
    // Atendimento (rodizio) em vez de esperar a Eva na I.A. Mesma lista/
    // mesmo doc Firestore (leads_config/rodizio) que o eloa-bot usa,
    // fica sincronizado se precisar reativar de novo no futuro.
    const BYPASS_EVA_TEMPORARIO=false;
    const RODIZIO_TEMPORARIO=['Janderson','Maicon','Isadora'];
    // 05/10/2026, a pedido da Aline: lead do Mercado Livre nao passa pela
    // Eva - vai direto pra esteira de Atendimento, ja com vendedor sorteado
    // pelo rodizio (mesmo caminho do BYPASS acima). O eloa-bot avisa o
    // vendedor por WhatsApp (getLeadsParaNotificarVendedor).
    const mercadoLivre=origemBruta.toLowerCase().replace(/[^a-z]/g,'')==='mercadolivre';
    const semEva=(BYPASS_EVA_TEMPORARIO||mercadoLivre||simulou)&&!vaiDiretoAtendimento;
    let novoIdCriado='',captadorCriado='';

    // 22/08/2026: a criacao do lead inteiro agora acontece DENTRO da mesma
    // transacao que reserva o numero de sequencia. Antes eram duas operacoes
    // separadas (reservar o numero, depois gravar o lead) - qualquer falha
    // entre uma e outra "gastava" o numero sem nunca criar o lead de
    // verdade, de forma silenciosa (bug real: 13 numeros de sequencia
    // perdidos entre 18-22/08/2026, incluindo um cliente real - Maycon -
    // que so foi notado por acaso dias depois). Agora ou as duas coisas
    // acontecem juntas, ou nenhuma acontece - o Firestore desfaz tudo
    // sozinho se der erro no meio.
    await db.runTransaction(async tx=>{
      const refSeq=db.collection('leads_config').doc('mk');
      const snapSeq=await tx.get(refSeq);
      const refRodizio=db.collection('leads_config').doc('rodizio');
      // Todo tx.get() precisa vir antes de qualquer tx.set() na mesma
      // transacao - por isso le o doc do rodizio aqui mesmo sem uso ainda.
      const snapRodizio=semEva?await tx.get(refRodizio):null;

      const seq=((snapSeq.exists&&snapSeq.data().leadSeq)||0)+1;
      const novoId=`LEAD-${pad3(seq)}`;
      let captador=intencaoCompra?'Milena':'';
      let idxRodizioUsado=null;
      if(semEva){
        const dadosRodizio=snapRodizio.exists?snapRodizio.data():{};
        const ativos=RODIZIO_TEMPORARIO.filter(n=>dadosRodizio.ativos?.[n]!==false);
        const lista=ativos.length?ativos:RODIZIO_TEMPORARIO;
        idxRodizioUsado=dadosRodizio.idx||0;
        captador=lista[idxRodizioUsado%lista.length];
      }
      const vaiParaAtendimento=vaiDiretoAtendimento||semEva;

      const lead={
        id:novoId,
        dt:hojeBR(),
        dtISO:hojeISO(),
        // 23/08/2026: o CRM passou a acessar o Firestore pelo SDK (nao mais
        // por REST cru), e o SDK do navegador nao expoe a data de criacao
        // real do documento (isso so existia no formato REST antigo) - sem
        // este campo, o cronometro da coluna I.A. no CRM para de funcionar
        // pra leads novos.
        _criadoEm:new Date().toISOString(),
        st:vaiParaAtendimento?'atendimento':'ia',
        by:'',
        captador,
        uid:'',
        origem,
        clienteNome:body.name||'',
        clienteTel:body.mobile_phone||body.phone||'',
        clienteTelNorm:normalizarTel(body.mobile_phone||body.phone)||'',
        clienteEmail:body.email||'',
        veiculo:montarVeiculo(body),
        valor:'',
        obs:montarObs(body),
        convertido:false,
        dtVenda:'',
        motivoPerda:'',
        historico:[{dt:agoraBR(),icone:'blue',acao:'Lead criado',obs:intencaoCompra?'Via Autoconf — intenção de compra, atribuído direto à Milena':(cadastroManual?`Via Autoconf (${origem}) — provável cadastro manual de vendedor, não encaminhado à Eva; verificar e atribuir manualmente`:(semEva?(mercadoLivre?`Via Autoconf (${origem}) — Mercado Livre vai direto pro rodízio, sem passar pela Eva — vendedor: ${captador}`:`Via Autoconf (${origem}) — Eva em pausa (créditos), encaminhado direto pro rodízio — vendedor: ${captador}`):`Via Autoconf (${origem}) — aguardando resposta do cliente pra entrar no rodízio`)),by:'Autoconf'}],
        pendente_at:'',
        pendente_end:'',
        atendimento_at:vaiParaAtendimento?new Date().toISOString():'',
        atendimento_end:'',
        notificacaoVendedorEm:simulou&&semEva?new Date().toISOString():'', // simulou: o aviso e' o LIGUE AGORA, nao o padrao
        ...(simulou&&semEva?{simulouFinanciamento:{origem:origemBruta,em:new Date().toISOString(),veiculo:infoSim.veiculo}}:{}),
        autoconfLeadId:body.lead_id,
      };

      tx.set(refSeq,{leadSeq:seq},{merge:true});
      if(semEva)tx.set(refRodizio,{idx:idxRodizioUsado+1},{merge:true});
      tx.set(db.collection('leads').doc(novoId),lead);
      novoIdCriado=novoId;captadorCriado=captador;
    });
    if(simulou&&semEva&&novoIdCriado&&captadorCriado){
      try{await SIM.avisarLeadNovoSimulou(novoIdCriado,captadorCriado,infoSim);}catch(e){console.error('aviso simulou',e);}
    }

    res.status(200).send('ok');
  }catch(e){
    console.error(e);
    // 22/08/2026: antes, um erro aqui so ficava no log do Cloud Functions
    // (que ninguem olha no dia a dia) - o lead sumia sem ninguem saber.
    // Agora grava o corpo bruto recebido numa colecao separada, pra nunca
    // perder o dado de verdade, e o eloa-bot avisa por WhatsApp assim que
    // encontrar um erro novo aqui (ver getErrosWebhookParaNotificar).
    try{
      await db.collection('erros_webhook').add({
        criadoEm:new Date().toISOString(),
        erro:String((e&&e.message)||e),
        body,
        notificadoEm:'',
      });
    }catch(e2){
      console.error('Falha ao registrar erro do webhook:',e2);
    }
    res.status(500).send('erro interno');
  }
});

Object.assign(exports,require('./litoralcar'));
Object.assign(exports,require('./cadastro'));
Object.assign(exports,require('./sync-venda'));
Object.assign(exports,require('./diagnostico'));
Object.assign(exports,require('./litoralcar-email'));
Object.assign(exports,require('./admin-usuarios'));
Object.assign(exports,require('./diag-estoque'));
Object.assign(exports,require('./migrar-site'));
Object.assign(exports,require('./vincular-estoque'));
Object.assign(exports,require('./historico-hora'));
Object.assign(exports,require('./despublicar-vendidos'));
Object.assign(exports,require('./aviso-fotos'));
Object.assign(exports,require('./webmotors'));
Object.assign(exports,require('./relacionamento'));
Object.assign(exports,require('./mercadolivre'));
Object.assign(exports,require('./instagram'));
Object.assign(exports,require('./whatsapp'));
Object.assign(exports,require('./olx'));
Object.assign(exports,require('./napista'));
Object.assign(exports,require('./conferencia-vendas'));
Object.assign(exports,require('./eva-vigia'));
Object.assign(exports,require('./fotos-estoque'));
Object.assign(exports,require('./importar-fotos-site'));
Object.assign(exports,require('./site-contato')); // formularios do site publico (08/12/2026)
Object.assign(exports,require('./catalogo-meta')); // catalogo de carros do Meta (09/12/2026)
Object.assign(exports,require('./site-fotos-para-sistema')); // fotos do admin do site -> sistema (09/12/2026)
