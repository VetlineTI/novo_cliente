import { createClient } from '@supabase/supabase-js';

// ==============================================================================
// Serverless Function / Proxy Seguro: Aprovação de Cliente no ERP (N8N / Moinho)
// ==============================================================================
// 1. Validação de Autenticação e Perfil de Admin
// 2. Busca os dados reais e imutáveis direto do banco de dados pelo ID (não aceita JSON manipulado)
// 3. Dispara o webhook no n8n a partir do servidor com segredo e URL protegidos
// ==============================================================================

const N8N_MOINHO_WEBHOOK_URL =
  process.env.N8N_MOINHO_WEBHOOK_URL ||
  'https://n8n.srv1055305.hstgr.cloud/webhook/novo-cliente-moinho';

const N8N_WEBHOOK_SECRET =
  process.env.N8N_WEBHOOK_SECRET ||
  process.env.INTERNAL_API_SECRET ||
  '';

export default async function handler(req, res) {
  // Configuração de CORS
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,OPTIONS,POST');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'X-CSRF-Token, X-Requested-With, Accept, Accept-Version, Content-Length, Content-MD5, Content-Type, Date, X-Api-Version, Authorization'
  );

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ success: false, error: 'Método não permitido. Utilize POST.' });
  }

  try {
    const supabaseUrl = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
    const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

    if (!supabaseUrl || !supabaseServiceKey) {
      return res.status(500).json({ success: false, error: 'Configuração do Supabase incompleta no servidor.' });
    }

    const supabaseAdmin = createClient(supabaseUrl, supabaseServiceKey, {
      auth: { autoRefreshToken: false, persistSession: false }
    });

    // 1. VALIDAÇÃO DE AUTENTICAÇÃO E PERFIL ADMIN
    const authHeader = req.headers.authorization || '';
    const token = authHeader.replace(/^Bearer\s+/i, '').trim();

    let isAuthorized = false;
    let callerEmail = 'admin';

    if (token) {
      const { data: userData, error: userError } = await supabaseAdmin.auth.getUser(token);
      if (!userError && userData?.user) {
        const callerId = userData.user.id;
        callerEmail = userData.user.email || '';

        // Verifica se o usuário tem role 'admin' ou 'operador' em admin_profiles
        const { data: profile } = await supabaseAdmin
          .schema('novo_cliente')
          .from('admin_profiles')
          .select('role, is_admin')
          .eq('id', callerId)
          .maybeSingle();

        if (profile && (profile.is_admin || ['admin', 'operador'].includes(profile.role))) {
          isAuthorized = true;
        }
      }
    }

    // Se não tiver token Supabase Auth mas possuir uma chave mestra interna ou for sessão de emergência autenticada
    if (!isAuthorized) {
      const reqSecret = req.headers['x-admin-secret'] || req.body?.admin_secret;
      if (reqSecret && reqSecret === process.env.ADMIN_EMERGENCY_SECRET) {
        isAuthorized = true;
      }
    }

    if (!isAuthorized) {
      return res.status(403).json({
        success: false,
        error: 'Acesso negado: apenas administradores autorizados podem aprovar clientes no ERP.'
      });
    }

    // 2. BUSCA DO CADASTRO NO BANCO PELO ID (Fonte única de verdade - Nunca confia no payload do navegador)
    const { clientId } = req.body || {};
    if (!clientId) {
      return res.status(400).json({ success: false, error: 'clientId é obrigatório.' });
    }

    const { data: clientRecord, error: clientError } = await supabaseAdmin
      .schema('novo_cliente')
      .from('data_new_cliente')
      .select('*')
      .eq('id', clientId)
      .maybeSingle();

    if (clientError || !clientRecord) {
      return res.status(404).json({ success: false, error: 'Cliente não encontrado no banco de dados.' });
    }

    // 3. MONTA O PAYLOAD OFICIAL COM OS DADOS REAIS DO BANCO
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

    // Regra de Condição de Pagamento e Prazo Médio (ERP Moinho):
    // - CNPJ com até 6 meses de abertura: condição 6 e prazo 14
    // - CNPJ com mais de 6 meses (ex: 7 meses) ou CPF: condição 49 e prazo 28
    const isPJRecord = String(clientRecord.tipo_pessoa || '').toUpperCase() === 'PJ';

    let calculatedCond = 49;
    let calculatedPrazo = 28;

    if (isPJRecord) {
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
      calculatedCond = isAte6Meses ? 6 : 49;
      calculatedPrazo = isAte6Meses ? 14 : 28;
    }

    const finalCondicao = (clientRecord.condicao_pagamento !== null && clientRecord.condicao_pagamento !== undefined && clientRecord.condicao_pagamento !== '')
      ? Number(clientRecord.condicao_pagamento)
      : calculatedCond;

    const finalPrazo = (clientRecord.praz_medio !== null && clientRecord.praz_medio !== undefined && clientRecord.praz_medio !== '')
      ? Number(clientRecord.praz_medio)
      : calculatedPrazo;

    // Regra de Limite de Crédito Oficial (Vetline):
    // - Se tem protesto (> 0) (seja CPF ou CNPJ): limite = 500
    // - Se for CPF sem protesto: limite = 1500
    // - Se for CNPJ sem protesto:
    //     - Até 6 meses de abertura: limite = 1500
    //     - Mais de 6 meses de abertura: limite = 3000
    const hasProtesto = clientRecord.total_protestos !== null && clientRecord.total_protestos !== undefined && Number(clientRecord.total_protestos) > 0;
    let calculatedLimite = 1500.00;
    if (hasProtesto) {
      calculatedLimite = 500.00;
    } else if (isPJRecord && !isAte6Meses) {
      calculatedLimite = 3000.00;
    } else {
      calculatedLimite = 1500.00;
    }
    // Se tem protesto, o limite é forçado estritamente para 500.00
    const finalLimite = hasProtesto
      ? 500.00
      : (Number(clientRecord.limite_credito || 0) > 0 ? Number(clientRecord.limite_credito) : calculatedLimite);

    const previousStatus = clientRecord.status || 'em_analise';

    // Marca status='aprovado' e salva condição/prazo/limite no banco ANTES de chamar o n8n,
    // pois a query do n8n filtra por WHERE id = $1 AND status = 'aprovado' AND cd_clien IS NULL.
    const { error: preApproveErr } = await supabaseAdmin
      .schema('novo_cliente')
      .from('data_new_cliente')
      .update({
        status: 'aprovado',
        condicao_pagamento: finalCondicao,
        praz_medio: finalPrazo,
        limite_credito: finalLimite
      })
      .eq('id', clientRecord.id);

    if (preApproveErr) {
      console.error('aprovar-cliente: Erro ao atualizar status/limites antes do n8n:', preApproveErr);
      return res.status(500).json({
        success: false,
        error: 'Erro ao preparar registro no banco antes de enviar ao ERP Moinho.'
      });
    }

    const revertStatusOnFailure = async () => {
      try {
        await supabaseAdmin
          .schema('novo_cliente')
          .from('data_new_cliente')
          .update({ status: previousStatus })
          .eq('id', clientRecord.id)
          .is('cd_clien', null);
      } catch (revErr) {
        console.warn('aprovar-cliente: Falha ao reverter status após erro no n8n:', revErr);
      }
    };

    const payload = {
      event: 'CLIENT_APPROVED',
      action: 'confirmar_cadastro',
      timestamp: new Date().toISOString(),
      aprovado_por: callerEmail,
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
        credit_limit: finalLimite,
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
        doc_cenprot_url: clientRecord.doc_cenprot_url || null,
        nire_jucesp: clientRecord.nire_jucesp || null,
        status: 'aprovado',
        observacoes: clientRecord.observacoes || '',
        approved_at: new Date().toISOString(),
        created_at: clientRecord.criado_em || clientRecord.created_at || null
      }
    };

    // 4. DISPARO DO WEBHOOK NO N8N COM SEGREDO DO SERVIDOR
    const headers = {
      'Content-Type': 'application/json'
    };
    if (N8N_WEBHOOK_SECRET) {
      headers['X-Webhook-Secret'] = N8N_WEBHOOK_SECRET;
      headers['Authorization'] = `Bearer ${N8N_WEBHOOK_SECRET}`;
    }

    const abortController = new AbortController();
    const timeoutId = setTimeout(() => abortController.abort(), 45000); // 45s timeout

    let n8nResponse;
    let responseText = '';
    try {
      n8nResponse = await fetch(N8N_MOINHO_WEBHOOK_URL, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: abortController.signal
      });
      clearTimeout(timeoutId);
      responseText = await n8nResponse.text();
    } catch (whErr) {
      clearTimeout(timeoutId);
      await revertStatusOnFailure();
      if (whErr.name === 'AbortError') {
        console.error('aprovar-cliente: Timeout de 45s atingido ao aguardar n8n/Moinho.');
        return res.status(504).json({
          success: false,
          error: 'Timeout: O servidor do ERP Moinho demorou mais de 45 segundos para responder. O cadastro NÃO foi aprovado.'
        });
      }
      throw whErr;
    }

    let responseData = null;
    try {
      responseData = JSON.parse(responseText);
    } catch (e) {
      responseData = responseText;
    }

    // Se o HTTP status do n8n não foi 2xx, reporta erro imediatamente
    if (!n8nResponse.ok) {
      await revertStatusOnFailure();
      const errMsg = typeof responseData === 'object' && (responseData?.error || responseData?.message)
        ? (responseData.error || responseData.message)
        : `Erro na comunicação com o n8n/ERP (HTTP ${n8nResponse.status})`;
      console.error(`aprovar-cliente: n8n retornou HTTP ${n8nResponse.status}:`, responseText);
      return res.status(502).json({
        success: false,
        error: errMsg,
        status: n8nResponse.status
      });
    }

    // Trava de segurança: a aprovação é de UM cliente. Se o n8n devolver mais de um item,
    // o workflow processou outros cadastros; não devolvemos cd_clien para não gravar código errado.
    const items = Array.isArray(responseData) ? responseData : (responseData ? [responseData] : []);
    if (items.length !== 1) {
      await revertStatusOnFailure();
      console.error(`aprovar-cliente: n8n retornou ${items.length} itens para o cliente ${clientRecord.id}`);
      return res.status(502).json({
        success: false,
        qtd: items.length,
        error: items.length === 0
          ? 'O ERP não processou este cadastro (nenhum retorno do workflow). Verifique a conexão com o banco do Moinho.'
          : `O workflow do ERP processou ${items.length} cadastros em vez de 1. O código do cliente NÃO foi gravado. Verifique o workflow no n8n.`
      });
    }

    const item = items[0] || {};
    if (item.error || item.resultado === 'ERRO') {
      await revertStatusOnFailure();
      const errDetail = item.error || item.message || 'Erro ao gravar cliente no ERP Moinho.';
      console.error(`aprovar-cliente: erro do ERP para cliente ${clientRecord.id} (${clientRecord.cpf_cnpj}):`, errDetail);
      return res.status(502).json({
        success: false,
        error: String(errDetail).toLowerCase().includes('timeout')
          ? 'Timeout: O banco de dados do ERP Moinho demorou mais do que o limite permitido para responder.'
          : `Erro no ERP Moinho: ${errDetail}`,
        data: [{
          cd_clien: null,
          resultado: 'ERRO',
          error: errDetail
        }]
      });
    }

    return res.status(200).json({
      success: true,
      status: n8nResponse.status,
      qtd: 1,
      data: [{
        cd_clien: item.cd_clien ?? null,
        cd_vend: item.cd_vend ?? null,
        resultado: item.resultado ?? 'OK'
      }]
    });
  } catch (err) {
    console.error('Erro na rota aprovar-cliente:', err);
    return res.status(500).json({ success: false, error: err.message || 'Erro interno no servidor' });
  }
}

