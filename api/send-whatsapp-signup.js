async function getEnvConfig() {
  const supabaseUrl =
    process.env.SUPABASE_URL ||
    process.env.VITE_SUPABASE_URL;

  const supabaseServiceKey =
    process.env.SUPABASE_SERVICE_ROLE_KEY;

  const zapiInstanceId =
    process.env.ZAPI_INSTANCE_ID;

  const zapiToken =
    process.env.ZAPI_TOKEN;

  const zapiClientToken =
    process.env.ZAPI_CLIENT_TOKEN;

  return {
    supabaseUrl,
    supabaseServiceKey,
    zapiInstanceId,
    zapiToken,
    zapiClientToken
  };
}

export default async function handler(req, res) {
  // Configuração de CORS
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,OPTIONS,PATCH,DELETE,POST,PUT');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'X-CSRF-Token, X-Requested-With, Accept, Accept-Version, Content-Length, Content-MD5, Content-Type, Date, X-Api-Version'
  );

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  // Parse de query parameters
  let query = req.query || {};
  if (req.url && req.url.includes('?')) {
    try {
      const urlObj = new URL(req.url, 'http://localhost');
      query = { ...Object.fromEntries(urlObj.searchParams.entries()), ...query };
    } catch (e) { }
  }

  let body = req.body;
  if (typeof body === 'string') {
    try {
      body = JSON.parse(body);
    } catch (e) {
      body = {};
    }
  }
  body = body || {};

  const isConfirmRedirect =
    query.action === 'confirm_redirect' ||
    body.action === 'confirm_redirect';

  const isConfirmAction =
    isConfirmRedirect ||
    query.action === 'confirm' ||
    body.action === 'confirm';

  if (req.method !== 'POST' && !isConfirmAction) {
    return res.status(405).json({ success: false, error: 'Método não permitido. Use POST.' });
  }

  try {
    const cleanEmail = String(body.email || query.email || '').trim().toLowerCase();
    const config = await getEnvConfig();
    const { supabaseUrl, supabaseServiceKey, zapiInstanceId, zapiToken, zapiClientToken } = config;

    // Define a URL base pública de produção
    let baseUrl = process.env.APP_URL || process.env.VITE_APP_URL || '';
    if (!baseUrl) {
      const incoming = (req.headers.origin || '').trim();
      if (incoming && !incoming.includes('localhost') && !incoming.includes('127.0.0.1')) {
        baseUrl = incoming;
      } else {
        baseUrl = 'https://novocliente-ten.vercel.app';
      }
    }

    // 0. Ação de Confirmação (ao clicar no link do WhatsApp ou chamada direta via API)
    if (isConfirmAction && cleanEmail) {
      if (supabaseUrl && supabaseServiceKey) {
        try {
          // 1. Marca imediatamente whatsapp_confirmed: true na tabela novo_cliente.data_new_cliente via service_role
            await fetch(`${supabaseUrl.replace(/\/$/, '')}/rest/v1/data_new_cliente?email=ilike.${encodeURIComponent(cleanEmail)}`, {
              method: 'PATCH',
              headers: {
                'apikey': supabaseServiceKey,
                'Authorization': `Bearer ${supabaseServiceKey}`,
                'Content-Type': 'application/json',
                'Prefer': 'return=minimal',
                'Accept-Profile': 'novo_cliente',
                'Content-Profile': 'novo_cliente'
              },
              body: JSON.stringify({ whatsapp_confirmed: true })
            }).catch(errTab => console.warn('Erro ao atualizar whatsapp_confirmed em data_new_cliente:', errTab));

            // 2. AUDITORIA PREVENTIVA: Consulta de Protestos e Bureau ANTES de qualquer envio ao ERP Moinho
            try {
              // Busca o registro completo e mais recente do cliente no schema novo_cliente
                const clientFullRes = await fetch(`${supabaseUrl.replace(/\/$/, '')}/rest/v1/data_new_cliente?email=ilike.${encodeURIComponent(cleanEmail)}&select=*&order=criado_em.desc.nullslast&limit=1`, {
                  headers: {
                    'apikey': supabaseServiceKey,
                    'Authorization': `Bearer ${supabaseServiceKey}`,
                    'Accept-Profile': 'novo_cliente'
                  }
                });

                if(clientFullRes.ok) {
            const fullList = await clientFullRes.json();
            const clientRecord = fullList && fullList[0];

            if(clientRecord) {
              // Se o cliente já possui código no ERP (cd_clien), não reenvia para evitar duplicidade
              if (clientRecord.cd_clien) {
                console.log(`Cliente ${cleanEmail} já possui cd_clien (${clientRecord.cd_clien}). Envio duplicado ignorado.`);
              } else {
                const isPJRecord = String(clientRecord.tipo_pessoa || '').toUpperCase() === 'PJ';
                const docClean = String(clientRecord.cpf_cnpj || '').replace(/\D/g, '');

                // Checagem de tempo de fundação para PJ (regra 6 meses)
                const dtAbertura = clientRecord.data_abertura || clientRecord.data_inicio_atividade;
                let isAte6Meses = false;
                if (dtAbertura) {
                  const d = new Date(dtAbertura);
                  if (!isNaN(d.getTime())) {
                    const diffDays = Math.floor((new Date().getTime() - d.getTime()) / (1000 * 60 * 60 * 24));
                    isAte6Meses = diffDays >= 0 && diffDays <= 180;
                  }
                } else {
                  const obsMatch = String(clientRecord.observacoes || '').match(/Abertura:\s*([0-9]{2}\/[0-9]{2}\/[0-9]{4}|[0-9]{4}-[0-9]{2}-[0-9]{2})/i);
                  if (obsMatch) {
                    const rawD = obsMatch[1];
                    let d;
                    if (rawD.includes('/')) {
                      const [dia, mes, ano] = rawD.split('/');
                      d = new Date(`${ano}-${mes}-${dia}`);
                    } else {
                      d = new Date(rawD);
                    }
                    if (!isNaN(d.getTime())) {
                      const diffDays = Math.floor((new Date().getTime() - d.getTime()) / (1000 * 60 * 60 * 24));
                      isAte6Meses = diffDays >= 0 && diffDays <= 180;
                    }
                  }
                }

                // Consulta de Protestos Direct Data (SEMPRE antes de definir o limite enviado ao Moinho)
                let totalProtestos = clientRecord.total_protestos !== null && clientRecord.total_protestos !== undefined
                  ? Number(clientRecord.total_protestos)
                  : null;
                let cenprotUrl = clientRecord.doc_cenprot_url || null;

                const directToken = process.env.DIRECTD_TOKEN;
                if (docClean && directToken && totalProtestos === null) {
                  try {
                    console.log(`Consultando protestos Direct Data preventivamente para ${docClean}...`);
                    const protRes = await fetch(`https://apiv3.directd.com.br/api/ProtestosOnline?${isPJRecord ? 'CNPJ' : 'CPF'}=${docClean}&TOKEN=${directToken}&gerarComprovante=true`, {
                      signal: AbortSignal.timeout(12000)
                    });
                    if (protRes.ok) {
                      const protData = await protRes.json();
                      if (protData?.retorno && (protData.metaDados?.resultadoId === 1 || protData.metaDados?.resultadoId === 2)) {
                        totalProtestos = protData.retorno.numeroTotalProtestos ?? 0;
                        if (protData.metaDados?.urlComprovante) {
                          cenprotUrl = protData.metaDados.urlComprovante;
                        }
                        console.log(`Protestos consultados para ${docClean}: ${totalProtestos}`);
                      }
                    } else {
                      console.warn(`Direct Data retornou status ${protRes.status} na consulta de protestos.`);
                    }
                  } catch (eProt) {
                    console.warn('Erro ou timeout na consulta prévia de protestos Direct Data:', eProt.message || eProt);
                  }
                }

                // Regra Oficial de Limite de Crédito (Vetline):
                // - Se tem protesto (> 0) (seja CPF ou CNPJ): limite = R$ 500,00
                // - Se for CPF sem protesto: limite = R$ 1.500,00
                // - Se for CNPJ sem protesto:
                //     - Até 6 meses de abertura: limite = R$ 1.500,00
                //     - Mais de 6 meses de abertura: limite = R$ 3.000,00
                // - Se não foi possível consultar protestos (pendente/erro): limite preventivo seguro = R$ 1.500,00 (NUNCA 3000!)
                const hasProtesto = totalProtestos !== null && totalProtestos > 0;
                let calculatedLimit = 1500.00;
                if (hasProtesto) {
                  calculatedLimit = 500.00;
                } else if (isPJRecord && !isAte6Meses && totalProtestos === 0) {
                  calculatedLimit = 3000.00;
                } else {
                  calculatedLimit = 1500.00;
                }

                const finalLimite = hasProtesto ? 500.00 : calculatedLimit;

                // Regra de Condição de Pagamento e Prazo Médio (ERP Moinho):
                // - CNPJ com até 6 meses de abertura: condição 6 e prazo 14
                // - CNPJ com mais de 6 meses (ex: 7 meses) ou CPF: condição 49 e prazo 28
                const calculatedCond = (!isPJRecord || !isAte6Meses) ? 49 : 6;
                const calculatedPrazo = (!isPJRecord || !isAte6Meses) ? 28 : 14;

                const finalCondicao = (clientRecord.condicao_pagamento !== null && clientRecord.condicao_pagamento !== undefined && clientRecord.condicao_pagamento !== '')
                  ? Number(clientRecord.condicao_pagamento)
                  : calculatedCond;

                const finalPrazo = (clientRecord.praz_medio !== null && clientRecord.praz_medio !== undefined && clientRecord.praz_medio !== '')
                  ? Number(clientRecord.praz_medio)
                  : calculatedPrazo;

                // Atualiza os dados de auditoria e marca status='aprovado' no Supabase ANTES do envio ao ERP
                // (o workflow do n8n consulta WHERE id = $1 AND status = 'aprovado' AND cd_clien IS NULL)
                const preAuditUpdates = {
                  status: 'aprovado',
                  whatsapp_confirmed: true,
                  condicao_pagamento: finalCondicao,
                  praz_medio: finalPrazo,
                  limite_credito: finalLimite,
                  bureau_consulted_at: new Date().toISOString()
                };
                if (totalProtestos !== null) {
                  preAuditUpdates.total_protestos = totalProtestos;
                }
                if (cenprotUrl) {
                  preAuditUpdates.doc_cenprot_url = cenprotUrl;
                }

                  const prePatchRes = await fetch(`${supabaseUrl.replace(/\/$/, '')}/rest/v1/data_new_cliente?id=eq.${clientRecord.id}`, {
                    method: 'PATCH',
                    headers: {
                      'apikey': supabaseServiceKey,
                      'Authorization': `Bearer ${supabaseServiceKey}`,
                      'Content-Type': 'application/json',
                      'Prefer': 'return=minimal',
                      'Accept-Profile': 'novo_cliente',
                      'Content-Profile': 'novo_cliente'
                    },
                    body: JSON.stringify(preAuditUpdates)
                });
                if (!prePatchRes.ok) {
                  console.warn('Erro no PATCH preAuditUpdates:', prePatchRes.status, await prePatchRes.text().catch(() => ''));
                }

                // 3. REGRA DE NEGÓCIO: Envio para o ERP Moinho via n8n com limite já auditado
                const n8nWebhookUrl =
                  process.env.N8N_MOINHO_WEBHOOK_URL ||
                  'https://n8n.srv1055305.hstgr.cloud/webhook/novo-cliente-moinho';

                const n8nSecret =
                  process.env.N8N_WEBHOOK_SECRET ||
                  process.env.INTERNAL_API_SECRET ||
                  '';

                // Regra de Inscrição ERP Moinho:
                // - O código 'N' NÃO EXISTE (somente 'E', 'I', 'M').
                // - PJ ou PF com IE numérica -> 'E', com inscrição só em dígitos.
                // - Isento ou sem IE -> 'I'.
                const rawNumInscr = String(clientRecord.numero_inscricao ?? clientRecord.numero_ie ?? '').trim();
                const rawTpInscr = String(clientRecord.tp_inscricao || '').trim().toUpperCase();
                const digitsInscr = rawNumInscr.replace(/\D/g, '');
                const hasDigits = digitsInscr.length > 0;
                const isIsento = rawNumInscr.toUpperCase() === 'ISENTO' || rawTpInscr === 'I';

                let resolvedTpInscr = 'I';
                let resolvedNumInscr = 'ISENTO';

                if (rawTpInscr === 'M') {
                  resolvedTpInscr = 'M';
                  resolvedNumInscr = hasDigits ? digitsInscr : (rawNumInscr || 'ISENTO');
                } else if (hasDigits && !isIsento) {
                  resolvedTpInscr = 'E';
                  resolvedNumInscr = digitsInscr;
                } else {
                  resolvedTpInscr = 'I';
                  resolvedNumInscr = 'ISENTO';
                }

                const moinhoPayload = {
                  event: 'CLIENT_APPROVED',
                  action: 'confirmar_cadastro',
                  timestamp: new Date().toISOString(),
                  aprovado_por: 'whatsapp_confirm_auto',
                  origem: 'whatsapp_click',
                  cliente: {
                    id: clientRecord.id,
                    auth_user_id: clientRecord.auth_user_id || null,
                    tipo_pessoa: clientRecord.tipo_pessoa || 'PJ',
                    cpf_cnpj: clientRecord.cpf_cnpj || '',
                    razao_social_nome: clientRecord.razao_social_nome || '',
                    nome_fantasia: clientRecord.nome_fantasia || '',
                    tp_inscricao: resolvedTpInscr,
                    tp_inscr: resolvedTpInscr,
                    numero_inscricao: resolvedNumInscr,
                    inscricao: resolvedNumInscr,
                    numero_ie: resolvedNumInscr,
                    possui_ie: resolvedTpInscr === 'E',
                    crmv: clientRecord.crmv || null,
                    telefone: clientRecord.telefone || '',
                    email: clientRecord.email || '',
                    segmento: clientRecord.segmento || clientRecord.ram_ativ || '',
                    ram_ativ: clientRecord.ram_ativ || clientRecord.segmento || '',
                    cd_vend: clientRecord.cd_vend || 'ATENA',
                    tab_pre: clientRecord.tab_pre || 'VTL01',
                    tp_ped: clientRecord.tp_ped || 'VTL01',
                    condicao_pagamento: finalCondicao,
                    praz_medio: finalPrazo,
                    limite_credito: finalLimite,
                    cep: clientRecord.cep || '',
                    logradouro: clientRecord.logradouro || '',
                    numero: clientRecord.numero || '',
                    complemento: clientRecord.complemento || '',
                    bairro: clientRecord.bairro || '',
                    cidade: clientRecord.cidade || '',
                    uf: clientRecord.uf || '',
                    endereco_entrega_diferente: Boolean(clientRecord.endereco_entrega_diferente),
                    entrega_cep: clientRecord.entrega_cep || null,
                    entrega_logradouro: clientRecord.entrega_logradouro || null,
                    entrega_numero: clientRecord.entrega_numero || null,
                    entrega_complemento: clientRecord.entrega_complemento || null,
                    entrega_bairro: clientRecord.entrega_bairro || null,
                    entrega_cidade: clientRecord.entrega_cidade || null,
                    entrega_uf: clientRecord.entrega_uf || null,
                    doc_contrato_social_url: clientRecord.doc_contrato_social_url || null,
                    doc_identificacao_url: clientRecord.doc_identificacao_url || null,
                    doc_crmv_url: clientRecord.doc_crmv_url || null,
                    doc_comprovante_endereco_url: clientRecord.doc_comprovante_endereco_url || null,
                    doc_ie_url: clientRecord.doc_ie_url || null,
                    doc_jucesp_url: clientRecord.doc_jucesp_url || null,
                    doc_cenprot_url: cenprotUrl || clientRecord.doc_cenprot_url || null,
                    doc_sipeagro_url: clientRecord.doc_sipeagro_url || null,
                    tem_sipeagro: Boolean(clientRecord.tem_sipeagro),
                    nire_jucesp: clientRecord.nire_jucesp || null,
                    status: 'aprovado',
                    observacoes: clientRecord.observacoes || '',
                    approved_at: new Date().toISOString(),
                    created_at: clientRecord.criado_em || clientRecord.created_at || null
                  }
                };

                const headers = {
                  'Content-Type': 'application/json'
                };
                if (n8nSecret) {
                  headers['X-Webhook-Secret'] = n8nSecret;
                  headers['Authorization'] = `Bearer ${n8nSecret}`;
                }

                console.log(`Disparando envio ao ERP Moinho para ${cleanEmail} com limite R$ ${finalLimite}...`);
                const n8nResponse = await fetch(n8nWebhookUrl, {
                  method: 'POST',
                  headers,
                  body: JSON.stringify(moinhoPayload),
                  signal: AbortSignal.timeout(35000)
                });

                const responseText = await n8nResponse.text();
                console.log(`Resposta do n8n Moinho (${n8nResponse.status}):`, responseText);
                let responseData = null;
                try {
                  responseData = JSON.parse(responseText);
                } catch (_) {
                  responseData = responseText;
                }

                const items = Array.isArray(responseData) ? responseData : (responseData && typeof responseData === 'object' ? [responseData] : []);
                const item = items[0] || {};
                const cdClien = item.cd_clien ?? item.CD_CLIEN ?? item.cd_cliente ?? null;

                // Atualização no banco Supabase
                const dbUpdates = {
                  whatsapp_confirmed: true,
                  condicao_pagamento: finalCondicao,
                  praz_medio: finalPrazo,
                    limite_credito: finalLimite
                };

                if (cdClien) {
                  dbUpdates.cd_clien = String(cdClien);
                  dbUpdates.status = 'aprovado';
                  console.log(`Cliente ${cleanEmail} cadastrado no ERP Moinho com cd_clien: ${cdClien}`);
                } else if (item.resultado === 'JA_EXISTE' || String(item.resultado || '').toLowerCase().includes('existe')) {
                  console.log(`Cliente ${cleanEmail} já existia no ERP Moinho (resultado: ${item.resultado})`);
                  dbUpdates.status = 'aprovado';
                  const curObs = clientRecord.observacoes || '';
                  if (!curObs.includes('Já existente no ERP')) {
                    dbUpdates.observacoes = curObs ? `${curObs} | [Moinho: Já existente no ERP]` : `[Moinho: Já existente no ERP]`;
                  }
                } else if (n8nResponse.ok && !item.error && (item.resultado === 'OK' || item.ok === true || item.success === true)) {
                  dbUpdates.status = 'aprovado';
                  console.log(`Cliente ${cleanEmail} confirmado pelo n8n/Moinho sem cd_clien explícito.`);
                } else if (!item.error) {
                  const detail = !n8nResponse.ok
                    ? `HTTP ${n8nResponse.status}`
                    : (responseText ? `Resposta inesperada: ${String(responseText).slice(0, 120)}` : `Resposta vazia (HTTP ${n8nResponse.status})`);
                  console.warn(`n8n/Moinho não confirmou gravação para ${cleanEmail}: ${detail}. Revertendo status para em_analise.`);
                  dbUpdates.status = 'em_analise';
                  const curObs = clientRecord.observacoes || '';
                  if (!curObs.includes('não confirmou gravação')) {
                    dbUpdates.observacoes = curObs ? `${curObs} | [Moinho: n8n não confirmou gravação (${detail})]` : `[Moinho: n8n não confirmou gravação (${detail})]`;
                  }
                }

                if (item.error) {
                  console.warn(`Aviso do n8n/Moinho para cliente ${clientRecord.id}:`, item.error);
                  dbUpdates.status = 'em_analise';
                  const curObs = clientRecord.observacoes || '';
                  dbUpdates.observacoes = curObs ? `${curObs} | [Moinho: ${item.error}]` : `[Moinho: ${item.error}]`;
                }

                const patchRes = await fetch(`${supabaseUrl.replace(/\/$/, '')}/rest/v1/data_new_cliente?id=eq.${clientRecord.id}`, {
                  method: 'PATCH',
                  headers: {
                    'apikey': supabaseServiceKey,
                    'Authorization': `Bearer ${supabaseServiceKey}`,
                    'Content-Type': 'application/json',
                    'Prefer': 'return=minimal',
                    'Accept-Profile': 'novo_cliente',
                    'Content-Profile': 'novo_cliente'
                  },
                  body: JSON.stringify(dbUpdates)
                });

                if (!patchRes.ok) {
                  const patchErr = await patchRes.text();
                  console.error('Erro no PATCH data_new_cliente:', patchRes.status, patchErr);
                } else {
                  console.log(`Cliente ${cleanEmail} atualizado com sucesso no Supabase com limite=${finalLimite}${cdClien ? ` e cd_clien='${cdClien}'` : ''}.`);
                }
              }
            }
          }
          } catch (eMoinho) {
          console.error('Erro no processamento de auditoria e envio ao Moinho na confirmação de WhatsApp:', eMoinho);
          // Garante reversão para em_analise caso o envio ao n8n tenha dado timeout ou erro de rede
          try {
            await fetch(`${supabaseUrl.replace(/\/$/, '')}/rest/v1/data_new_cliente?email=ilike.${encodeURIComponent(cleanEmail)}&cd_clien=is.null&status=eq.aprovado`, {
              method: 'PATCH',
              headers: {
                'apikey': supabaseServiceKey,
                'Authorization': `Bearer ${supabaseServiceKey}`,
                'Content-Type': 'application/json',
                'Prefer': 'return=minimal',
                'Accept-Profile': 'novo_cliente',
                'Content-Profile': 'novo_cliente'
              },
              body: JSON.stringify({ status: 'em_analise' })
            });
          } catch (_) {}
        }

      } catch (e) {
        console.warn('Erro no processamento da confirmação:', e);
      }
    }

    // Se for o redirecionamento oficial ao clicar no link do WhatsApp, redireciona para a tela do portal
    if (isConfirmRedirect) {
      const destUrl = `${baseUrl.replace(/\/$/, '')}/?confirmed=whatsapp&email=${encodeURIComponent(cleanEmail)}`;
      res.setHeader('Location', destUrl);
      return res.status(302).end();
    }

    return res.status(200).json({ success: true, message: 'WhatsApp confirmado e cadastro enviado ao Moinho com sucesso!' });
  }

    const { phone, fullName, password, redirectUrl } = body;
  const cleanPhone = String(phone || '').replace(/\D/g, '');
  const cleanName = String(fullName || 'Cliente').trim();

  if (!cleanEmail) {
    return res.status(400).json({ success: false, error: 'E-mail é obrigatório para gerar o link de confirmação.' });
  }

  if (!cleanPhone || cleanPhone.length < 10) {
    return res.status(400).json({ success: false, error: 'Número de telefone/WhatsApp inválido.' });
  }

  // Formata o telefone para o padrão DDI 55 (Brasil)
  let formattedPhone = cleanPhone;
  if (formattedPhone.length === 10 || formattedPhone.length === 11) {
    formattedPhone = `55${formattedPhone}`;
  } else if (formattedPhone.length === 12 || formattedPhone.length === 13) {
    if (!formattedPhone.startsWith('55')) {
      formattedPhone = `55${formattedPhone}`;
    }
  }

  // Valida se as credenciais mínimas estão configuradas
  if (!supabaseUrl || !supabaseServiceKey) {
    return res.status(500).json({
      success: false,
      error: 'Chave administrativa SUPABASE_SERVICE_ROLE_KEY ou SUPABASE_URL não configurada no servidor.'
    });
  }

  if (!zapiInstanceId || !zapiToken) {
    return res.status(500).json({
      success: false,
      error: 'Credenciais da Z-API (ZAPI_INSTANCE_ID ou ZAPI_TOKEN) não configuradas no servidor.'
    });
  }

  // 1. Gera o link de ativação via Supabase Admin REST API
  // Define a URL base pública de produção (evita enviar link de localhost para o WhatsApp do cliente)
  if (!baseUrl) {
    const incoming = (req.headers.origin || redirectUrl || '').trim();
    if (incoming && !incoming.includes('localhost') && !incoming.includes('127.0.0.1')) {
      baseUrl = incoming;
    } else {
      // Domínio oficial de produção na Vercel
      baseUrl = 'https://novocliente-ten.vercel.app';
    }
  }

  // Link direto e oficial de confirmação cadastral da Vetline (sem necessidade de criação em auth.users)
  const cleanBase = baseUrl.replace(/\/$/, '');
  const confirmLink = `${cleanBase}/api/send-whatsapp-signup?action=confirm_redirect&email=${encodeURIComponent(cleanEmail)}`;

  // 2. Monta a mensagem personalizada da Vetline com o link oficial de confirmação
  const message = [
    `Olá, *${cleanName}*! 👋`,
    '',
    'Seja bem-vindo(a) à *Vetline Distribuidora*!',
    '',
    'Recebemos sua solicitação de cadastro comercial.',
    'Para validar seus dados cadastrais, toque no link seguro abaixo:',
    '',
    `👉 ${confirmLink}`,
    '',
    '_Mensagem automática do Sistema de Credenciamento Vetline._'
  ].join('\n');

  // 3. Dispara a mensagem via Z-API
  const zapiUrl = `https://api.z-api.io/instances/${zapiInstanceId}/token/${zapiToken}/send-text`;
  const zapiHeaders = {
    'Content-Type': 'application/json'
  };
  if (zapiClientToken) {
    zapiHeaders['Client-Token'] = zapiClientToken;
  }

  const zapiRes = await fetch(zapiUrl, {
    method: 'POST',
    headers: zapiHeaders,
    body: JSON.stringify({
      phone: formattedPhone,
      message: message
    })
  });

  const zapiData = await zapiRes.json().catch(() => ({}));

  if (!zapiRes.ok) {
    console.error('Erro na resposta da Z-API:', zapiData);
    return res.status(zapiRes.status).json({
      success: false,
      error: zapiData.message || zapiData.error || 'Falha ao enviar mensagem pela Z-API.',
      zapiDetails: zapiData
    });
  }

  return res.status(200).json({
    success: true,
    message: 'Link de confirmação enviado via WhatsApp com sucesso!',
    phone: formattedPhone,
    zapiResponse: zapiData
  });

} catch (error) {
  console.error('Erro inesperado no envio de WhatsApp signup:', error);
  return res.status(500).json({
    success: false,
    error: error.message || 'Erro interno no servidor ao processar envio de WhatsApp.'
  });
}
}
