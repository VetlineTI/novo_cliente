import { createClient } from '@supabase/supabase-js';
import { checkCompanyAge } from '../utils/validators';
import { resolverTipoENumeroInscricao } from '../utils/inscricaoValidator';

const supabaseUrl = 
  import.meta.env.VITE_SUPABASE_URL || 
  import.meta.env.EXPO_PUBLIC_SUPABASE_URL || 
  '';

const supabaseAnonKey = 
  import.meta.env.VITE_SUPABASE_ANON_KEY || 
  import.meta.env.EXPO_PUBLIC_SUPABASE_ANON_KEY || 
  '';

export const isSupabaseConfigured = Boolean(
  supabaseUrl && 
  supabaseAnonKey && 
  !supabaseUrl.includes('your-project-url') &&
  !supabaseAnonKey.includes('your-anon-key')
);

// Inicializa cliente padrão do Supabase (com compatibilidade com schema public e schemas customizados)
export const supabase = isSupabaseConfigured 
  ? createClient(supabaseUrl, supabaseAnonKey) 
  : null;

/**
 * Converte um arquivo File para Data URL (Base64) para pré-visualização instantânea local
 * @param {File} file 
 * @returns {Promise<string>}
 */
const fileToDataUrl = (file) => {
  return new Promise((resolve) => {
    if (!file || typeof file === 'string') {
      resolve(file);
      return;
    }
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => resolve(URL.createObjectURL(file));
    reader.readAsDataURL(file);
  });
};

/**
 * Faz upload de um arquivo para o bucket 'novos_clientes' organizando em pastas com o CNPJ ou CPF do cliente
 * @param {File} file Arquivo a ser enviado
 * @param {string} folder Pasta/categoria do documento (ex: 'documento_identificacao', 'comprovante_endereco')
 * @param {string} clientDocument CPF ou CNPJ do cliente para nomear a pasta
 * @returns {Promise<string>} URL pública ou DataURL do arquivo salvo
 */
/**
 * Transforma uma URL ou Path do Supabase Storage em uma Signed URL segura (temporária)
 * Se for Data URI ou URL externa comum (ex: directd), retorna a URL original.
 * @param {string} rawUrl URL ou path do documento
 * @param {number} expiresInSeconds Tempo de validade da URL assinada (padrão 2 horas = 7200s)
 * @returns {Promise<string>} URL acessível assinada ou original
 */
export const getSecureDocumentUrl = async (rawUrl, expiresInSeconds = 7200) => {
  if (!rawUrl || typeof rawUrl !== 'string') return rawUrl;

  // 1. Data URIs e blobs locais não precisam de assinatura
  if (rawUrl.startsWith('data:') || rawUrl.startsWith('blob:') || rawUrl.startsWith('local-storage://')) {
    return rawUrl;
  }

  // 2. Se for uma URL do Supabase Storage ou path com bucket novos_clientes
  const isSupabaseStorageUrl = 
    rawUrl.includes('/storage/v1/object/') || 
    rawUrl.startsWith('supabase://') || 
    (isSupabaseConfigured && (rawUrl.includes('.supabase.co') || rawUrl.includes('.supabase.in')));

  if (isSupabaseStorageUrl && isSupabaseConfigured && supabase) {
    try {
      let bucket = 'novos_clientes';
      let filePath = '';

      if (rawUrl.startsWith('supabase://')) {
        const parts = rawUrl.replace('supabase://', '').split('/');
        bucket = parts[0] || 'novos_clientes';
        filePath = parts.slice(1).join('/');
      } else {
        const match = rawUrl.match(/\/storage\/v1\/object\/(?:public|sign|authenticated)\/([^/?#]+)\/([^?#]+)/);
        if (match) {
          bucket = match[1];
          filePath = decodeURIComponent(match[2]);
        } else {
          const idx = rawUrl.indexOf('novos_clientes/');
          if (idx !== -1) {
            filePath = decodeURIComponent(rawUrl.substring(idx + 'novos_clientes/'.length).split('?')[0]);
          }
        }
      }

      if (filePath) {
        const { data, error } = await supabase.storage
          .from(bucket)
          .createSignedUrl(filePath, expiresInSeconds);

        if (!error && data?.signedUrl) {
          return data.signedUrl;
        }
      }
    } catch (err) {
      console.warn('Erro ao gerar Signed URL do Supabase Storage:', err);
    }
  }

  return rawUrl;
};

export const uploadDocument = async (file, folder = 'geral', clientDocument = '') => {
  if (!file) return null;

  let cleanDoc = (clientDocument || '').replace(/\D/g, '');
  if (!cleanDoc || cleanDoc.length < 11) {
    cleanDoc = `${Date.now()}`.padEnd(11, '0').slice(0, 11);
  }
  const cleanFolder = (folder || 'geral').replace(/[^a-zA-Z0-9_-]/g, '_');
  const bucketName = 'novos_clientes';
  const fileExt = file.name ? file.name.split('.').pop().toLowerCase() : 'jpg';
  const sanitizedFileName = (file.name || `doc_${Date.now()}`)
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9._-]/g, '_');
  const filePath = `${cleanDoc}/${cleanFolder}/${Date.now()}_${sanitizedFileName}`;

  // Se o Supabase estiver configurado
  if (isSupabaseConfigured && supabase) {
    try {
      const { data, error } = await supabase.storage
        .from(bucketName)
        .upload(filePath, file, {
          cacheControl: '3600',
          upsert: false,
          contentType: file.type || undefined
        });

      if (!error && data?.path) {
        return `supabase://${bucketName}/${data.path}`;
      }
      if (error) {
        console.warn('Aviso no upload para Supabase Storage:', error.message);
      }
    } catch (err) {
      console.warn('Erro no upload para Supabase Storage:', err);
    }
  }

  // Modo Local/Demonstração ou fallback: Converte o arquivo real para Data URL para visualização 100% fiel no admin
  try {
    const dataUrl = await fileToDataUrl(file);
    return dataUrl;
  } catch (e) {
    return `local-storage://${bucketName}/${filePath}`;
  }
};

// Cache em memória para os vendedores
let cachedSalespeople = null;

/**
 * Busca a lista de vendedores ativos da tabela novo_cliente.vendedor (via RPC listar_vendedores ou direto na tabela)
 * @param {boolean} forceRefresh Força atualização ignorando cache
 * @returns {Promise<{success: boolean, data: Array<{cd_vend: string, nome_vendedor: string, nome_equipe?: string, nome_gerencia?: string}>}>}
 */
export const fetchSalespeople = async (forceRefresh = false) => {
  if (!forceRefresh && cachedSalespeople && cachedSalespeople.length > 0) {
    return { success: true, data: cachedSalespeople };
  }

  if (isSupabaseConfigured && supabase) {
    try {
      let rawList = null;

      // 1. Tenta via RPC novo_cliente.listar_vendedores() (método mais rápido, seguro e sem expor colunas sensíveis)
      try {
        const resRpc = await supabase.schema('novo_cliente').rpc('listar_vendedores');
        if (resRpc.data && resRpc.data.length > 0) {
          rawList = resRpc.data;
        }
      } catch (eRpc) {
        // Fallback silencioso caso a RPC não esteja criada ou esteja em manutenção
      }

      // 2. Se a RPC não retornou dados, busca diretamente na tabela novo_cliente.vendedor
      if (!rawList || rawList.length === 0) {
        const resTable = await supabase
          .schema('novo_cliente')
          .from('vendedor')
          .select('*')
          .limit(2000);

        if (resTable.data && resTable.data.length > 0) {
          rawList = resTable.data;
        }
      }

      if (rawList && rawList.length > 0) {
        // Normaliza as colunas e remove ATENA da lista de seleção manual
        const normalized = rawList.map((item) => {
          const cd = item.cd_vend ?? item.CD_VEND ?? item.cd_vendedor ?? item.CD_VENDEDOR ?? item.codigo ?? item.id ?? '';
          const nome = item.nome_vendedor ?? item.NOME_VENDEDOR ?? item.nome ?? item.NOME ?? item.vendedor ?? item.VENDEDOR ?? item.descricao ?? '';
          const ativo = item.ativo !== undefined 
            ? item.ativo 
            : (item.status !== undefined ? (item.status === 'A' || item.status === 'ATIVO' || item.status === true) : true);
          return {
            cd_vend: String(cd).trim(),
            nome_vendedor: String(nome).trim(),
            nome_equipe: item.nome_equipe || '',
            nome_gerencia: item.nome_gerencia || '',
            ativo
          };
        }).filter((item) => (
          item.cd_vend && 
          item.nome_vendedor && 
          item.cd_vend.toUpperCase() !== 'ATENA' &&
          !item.nome_vendedor.toUpperCase().includes('ATENA') &&
          item.ativo !== false &&
          !String(item.nome_equipe).toUpperCase().includes('INATIV')
        ));

        // Ordena por nome do vendedor
        normalized.sort((a, b) => a.nome_vendedor.localeCompare(b.nome_vendedor, 'pt-BR'));
        cachedSalespeople = normalized;
        return { success: true, data: normalized };
      }
    } catch (err) {
      console.warn('Erro ao carregar vendedores de novo_cliente.vendedor:', err);
    }
  }

  return { 
    success: true, 
    data: cachedSalespeople || [] 
  };
};

// Lista padrão com códigos oficiais ram_ativ da tabela novo_cliente.segmento
export const DEFAULT_SEGMENTS = [
  { ram_ativ: 'AGRO', descricao: 'LOJA AGROPECUARIA' },
  { ram_ativ: 'AS', descricao: 'OUTROS SEGMENTOS' },
  { ram_ativ: 'ATAC', descricao: 'ATACADISTA' },
  { ram_ativ: 'BT', descricao: 'BANHO E TOSA' },
  { ram_ativ: 'CR', descricao: 'CRIADOR' },
  { ram_ativ: 'CV', descricao: 'CLINICA VETERINARIA' },
  { ram_ativ: 'DIST', descricao: 'DISTRIBUIDOR' },
  { ram_ativ: 'E CO', descricao: 'E COMMERCE' },
  { ram_ativ: 'FUN', descricao: 'FUNCIONARIO' },
  { ram_ativ: 'FUNM', descricao: 'FUNCIONARIO MP' },
  { ram_ativ: 'HCLI', descricao: 'HOSPITAL VETERINARIO' },
  { ram_ativ: 'HTLC', descricao: 'HOTEL/CRECHE' },
  { ram_ativ: 'IND', descricao: 'INDUSTRIA' },
  { ram_ativ: 'INST', descricao: 'INSTITUIÇÃO DE ENSINO' },
  { ram_ativ: 'LAB', descricao: 'LABORATÓRIO DE EXAMES' },
  { ram_ativ: 'LJ', descricao: 'PET SHOP' },
  { ram_ativ: 'LJBN', descricao: 'PET SHOP COM BANHO E TOSA' },
  { ram_ativ: 'LJCL', descricao: 'PET SHOP COM CLINICA' },
  { ram_ativ: 'LJCO', descricao: 'PET SHOP COMPLETO' },
  { ram_ativ: 'ONG', descricao: 'ONGs' },
  { ram_ativ: 'PREF', descricao: 'PREFEITURA' },
  { ram_ativ: 'PROD', descricao: 'ANIMAIS DE PRODUÇAO' },
  { ram_ativ: 'GRAN', descricao: 'PET SHOP GRANEL' },
  { ram_ativ: 'LJVT', descricao: 'PET SHOP COM VETERINARIO' },
  { ram_ativ: 'RUR', descricao: 'PRODUTOR RURAL' },
  { ram_ativ: 'TRAN', descricao: 'TRANSPORTADORA' },
  { ram_ativ: 'VET', descricao: 'VETERINARIO AUTONOMO' }
];

// Cache em memória para os segmentos
let cachedSegments = null;

/**
 * Busca a lista de segmentos/ramos de atividade da tabela novo_cliente.segmento (ram_ativ, descricao)
 * @param {boolean} forceRefresh Força atualização ignorando cache
 * @returns {Promise<{success: boolean, data: Array<{ram_ativ: string, descricao: string}>}>}
 */
export const fetchSegments = async (forceRefresh = false) => {
  if (!forceRefresh && cachedSegments && cachedSegments.length > 0) {
    return { success: true, data: cachedSegments };
  }

  const normalized = [...DEFAULT_SEGMENTS].sort((a, b) => 
    a.descricao.localeCompare(b.descricao, 'pt-BR')
  );
  cachedSegments = normalized;
  return { 
    success: true, 
    data: normalized 
  };
};

/**
 * Normaliza os dados do cliente para manter compatibilidade total
 * e fornecer propriedades tanto em Português BR quanto em aliases de leitura
 * @param {Object} c Registro do cliente
 * @returns {Object}
 */
export const normalizeClientRecord = (c) => {
  if (!c || typeof c !== 'object') return c;
  
  const tipo_pessoa = c.tipo_pessoa || c.person_type || 'PJ';
  const cpf_cnpj = c.cpf_cnpj || c.document_number || '';
  const razao_social_nome = c.razao_social_nome || c.full_name || '';
  const nome_fantasia = c.nome_fantasia || c.trade_name || '';
  const rawNumeroInscricao = c.numero_inscricao ?? c.numero_ie ?? c.ie_number ?? null;
  const isPF = tipo_pessoa === 'PF';
  const inscrResolved = resolverTipoENumeroInscricao({
    tipo_pessoa,
    tp_inscricao: c.tp_inscricao || c.tipo_inscricao || c.tp_inscr,
    numero_inscricao: rawNumeroInscricao,
    numero_ie: c.numero_ie
  });
  const tp_inscricao = inscrResolved.tp_inscricao;
  const numero_inscricao = inscrResolved.numero_inscricao;
  const crmv = c.crmv || c.numero_crmv || c.crmv_number || '';
  const numero_ie = numero_inscricao;
  const possui_ie = inscrResolved.possui_ie;
  const telefone = c.telefone || c.phone || '';
  const ram_ativ = c.ram_ativ ?? c.RAM_ATIV ?? c.ramo_atividade ?? c.segmento ?? c.segment ?? '';
  const segmento = c.segmento || c.segment || c.ram_ativ || '';
  const email = c.email || '';
  const cep = c.cep || c.zipcode || '';
  const logradouro = c.logradouro || c.street || '';
  const numero = c.numero || c.number || '';
  const bairro = c.bairro || c.neighborhood || '';
  const complemento = c.complemento || c.complement || '';
  const cidade = c.cidade || c.city || '';
  const uf = c.uf || c.state || '';
  const endereco_entrega_diferente = c.endereco_entrega_diferente !== undefined 
    ? Boolean(c.endereco_entrega_diferente) 
    : Boolean(c.has_different_delivery_address);
  const entrega_cep = c.entrega_cep || c.delivery_zipcode || '';
  const entrega_logradouro = c.entrega_logradouro || c.delivery_street || '';
  const entrega_numero = c.entrega_numero || c.delivery_number || '';
  const entrega_bairro = c.entrega_bairro || c.delivery_neighborhood || '';
  const entrega_complemento = c.entrega_complemento || c.delivery_complement || '';
  const entrega_cidade = c.entrega_cidade || c.delivery_city || '';
  const entrega_uf = c.entrega_uf || c.delivery_state || '';
  const cd_vend = c.cd_vend || 'ATENA';
  const tab_pre = c.tab_pre || 'VTL01';
  const tp_ped = c.tp_ped || 'VTL01';
  const condicao_pagamento = (c.condicao_pagamento !== undefined && c.condicao_pagamento !== null && c.condicao_pagamento !== '')
    ? Number(c.condicao_pagamento)
    : null;
  const praz_medio = (c.praz_medio !== undefined && c.praz_medio !== null && c.praz_medio !== '')
    ? Number(c.praz_medio)
    : null;
  const storage_bucket = c.storage_bucket || 'novos_clientes';
  const doc_ie_url = c.doc_ie_url || null;
  const doc_contrato_social_url = c.doc_contrato_social_url || c.doc_contract_url || null;
  const doc_comprovante_endereco_url = c.doc_comprovante_endereco_url || c.doc_address_url || null;
  const doc_identificacao_url = c.doc_identificacao_url || c.doc_photo_id_url || null;
  const doc_crmv_url = c.doc_crmv_url || null;
  const cd_clien = c.cd_clien ?? c.CD_CLIEN ?? c.cd_cliente ?? null;
  const alerta = c.alerta || c.alert || null;
  const ip_origem = c.ip_origem || c.ip_address || null;
  const status = (c.status === 'pendente' || !c.status) ? 'em_analise' : c.status;
  const termos_aceitos = c.termos_aceitos !== undefined 
    ? Boolean(c.termos_aceitos) 
    : (c.terms_accepted !== undefined ? Boolean(c.terms_accepted) : true);
  const observacoes = c.observacoes !== undefined ? c.observacoes : (c.notes || '');
  const auth_user_id = c.auth_user_id || null;
  const criado_em = c.criado_em || c.created_at || new Date().toISOString();

  // CNAE: extrai de colunas dedicadas ou analisa o campo de observações
  let cnae = c.cnae || c.cnae_principal || null;
  let cnae_codigo = c.cnae_codigo || null;
  let cnae_descricao = c.cnae_descricao || null;

  if (!cnae && observacoes) {
    const cnaeMatch = String(observacoes).match(/\[CNAE:\s*([^\]]+)\]/i);
    if (cnaeMatch) {
      cnae = cnaeMatch[1].trim();
      const hyphenIdx = cnae.indexOf(' - ');
      if (hyphenIdx !== -1) {
        cnae_codigo = cnae.slice(0, hyphenIdx).trim();
        cnae_descricao = cnae.slice(hyphenIdx + 3).trim();
      } else {
        cnae_codigo = cnae;
      }
    }
  }

  return {
    id: c.id,
    criado_em,
    created_at: criado_em,
    tipo_pessoa,
    person_type: tipo_pessoa,
    cpf_cnpj,
    document_number: cpf_cnpj,
    razao_social_nome,
    full_name: razao_social_nome,
    nome_fantasia,
    trade_name: nome_fantasia,
    tp_inscricao,
    tipo_inscricao: tp_inscricao,
    tp_inscr: tp_inscricao,
    numero_inscricao,
    inscricao: numero_inscricao,
    crmv,
    numero_crmv: crmv,
    possui_ie,
    has_ie: possui_ie,
    numero_ie,
    ie_number: numero_ie,
    telefone,
    phone: telefone,
    ram_ativ,
    segmento,
    segment: segmento,
    email,
    cep,
    zipcode: cep,
    logradouro,
    street: logradouro,
    numero,
    number: numero,
    bairro,
    neighborhood: bairro,
    complemento,
    complement: complemento,
    cidade,
    city: cidade,
    uf,
    state: uf,
    endereco_entrega_diferente,
    has_different_delivery_address: endereco_entrega_diferente,
    entrega_cep,
    delivery_zipcode: entrega_cep,
    entrega_logradouro,
    delivery_street: entrega_logradouro,
    entrega_numero,
    delivery_number: entrega_numero,
    entrega_bairro,
    delivery_neighborhood: entrega_bairro,
    entrega_complemento,
    delivery_complement: entrega_complemento,
    entrega_cidade,
    delivery_city: entrega_cidade,
    entrega_uf,
    delivery_state: entrega_uf,
    cd_vend,
    cd_clien,
    client_code: cd_clien,
    cnae,
    cnae_codigo,
    cnae_descricao,
    alerta,
    alert: alerta,
    ip_origem,
    ip_address: ip_origem,
    tab_pre,
    tp_ped,
    condicao_pagamento,
    praz_medio,
    storage_bucket,
    doc_ie_url,
    doc_contrato_social_url,
    doc_contract_url: doc_contrato_social_url,
    doc_comprovante_endereco_url,
    doc_address_url: doc_comprovante_endereco_url,
    doc_identificacao_url,
    doc_photo_id_url: doc_identificacao_url,
    doc_crmv_url,
    doc_receita_url: c.doc_receita_url || null,
    doc_jucesp_url: c.doc_jucesp_url || null,
    doc_cenprot_url: c.doc_cenprot_url || null,
    doc_sintegra_url: c.doc_sintegra_url || c.doc_ie_url || null,
    doc_sipeagro_url: c.doc_sipeagro_url || (String(c.observacoes || '').match(/Doc:\s*([^\s\]]+)/i)?.[1]) || null,
    tem_sipeagro: Boolean(c.tem_sipeagro || c.has_sipeagro || c.doc_sipeagro_url || String(c.observacoes || '').includes('[SIPEAGRO: Possui')),
    has_sipeagro: Boolean(c.tem_sipeagro || c.has_sipeagro || c.doc_sipeagro_url || String(c.observacoes || '').includes('[SIPEAGRO: Possui')),
    nire_jucesp: c.nire_jucesp || null,
    total_protestos: c.total_protestos !== undefined ? c.total_protestos : null,
    bureau_consulted_at: c.bureau_consulted_at || null,
    limite_credito: c.limite_credito !== undefined && c.limite_credito !== null ? Number(c.limite_credito) : (c.credit_limit !== undefined && c.credit_limit !== null ? Number(c.credit_limit) : 0),
    credit_limit: c.limite_credito !== undefined && c.limite_credito !== null ? Number(c.limite_credito) : (c.credit_limit !== undefined && c.credit_limit !== null ? Number(c.credit_limit) : 0),
    status,
    termos_aceitos,
    terms_accepted: termos_aceitos,
    observacoes,
    notes: observacoes,
    data_abertura: c.data_abertura || c.data_inicio_atividade || c.inicio_atividade || null,
    data_inicio_atividade: c.data_abertura || c.data_inicio_atividade || c.inicio_atividade || null,
    auth_user_id,
    whatsapp_confirmed: Boolean(c.whatsapp_confirmed === true || c.whatsapp_confirmed === 'true' || c.whatsapp_confirmed === 1)
  };
};

/**
 * Converte um objeto de dados para o payload com colunas em Português BR
 * @param {Object} data 
 * @returns {Object}
 */
export const toPortuguesePayload = (data) => {
  const p = {};
  if (data.tipo_pessoa || data.person_type) p.tipo_pessoa = data.tipo_pessoa || data.person_type;
  
  // Limpa CPF/CNPJ para salvar estritamente apenas números (sem pontos, traços ou barras)
  if (data.cpf_cnpj !== undefined || data.document_number !== undefined) {
    const rawDoc = data.cpf_cnpj || data.document_number;
    p.cpf_cnpj = rawDoc ? String(rawDoc).replace(/\D/g, '') : '';
  }
  
  if (data.razao_social_nome || data.full_name) p.razao_social_nome = data.razao_social_nome || data.full_name;
  if (data.nome_fantasia !== undefined || data.trade_name !== undefined) p.nome_fantasia = data.nome_fantasia || data.trade_name || null;
  
  // Tipo e Número de Inscrição ('E' = Estadual, 'I' = Isento, 'M' = Municipal)
  const resolvedInscr = resolverTipoENumeroInscricao({
    tipo_pessoa: data.tipo_pessoa || data.person_type,
    tp_inscricao: data.tp_inscricao || data.tipo_inscricao || data.tp_inscr,
    numero_inscricao: data.numero_inscricao,
    numero_ie: data.numero_ie !== undefined ? data.numero_ie : data.ie_number
  });
  p.tp_inscricao = resolvedInscr.tp_inscricao;
  p.numero_inscricao = resolvedInscr.numero_inscricao;
  
  // Limpa Telefone/Celular para salvar estritamente apenas números (sem traço, parênteses ou espaços)
  if (data.telefone !== undefined || data.phone !== undefined) {
    const rawPhone = data.telefone || data.phone;
    p.telefone = rawPhone ? String(rawPhone).replace(/\D/g, '') : '';
  }
  
  if (data.ram_ativ !== undefined || data.segmento !== undefined || data.segment !== undefined) {
    const rawVal = String(data.ram_ativ ?? data.segmento ?? data.segment ?? '').trim();
    if (rawVal) {
      const list = cachedSegments && cachedSegments.length > 0 ? cachedSegments : DEFAULT_SEGMENTS;
      const matched = list.find(
        (s) => s.ram_ativ.toUpperCase() === rawVal.toUpperCase() ||
               s.descricao.toUpperCase() === rawVal.toUpperCase()
      );
      p.segmento = matched ? matched.ram_ativ : rawVal;
    } else {
      p.segmento = null;
    }
  }
  if (data.email !== undefined) p.email = data.email;
  
  // Limpa CEP para apenas números
  if (data.cep !== undefined || data.zipcode !== undefined) {
    const rawCep = data.cep || data.zipcode;
    p.cep = rawCep ? String(rawCep).replace(/\D/g, '') : null;
  }
  
  if (data.logradouro !== undefined || data.street !== undefined) p.logradouro = data.logradouro || data.street || null;
  if (data.numero !== undefined || data.number !== undefined) p.numero = data.numero || data.number || null;
  if (data.bairro !== undefined || data.neighborhood !== undefined) p.bairro = data.bairro || data.neighborhood || null;
  if (data.complemento !== undefined || data.complement !== undefined) p.complemento = data.complemento || data.complement || null;
  if (data.cidade !== undefined || data.city !== undefined) p.cidade = data.cidade || data.city || null;
  if (data.uf !== undefined || data.state !== undefined) p.uf = data.uf || data.state || null;
  if (data.endereco_entrega_diferente !== undefined || data.has_different_delivery_address !== undefined) {
    p.endereco_entrega_diferente = data.endereco_entrega_diferente ?? data.has_different_delivery_address ?? false;
  }
  
  // Limpa CEP de Entrega para apenas números
  if (data.entrega_cep !== undefined || data.delivery_zipcode !== undefined) {
    const rawDelCep = data.entrega_cep || data.delivery_zipcode;
    p.entrega_cep = rawDelCep ? String(rawDelCep).replace(/\D/g, '') : null;
  }
  if (data.entrega_logradouro !== undefined || data.delivery_street !== undefined) p.entrega_logradouro = data.entrega_logradouro || data.delivery_street || null;
  if (data.entrega_numero !== undefined || data.delivery_number !== undefined) p.entrega_numero = data.entrega_numero || data.delivery_number || null;
  if (data.entrega_bairro !== undefined || data.delivery_neighborhood !== undefined) p.entrega_bairro = data.entrega_bairro || data.delivery_neighborhood || null;
  if (data.entrega_complemento !== undefined || data.delivery_complement !== undefined) p.entrega_complemento = data.entrega_complemento || data.delivery_complement || null;
  if (data.entrega_cidade !== undefined || data.delivery_city !== undefined) p.entrega_cidade = data.entrega_cidade || data.delivery_city || null;
  if (data.entrega_uf !== undefined || data.delivery_state !== undefined) p.entrega_uf = data.entrega_uf || data.delivery_state || null;
  if (data.cd_vend) p.cd_vend = data.cd_vend;
  if (data.cd_clien !== undefined || data.client_code !== undefined) {
    p.cd_clien = data.cd_clien || data.client_code || null;
  }
  if (data.tab_pre) p.tab_pre = data.tab_pre;
  if (data.tp_ped) p.tp_ped = data.tp_ped;
  if (data.condicao_pagamento !== undefined) {
    p.condicao_pagamento = (data.condicao_pagamento !== '' && data.condicao_pagamento !== null)
      ? Number(data.condicao_pagamento)
      : null;
  }
  if (data.praz_medio !== undefined) {
    p.praz_medio = (data.praz_medio !== '' && data.praz_medio !== null)
      ? Number(data.praz_medio)
      : null;
  }
  if (data.storage_bucket) p.storage_bucket = data.storage_bucket;
  if (data.doc_ie_url !== undefined) p.doc_ie_url = data.doc_ie_url;
  if (data.doc_contrato_social_url !== undefined || data.doc_contract_url !== undefined) {
    p.doc_contrato_social_url = data.doc_contrato_social_url || data.doc_contract_url || null;
  }
  if (data.doc_comprovante_endereco_url !== undefined || data.doc_address_url !== undefined) {
    p.doc_comprovante_endereco_url = data.doc_comprovante_endereco_url || data.doc_address_url || null;
  }
  if (data.doc_identificacao_url !== undefined || data.doc_photo_id_url !== undefined) {
    p.doc_identificacao_url = data.doc_identificacao_url || data.doc_photo_id_url || null;
  }
  if (data.crmv !== undefined || data.numero_crmv !== undefined) {
    p.crmv = data.crmv !== undefined ? data.crmv : data.numero_crmv;
  }
  if (data.doc_crmv_url !== undefined) p.doc_crmv_url = data.doc_crmv_url;
  if (data.doc_receita_url !== undefined) p.doc_receita_url = data.doc_receita_url;
  if (data.doc_jucesp_url !== undefined) p.doc_jucesp_url = data.doc_jucesp_url;
  if (data.doc_cenprot_url !== undefined) p.doc_cenprot_url = data.doc_cenprot_url;
  if (data.doc_sipeagro_url !== undefined) p.doc_sipeagro_url = data.doc_sipeagro_url;
  if (data.tem_sipeagro !== undefined || data.has_sipeagro !== undefined) {
    p.tem_sipeagro = Boolean(data.tem_sipeagro ?? data.has_sipeagro);
  }
  if (data.nire_jucesp !== undefined) p.nire_jucesp = data.nire_jucesp;
  if (data.total_protestos !== undefined) p.total_protestos = data.total_protestos;
  if (data.bureau_consulted_at !== undefined) p.bureau_consulted_at = data.bureau_consulted_at;
  if (data.limite_credito !== undefined || data.credit_limit !== undefined) {
    p.limite_credito = Number(data.limite_credito ?? data.credit_limit ?? 0);
  }
  // Só envia status quando ele foi informado. Antes, qualquer atualização parcial
  // (ex.: gravar cd_clien/alerta após aprovar) sobrescrevia o status para 'em_analise'.
  if (data.status !== undefined && data.status !== null && data.status !== '') {
    p.status = data.status === 'pendente' ? 'em_analise' : data.status;
  }
  if (data.termos_aceitos !== undefined || data.terms_accepted !== undefined) {
    p.termos_aceitos = data.termos_aceitos ?? data.terms_accepted ?? true;
  }
  if (data.observacoes !== undefined || data.notes !== undefined) {
    p.observacoes = data.observacoes !== undefined ? data.observacoes : data.notes;
  }
  if (data.auth_user_id !== undefined) p.auth_user_id = data.auth_user_id;
  if (data.alerta !== undefined || data.alert !== undefined) {
    p.alerta = data.alerta || data.alert || null;
  }
  if (data.ip_origem !== undefined || data.ip_address !== undefined || data.client_ip !== undefined) {
    p.ip_origem = data.ip_origem || data.ip_address || data.client_ip || null;
  }
  if (data.cnae !== undefined) p.cnae = data.cnae;
  if (data.cnae_codigo !== undefined) p.cnae_codigo = data.cnae_codigo;
  if (data.cnae_descricao !== undefined) p.cnae_descricao = data.cnae_descricao;

  // Garante que se tiver CNAE, ele também seja salvo em observações como fallback seguro
  const cnaeToSave = data.cnae || (data.cnae_codigo ? `${data.cnae_codigo} - ${data.cnae_descricao || ''}` : data.cnae_descricao);
  if (cnaeToSave && !String(p.observacoes || '').includes('[CNAE:')) {
    p.observacoes = p.observacoes ? `${p.observacoes} | [CNAE: ${cnaeToSave}]` : `[CNAE: ${cnaeToSave}]`;
  }

  // SIPEAGRO (MAPA)
  if (data.tem_sipeagro !== undefined || data.has_sipeagro !== undefined) {
    const isSipeagro = Boolean(data.tem_sipeagro ?? data.has_sipeagro);
    const sipeagroTag = isSipeagro
      ? `[SIPEAGRO: Possui Registro${data.doc_sipeagro_url ? ` - Doc: ${data.doc_sipeagro_url}` : ''}]`
      : '[SIPEAGRO: Não possui]';
    if (!String(p.observacoes || '').includes('[SIPEAGRO:')) {
      p.observacoes = p.observacoes ? `${p.observacoes} | ${sipeagroTag}` : sipeagroTag;
    }
  }

  // Data de abertura do CNPJ
  const dataAberturaEmpresa = data.data_abertura || data.dataAbertura || data.data_inicio_atividade;
  if (dataAberturaEmpresa) {
    p.data_abertura = dataAberturaEmpresa;
    p.data_inicio_atividade = dataAberturaEmpresa;
    // Garante fallback seguro em observações para leitura mesmo se a coluna física não existir
    if (!String(p.observacoes || '').includes('[Abertura:')) {
      p.observacoes = p.observacoes ? `${p.observacoes} | [Abertura: ${dataAberturaEmpresa}]` : `[Abertura: ${dataAberturaEmpresa}]`;
    }
    const ageInfo = checkCompanyAge(dataAberturaEmpresa);
    if (ageInfo.isRecent && !String(p.observacoes || '').includes('menos de 1 ano de fundação')) {
      p.observacoes = p.observacoes ? `${p.observacoes} | ${ageInfo.alertText}` : ageInfo.alertText;
    }
  }

  return p;
};

// Cache do IP do cliente em memória
let cachedClientIp = null;

/**
 * Obtém o endereço IP público do cliente de forma rápida e com fallback
 * @returns {Promise<string>} Endereço IP do visitante
 */
export const getClientIp = async () => {
  if (cachedClientIp) return cachedClientIp;
  try {
    const sessionIp = typeof window !== 'undefined' ? sessionStorage.getItem('vetline_client_ip') : null;
    if (sessionIp) {
      cachedClientIp = sessionIp;
      return sessionIp;
    }
  } catch (e) {}

  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 2000);

    const res = await fetch('https://api.ipify.org?format=json', {
      signal: controller.signal
    });
    clearTimeout(timeoutId);

    if (res.ok) {
      const data = await res.json();
      if (data?.ip) {
        cachedClientIp = data.ip;
        try {
          if (typeof window !== 'undefined') {
            sessionStorage.setItem('vetline_client_ip', data.ip);
          }
        } catch (e) {}
        return data.ip;
      }
    }
  } catch (err) {
    try {
      const res2 = await fetch('https://icanhazip.com');
      if (res2.ok) {
        const text = (await res2.text()).trim();
        if (text) {
          cachedClientIp = text;
          return text;
        }
      }
    } catch (e2) {}
  }

  return '127.0.0.1';
};

/**
 * Verifica se o IP do cliente atingiu o limite de requisições no Supabase (Rate Limit)
 * @param {string} ip Endereço IP
 * @param {number} maxAttempts Quantidade máxima de tentativas permitidas (padrão 5)
 * @param {number} windowMinutes Janela de tempo em minutos (padrão 5)
 * @returns {Promise<{allowed: boolean, message?: string, remaining?: number, retryAfterMinutes?: number}>}
 */
export const checkRateLimit = async (ip = null, maxAttempts = 5, windowMinutes = 5) => {
  const clientIp = ip || (await getClientIp());

  if (isSupabaseConfigured && supabase) {
    try {
      let resRpc = await supabase.schema('novo_cliente').rpc('check_rate_limit', {
        p_ip: clientIp,
        p_max_attempts: maxAttempts,
        p_window_minutes: windowMinutes
      });
      if (resRpc.error) {
        resRpc = await supabase.rpc('check_rate_limit', {
          p_ip: clientIp,
          p_max_attempts: maxAttempts,
          p_window_minutes: windowMinutes
        });
      }
      const { data, error } = resRpc;

      if (!error && data) {
        return {
          allowed: Boolean(data.allowed),
          count: data.count || 0,
          max: data.max || maxAttempts,
          remaining: data.remaining ?? 0,
          retryAfterMinutes: data.retry_after_minutes || 0,
          message: data.message || null
        };
      }
    } catch (err) {
      console.warn('Erro ao checar rate limit no Supabase:', err);
    }
  }

  return { allowed: true, remaining: maxAttempts };
};

/**
 * Registra a tentativa ou envio do cadastro no log de rate limiting do Supabase
 * @param {string} ip Endereço IP do cliente
 * @param {string} document CPF ou CNPJ
 * @param {string} action Ação executada (ex: 'cadastro_cliente')
 */
export const logRateLimitAttempt = async (ip = null, document = null, action = 'cadastro_cliente') => {
  const clientIp = ip || (await getClientIp());
  if (!clientIp) return;

  if (isSupabaseConfigured && supabase) {
    try {
      const cleanDoc = document ? String(document).replace(/\D/g, '') : null;
      
      // 1. Tenta via RPC no schema novo_cliente
      let rpcRes = await supabase.schema('novo_cliente').rpc('log_rate_limit_attempt', {
        p_ip: clientIp,
        p_document: cleanDoc,
        p_action: action
      });
      if (rpcRes.error) {
        rpcRes = await supabase.rpc('log_rate_limit_attempt', {
          p_ip: clientIp,
          p_document: cleanDoc,
          p_action: action
        });
      }
      const { error: rpcErr } = rpcRes;

      // 2. Se a RPC falhar, tenta inserção direta no schema novo_cliente
      if (rpcErr) {
        await supabase
          .schema('novo_cliente')
          .from('rate_limit_logs')
          .insert([{
            ip_address: clientIp,
            document_number: cleanDoc,
            action: action
          }]);
      }
    } catch (err) {
      console.warn('Erro ao registrar log de rate limit:', err);
    }
  }
};


/**
 * Gera o texto formatado para a coluna 'alerta' conforme regras de negócio do ERP Moinho:
 * - PJ COM JUCESP:
 *   DD/MM/YY: Consulta Jucesp (salva), Início: [data]; Capital: [valor]; Sócios: [nomes]; Consulta Cenprot, [nada consta / X protesto(s)] – automacao_cadastro
 * - PJ SEM JUCESP:
 *   DD/MM/YY: Consulta Jucesp, não consta; Consulta Receita (salva) data da situação cadastral: [data]; Consulta Cenprot, [nada consta / X protesto(s)]. – automacao_cadastro
 * - PF:
 *   DD/MM/YY: Consulta Jucesp, não consta; Consulta Receita (salva) data da situação cadastral: [data]; Consulta Cenprot, [nada consta / X protesto(s)]. – automacao_cadastro
 * 
 * @param {Object} client Objeto do cliente
 * @param {Date|string} [confirmDate] Data do clique em confirmar/subida no ERP
 * @returns {string}
 */
export const gerarTextoAlerta = (client, confirmDate = new Date()) => {
  if (!client) return '';

  const d = confirmDate instanceof Date ? confirmDate : new Date(confirmDate || Date.now());
  const day = String(d.getDate()).padStart(2, '0');
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const year = String(d.getFullYear()).slice(-2); // Ex: '26'
  const dataFormatada = `${day}/${month}/${year}`;

  const isPF = (client.tipo_pessoa || client.person_type) === 'PF';
  const hasJucesp = Boolean(client.doc_jucesp_url || client.nire_jucesp || client.nire);

  // Cenprot Protestos: Se tiver protesto traz qtd, se não tiver traz texto 'nada consta' / 'sem protesto'
  const totalProtestos = client.total_protestos;
  let protestoTxt = 'nada consta';
  if (totalProtestos !== null && totalProtestos !== undefined && Number(totalProtestos) > 0) {
    protestoTxt = `${totalProtestos} protesto(s)`;
  } else {
    protestoTxt = 'nada consta';
  }

  const operador = 'automacao_cadastro';

  // Verifica se a empresa tem menos de 1 ano de fundação para alerta na retaguarda
  let alertaIdade = '';
  if (!isPF) {
    const dataFundacao = client.data_abertura || client.data_inicio_atividade || client.inicio_atividade || '';
    if (dataFundacao) {
      const ageInfo = checkCompanyAge(dataFundacao);
      if (ageInfo.isRecent) {
        alertaIdade = `; [Alerta: Empresa < 1 ano (${ageInfo.ageText || 'recente'})]`;
      }
    }
  }

  if (!isPF && hasJucesp) {
    // PJ COM JUCESP
    const inicio = client.data_abertura || client.data_inicio_atividade || client.inicio_atividade || '';
    const capital = client.capital_social || '';
    let socios = '';
    if (Array.isArray(client.socios)) {
      socios = client.socios
        .map(s => (typeof s === 'string' ? s : (s.nome || s.nome_socio || '')))
        .filter(Boolean)
        .join(', ');
    } else if (typeof client.socios === 'string') {
      socios = client.socios;
    }

    return `${dataFormatada}: Consulta Jucesp (salva), Início: ${inicio}; Capital: ${capital}; Sócios: ${socios}; Consulta Cenprot, ${protestoTxt}${alertaIdade} – ${operador}`;
  }

  // PJ SEM JUCESP ou PF
  const dataSituacao = client.data_situacao_cadastral || client.data_situacao || client.data_abertura || dataFormatada;

  return `${dataFormatada}: Consulta Jucesp, não consta; Consulta Receita (salva) data da situação cadastral: ${dataSituacao}; Consulta Cenprot, ${protestoTxt}${alertaIdade}. – ${operador}`;
};

/**
 * Verifica se já existe um cliente cadastrado com status 'aprovado' para o CPF ou CNPJ informado.
 * Cadastros aprovados já foram integrados via webhook e não podem ser reenviados.
 * @param {string} document CPF ou CNPJ
 * @returns {Promise<{exists: boolean, client?: any, error?: any}>}
 */
export const checkExistingApprovedClient = async (document) => {
  if (!document) return { exists: false };
  const cleanDoc = String(document).replace(/\D/g, '');
  if (cleanDoc.length !== 11 && cleanDoc.length !== 14) {
    return { exists: false };
  }

  // Função auxiliar para conferir se um cliente bate o documento e status aprovado
  const isApprovedMatch = (c) => {
    if (!c) return false;
    const cDoc = String(c.cpf_cnpj || c.document_number || '').replace(/\D/g, '');
    const cStatus = String(c.status || '').toLowerCase().trim();
    const docMatches = (cDoc === cleanDoc) || (cleanDoc.length >= 11 && cDoc.includes(cleanDoc)) || (cDoc.length >= 11 && cleanDoc.includes(cDoc));
    const statusMatches = cStatus === 'aprovado' || cStatus === 'approved';
    return docMatches && statusMatches;
  };

  if (!isSupabaseConfigured || !supabase) {
    // Modo local / demo: checa no localStorage
    try {
      const localClients = JSON.parse(localStorage.getItem('vetline_saved_clients') || '[]');
      const found = localClients.find(isApprovedMatch);
      if (found) {
        return { exists: true, client: found };
      }
    } catch (e) {}
    return { exists: false };
  }

  // 1. Tenta RPC específica no schema novo_cliente
  try {
    const { data: rpcData, error: rpcError } = await supabase
      .schema('novo_cliente')
      .rpc('check_client_already_approved', {
        p_document: cleanDoc
      });

    if (!rpcError && rpcData && typeof rpcData.exists === 'boolean') {
      if (rpcData.exists) {
        return {
          exists: true,
          client: rpcData.client || null
        };
      }
    }
  } catch (errRpc) {}

  // 2. Consulta direta 1: busca por cpf_cnpj exato (dígitos) com status aprovado
  try {
    let { data, error } = await supabase
      .schema('novo_cliente')
      .from('data_new_cliente')
      .select('*')
      .eq('status', 'aprovado')
      .eq('cpf_cnpj', cleanDoc)
      .limit(1);

    if (error) {
      const fallback = await supabase
        .schema('novo_cliente')
        .from('data_new_client')
        .select('*')
        .eq('status', 'aprovado')
        .eq('cpf_cnpj', cleanDoc)
        .limit(1);
      if (!fallback.error && fallback.data) {
        data = fallback.data;
        error = null;
      }
    }

    if (!error && data && data.length > 0) {
      return { exists: true, client: data[0] };
    }
  } catch (err1) {}

  // 3. Consulta direta 2: busca por ilike de dígitos no cpf_cnpj com status aprovado
  try {
    let { data, error } = await supabase
      .schema('novo_cliente')
      .from('data_new_cliente')
      .select('*')
      .eq('status', 'aprovado')
      .ilike('cpf_cnpj', `%${cleanDoc}%`)
      .limit(5);

    if (error) {
      const fallback = await supabase
        .schema('novo_cliente')
        .from('data_new_client')
        .select('*')
        .eq('status', 'aprovado')
        .ilike('cpf_cnpj', `%${cleanDoc}%`)
        .limit(5);
      if (!fallback.error && fallback.data) {
        data = fallback.data;
        error = null;
      }
    }

    if (!error && data && data.length > 0) {
      const matched = data.find(isApprovedMatch) || data[0];
      return { exists: true, client: matched };
    }
  } catch (err2) {}

  // 4. Consulta direta 3: busca todos aprovados do schema novo_cliente e filtra em memória
  try {
    let { data, error } = await supabase
      .schema('novo_cliente')
      .from('data_new_cliente')
      .select('*')
      .eq('status', 'aprovado');

    if (error) {
      const fallback = await supabase
        .schema('novo_cliente')
        .from('data_new_client')
        .select('*')
        .eq('status', 'aprovado');
      if (!fallback.error && fallback.data) {
        data = fallback.data;
        error = null;
      }
    }

    if (!error && Array.isArray(data) && data.length > 0) {
      const matched = data.find(isApprovedMatch);
      if (matched) {
        return { exists: true, client: matched };
      }
    }
  } catch (err3) {}

  return { exists: false };
};

/**
 * Extrai o nome de uma coluna ausente a partir da mensagem de erro do Supabase/PostgREST
 * @param {string} message Mensagem de erro retornada pela API
 * @returns {string|null} Nome da coluna ou null
 */
const extractMissingColumn = (message) => {
  if (!message || typeof message !== 'string') return null;
  const m1 = message.match(/Could not find the '([^']+)' column/i);
  if (m1) return m1[1];
  const m2 = message.match(/column "?([^"\s,]+)"? of relation/i);
  if (m2) return m2[1];
  const m3 = message.match(/column "?([^"\s,]+)"? does not exist/i);
  if (m3) return m3[1];
  return null;
};

/**
 * Insere registro no schema novo_cliente tratando dinamicamente colunas ausentes no schema cache
 */
const safeInsertClient = async (tableName, initialPayload) => {
  let payload = { ...initialPayload };
  let attempts = 0;
  const maxAttempts = 10;

  while (attempts < maxAttempts) {
    attempts++;
    const res = await supabase
      .schema('novo_cliente')
      .from(tableName)
      .insert([payload])
      .select();

    if (!res.error) {
      return res;
    }

    const errorMsg = res.error.message || '';

    // Se for erro de relation inexistente, retorna imediatamente para tentar tabela alternativa
    if (errorMsg.includes('relation') && (errorMsg.includes('does not exist') || errorMsg.includes('não existe'))) {
      return res;
    }

    const missingCol = extractMissingColumn(errorMsg);
    if (missingCol && missingCol in payload) {
      // Preserva informações vitais em observações como garantia
      if ((missingCol === 'data_abertura' || missingCol === 'data_inicio_atividade') && payload[missingCol]) {
        const val = payload[missingCol];
        if (!String(payload.observacoes || '').includes('[Abertura:')) {
          payload.observacoes = payload.observacoes ? `${payload.observacoes} | [Abertura: ${val}]` : `[Abertura: ${val}]`;
        }
      }
      if (missingCol === 'doc_sipeagro_url' && payload[missingCol]) {
        const val = payload[missingCol];
        if (!String(payload.observacoes || '').includes('[SIPEAGRO:')) {
          payload.observacoes = payload.observacoes ? `${payload.observacoes} | [SIPEAGRO: Possui Registro - Doc: ${val}]` : `[SIPEAGRO: Possui Registro - Doc: ${val}]`;
        }
      }
      if (missingCol === 'tem_sipeagro' && payload[missingCol]) {
        if (!String(payload.observacoes || '').includes('[SIPEAGRO:')) {
          payload.observacoes = payload.observacoes ? `${payload.observacoes} | [SIPEAGRO: Possui Registro]` : `[SIPEAGRO: Possui Registro]`;
        }
      }
      delete payload[missingCol];
      continue;
    }

    // Fallback para CNAE
    if (errorMsg.toLowerCase().includes('cnae') && ('cnae' in payload || 'cnae_codigo' in payload || 'cnae_descricao' in payload)) {
      delete payload.cnae;
      delete payload.cnae_codigo;
      delete payload.cnae_descricao;
      continue;
    }

    // Fallback para data de abertura
    if (errorMsg.toLowerCase().includes('data_abertura') && ('data_abertura' in payload || 'data_inicio_atividade' in payload)) {
      delete payload.data_abertura;
      delete payload.data_inicio_atividade;
      continue;
    }

    return res;
  }

  return { error: { message: 'Muitas tentativas de compatibilização com o banco de dados.' } };
};

/**
 * Atualiza registro no schema novo_cliente tratando dinamicamente colunas ausentes no schema cache
 */
const safeUpdateClient = async (tableName, clientId, initialPayload) => {
  let payload = { ...initialPayload };
  let attempts = 0;
  const maxAttempts = 10;

  while (attempts < maxAttempts) {
    attempts++;
    const res = await supabase
      .schema('novo_cliente')
      .from(tableName)
      .update(payload)
      .eq('id', clientId)
      .select();

    if (!res.error) {
      return res;
    }

    const errorMsg = res.error.message || '';

    if (errorMsg.includes('relation') && (errorMsg.includes('does not exist') || errorMsg.includes('não existe'))) {
      return res;
    }

    const missingCol = extractMissingColumn(errorMsg);
    if (missingCol && missingCol in payload) {
      if ((missingCol === 'data_abertura' || missingCol === 'data_inicio_atividade') && payload[missingCol]) {
        const val = payload[missingCol];
        if (!String(payload.observacoes || '').includes('[Abertura:')) {
          payload.observacoes = payload.observacoes ? `${payload.observacoes} | [Abertura: ${val}]` : `[Abertura: ${val}]`;
        }
      }
      delete payload[missingCol];
      continue;
    }

    if (errorMsg.toLowerCase().includes('cnae') && ('cnae' in payload || 'cnae_codigo' in payload || 'cnae_descricao' in payload)) {
      delete payload.cnae;
      delete payload.cnae_codigo;
      delete payload.cnae_descricao;
      continue;
    }

    if (errorMsg.toLowerCase().includes('data_abertura') && ('data_abertura' in payload || 'data_inicio_atividade' in payload)) {
      delete payload.data_abertura;
      delete payload.data_inicio_atividade;
      continue;
    }

    return res;
  }

  return { error: { message: 'Muitas tentativas de compatibilização com o banco de dados.' } };
};

/**
 * Salva os dados do formulário na tabela novo_cliente.data_new_cliente
 * (Utiliza RPC pública com SECURITY DEFINER direcionada ao schema novo_cliente e fallback direto)
 * @param {Object} clientData Dados formatados para persistência
 * @returns {Promise<{success: boolean, data?: any, error?: any, isRateLimited?: boolean, isDuplicate?: boolean}>}
 */
export const submitNewClient = async (clientData) => {
  // 1. Obtém e anexa o IP real do cliente
  let clientIp = clientData.ip_origem || clientData.ip_address;
  if (!clientIp) {
    clientIp = await getClientIp();
  }

  const enrichedData = {
    ...clientData,
    ip_origem: clientIp
  };

  const rawDocument = enrichedData.cpf_cnpj || enrichedData.document_number;

  // 2. Checagem prévia de Rate Limiting por IP no Supabase
  if (isSupabaseConfigured && supabase && clientIp && clientIp !== '127.0.0.1' && clientIp !== 'localhost') {
    const rateCheck = await checkRateLimit(clientIp, 5, 5);
    if (!rateCheck.allowed) {
      return {
        success: false,
        isRateLimited: true,
        error: rateCheck.message || 'Limite de cadastros atingido para este dispositivo/IP. Por segurança, tente novamente mais tarde.'
      };
    }
  }

  // 3. Checagem prévia de duplicidade de cliente já APROVADO
  if (rawDocument) {
    const dupCheck = await checkExistingApprovedClient(rawDocument);
    if (dupCheck.exists) {
      return {
        success: false,
        isDuplicate: true,
        error: 'Este CPF/CNPJ já possui cadastro APROVADO e integrado no sistema. Não é permitido novo envio.'
      };
    }
  }

  const ptPayload = toPortuguesePayload(enrichedData);

  if (isSupabaseConfigured && supabase) {
    // 1. Método Principal: Função RPC insert_novo_cliente no schema novo_cliente
    let lastRpcErrorMessage = '';
    try {
      let rpcOutcome = await supabase.schema('novo_cliente').rpc('insert_novo_cliente', {
        client_payload: ptPayload
      });
      if (rpcOutcome.error && !rpcOutcome.error.message?.includes('RATE_LIMIT_EXCEEDED')) {
        rpcOutcome = await supabase.rpc('insert_novo_cliente', {
          client_payload: ptPayload
        });
      }
      const { data: rpcData, error: rpcError } = rpcOutcome;

      if (rpcError) {
        lastRpcErrorMessage = [rpcError.message, rpcError.details, rpcError.hint, rpcError.code ? `código ${rpcError.code}` : '']
          .filter(Boolean)
          .join(' | ');
        console.error('[insert_novo_cliente] Falha na RPC:', rpcError);
      }

      if (!rpcError && rpcData) {
        logRateLimitAttempt(clientIp, enrichedData.cpf_cnpj || enrichedData.document_number, 'cadastro_cliente');
        return { success: true, data: [normalizeClientRecord(rpcData)] };
      }

      if (rpcError && rpcError.message?.includes('RATE_LIMIT_EXCEEDED')) {
        return {
          success: false,
          isRateLimited: true,
          error: rpcError.message.replace('RATE_LIMIT_EXCEEDED:', '').trim()
        };
      }

      if (rpcError && rpcError.message?.includes('CLIENT_ALREADY_APPROVED')) {
        return {
          success: false,
          isDuplicate: true,
          error: rpcError.message.replace('CLIENT_ALREADY_APPROVED:', '').trim()
        };
      }
    } catch (errRpc) {
      lastRpcErrorMessage = errRpc?.message || String(errRpc);
      console.error('[insert_novo_cliente] Exceção na RPC:', errRpc);
    }

    // 2. Método Secundário: Inserção direta no schema novo_cliente resiliente a colunas ausentes
    try {
      let res = await safeInsertClient('data_new_cliente', ptPayload);

      // Se der erro por nome da tabela antiga, tenta data_new_client
      if (res.error && res.error.message?.includes('relation') && res.error.message?.includes('data_new_cliente')) {
        res = await safeInsertClient('data_new_client', ptPayload);
      }

      if (!res.error && res.data && res.data.length > 0) {
        logRateLimitAttempt(clientIp, enrichedData.cpf_cnpj || enrichedData.document_number, 'cadastro_cliente');
        return { success: true, data: res.data.map(normalizeClientRecord) };
      }

      if (res.error) {
        // O INSERT direto é bloqueado para anon por segurança; o erro relevante é o da RPC
        return { 
          success: false, 
          error: lastRpcErrorMessage
            ? `Erro ao salvar cadastro (RPC insert_novo_cliente): ${lastRpcErrorMessage}`
            : `Erro ao salvar no schema novo_cliente: ${res.error.message}.`
        };
      }
    } catch (errCustom) {
      return { 
        success: false, 
        error: `Falha de conexão com o schema novo_cliente: ${errCustom.message || 'Erro desconhecido'}` 
      };
    }
  }

  // Simulação para testes locais quando Supabase não configurado
  await new Promise((resolve) => setTimeout(resolve, 800));
  
  try {
    const existing = JSON.parse(localStorage.getItem('vetline_saved_clients') || '[]');
    const newRecord = normalizeClientRecord({
      id: crypto.randomUUID(),
      criado_em: new Date().toISOString(),
      status: 'em_analise',
      ...ptPayload,
    });
    existing.unshift(newRecord);
    localStorage.setItem('vetline_saved_clients', JSON.stringify(existing));
    return { success: true, data: [newRecord], isDemo: true };
  } catch (e) {}

  return { 
    success: true, 
    data: [normalizeClientRecord({ id: crypto.randomUUID(), ...ptPayload, status: 'em_analise' })],
    isDemo: false 
  };
};

/**
 * Obtém a lista de clientes reais salvos localmente
 */
const getLocalClients = () => {
  try {
    const raw = localStorage.getItem('vetline_saved_clients');
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const realClientsOnly = parsed.filter((c) => !c.id?.startsWith?.('demo-'));
    if (realClientsOnly.length !== parsed.length) {
      localStorage.setItem('vetline_saved_clients', JSON.stringify(realClientsOnly));
    }
    return realClientsOnly.map(normalizeClientRecord);
  } catch (err) {
    return [];
  }
};

/**
 * Busca a lista de cadastros de clientes exclusivamente do schema novo_cliente
 * @param {Object} options Filtros e opções
 * @returns {Promise<{success: boolean, data: Array, error?: string}>}
 */
export const fetchClients = async (options = {}) => {
  const { status, searchTerm } = options;

  if (isSupabaseConfigured && supabase) {
    // 1. Método Principal: Consulta via RPC get_novo_cliente_clients no schema novo_cliente
    try {
      let rpcRes = await supabase.schema('novo_cliente').rpc('get_novo_cliente_clients', {
        p_status: (status && status !== 'todos') ? status : null,
        p_search: (searchTerm && searchTerm.trim()) ? searchTerm.trim() : null
      });
      if (rpcRes.error) {
        rpcRes = await supabase.rpc('get_novo_cliente_clients', {
          p_status: (status && status !== 'todos') ? status : null,
          p_search: (searchTerm && searchTerm.trim()) ? searchTerm.trim() : null
        });
      }
      const { data: rpcData, error: rpcError } = rpcRes;

      if (!rpcError && Array.isArray(rpcData)) {
        return { success: true, data: rpcData.map(normalizeClientRecord) };
      }
    } catch (errRpc) {}

    // 2. Método Secundário: Consulta direta no schema novo_cliente
    try {
      let query = supabase
        .schema('novo_cliente')
        .from('data_new_cliente')
        .select('*')
        .order('criado_em', { ascending: false });

      if (status && status !== 'todos') {
        query = query.eq('status', status);
      }

      let { data, error } = await query;

      // Fallback para data_new_client se data_new_cliente ainda não estiver migrada
      if (error) {
        const fallbackRes = await supabase
          .schema('novo_cliente')
          .from('data_new_client')
          .select('*');
        if (!fallbackRes.error && fallbackRes.data) {
          data = fallbackRes.data;
          error = null;
        }
      }

      if (!error && data) {
        let filtered = data.map(normalizeClientRecord);
        if (searchTerm && searchTerm.trim()) {
          const term = searchTerm.toLowerCase().trim();
          filtered = filtered.filter((c) => 
            (c.razao_social_nome && c.razao_social_nome.toLowerCase().includes(term)) ||
            (c.nome_fantasia && c.nome_fantasia.toLowerCase().includes(term)) ||
            (c.cpf_cnpj && c.cpf_cnpj.includes(term)) ||
            (c.email && c.email.toLowerCase().includes(term)) ||
            (c.telefone && c.telefone.includes(term)) ||
            (c.cidade && c.cidade.toLowerCase().includes(term))
          );
        }
        return { success: true, data: filtered };
      }
    } catch (errCustom) {}
  }

  // Fallback Local Storage
  let clients = getLocalClients();

  if (status && status !== 'todos') {
    clients = clients.filter((c) => c.status === status);
  }

  if (searchTerm && searchTerm.trim()) {
    const term = searchTerm.toLowerCase().trim();
    clients = clients.filter((c) => 
      (c.razao_social_nome && c.razao_social_nome.toLowerCase().includes(term)) ||
      (c.nome_fantasia && c.nome_fantasia.toLowerCase().includes(term)) ||
      (c.cpf_cnpj && c.cpf_cnpj.includes(term)) ||
      (c.email && c.email.toLowerCase().includes(term)) ||
      (c.telefone && c.telefone.includes(term)) ||
      (c.cidade && c.cidade.toLowerCase().includes(term)) ||
      (c.logradouro && c.logradouro.toLowerCase().includes(term)) ||
      (c.cep && c.cep.includes(term)) ||
      (c.entrega_cidade && c.entrega_cidade.toLowerCase().includes(term))
    );
  }

  return { success: true, data: clients };
};

/**
 * Atualiza os dados de um cliente exclusivamente no schema novo_cliente
 * @param {string} clientId ID do cliente
 * @param {Object} dataToUpdate Objeto com campos a serem atualizados
 * @returns {Promise<{success: boolean, data?: any, error?: string}>}
 */
export const updateClientData = async (clientId, dataToUpdate = {}) => {
  const ptPayload = toPortuguesePayload(dataToUpdate);

  if (isSupabaseConfigured && supabase) {
    let lastError = null;

    // 1. Método Principal: Atualização via RPC update_novo_cliente no schema novo_cliente
    try {
      let rpcRes = await supabase.schema('novo_cliente').rpc('update_novo_cliente', {
        p_client_id: clientId,
        p_payload: ptPayload
      });
      if (rpcRes.error) {
        rpcRes = await supabase.rpc('update_novo_cliente', {
          p_client_id: clientId,
          p_payload: ptPayload
        });
      }
      const { data: rpcData, error: rpcError } = rpcRes;

      if (!rpcError && rpcData) {
        const normalized = normalizeClientRecord(rpcData);
        updateLocalClientFull(clientId, normalized);
        return { success: true, data: normalized };
      }
      if (rpcError) {
        lastError = rpcError.message;
      }
    } catch (errRpc) {
      lastError = errRpc.message;
    }

    // 2. Método Secundário: Atualização direta no schema novo_cliente resiliente a colunas ausentes
    try {
      let res = await safeUpdateClient('data_new_cliente', clientId, ptPayload);

      if (res.error && res.error.message?.includes('relation')) {
        res = await safeUpdateClient('data_new_client', clientId, ptPayload);
      }

      if (!res.error && res.data && res.data.length > 0) {
        const normalized = normalizeClientRecord(res.data[0]);
        updateLocalClientFull(clientId, normalized);
        return { success: true, data: normalized };
      }
      if (res.error) {
        lastError = res.error.message;
      }
    } catch (errCustom) {
      lastError = errCustom.message;
    }

    // Se o Supabase estiver configurado e ambas as tentativas falharem, retorna o erro real
    return {
      success: false,
      error: `Erro ao atualizar no banco de dados: ${lastError || 'Operação não pôde ser completada'}`
    };
  }

  // Modo Local/Demo apenas quando o Supabase não está configurado
  const updatedClient = updateLocalClientFull(clientId, normalizeClientRecord({ id: clientId, ...ptPayload }));
  return { success: true, data: updatedClient };
};

/**
 * Atualiza o status e notas/observações de um cliente
 * @param {string} clientId ID do cliente
 * @param {string} newStatus Novo status ('em_analise', 'aprovado', 'recusado')
 * @param {string} notes Anotações do administrador
 * @returns {Promise<{success: boolean, data?: any, error?: string}>}
 */
export const updateClientStatus = async (clientId, newStatus, notes = '') => {
  return updateClientData(clientId, { status: newStatus, observacoes: notes });
};

/**
 * Atualiza cliente no LocalStorage com todos os campos fornecidos
 */
const updateLocalClientFull = (clientId, dataToUpdate) => {
  try {
    const clients = getLocalClients();
    const index = clients.findIndex((c) => c.id === clientId);
    if (index !== -1) {
      clients[index] = { ...clients[index], ...normalizeClientRecord(dataToUpdate) };
      localStorage.setItem('vetline_saved_clients', JSON.stringify(clients));
      return clients[index];
    }
  } catch (e) {}
  return normalizeClientRecord(dataToUpdate);
};

/**
 * Exclui um cadastro exclusivamente no schema novo_cliente
 */
export const deleteClient = async (clientId) => {
  if (isSupabaseConfigured && supabase) {
    try {
      const res = await supabase.schema('novo_cliente').rpc('delete_novo_cliente', { p_client_id: clientId });
      if (res.error) {
        await supabase.rpc('delete_novo_cliente', { p_client_id: clientId });
      }
    } catch (errRpc) {}

    try {
      await supabase.schema('novo_cliente').from('data_new_cliente').delete().eq('id', clientId);
    } catch (err) {
      try {
        await supabase.schema('novo_cliente').from('data_new_client').delete().eq('id', clientId);
      } catch (e2) {}
    }
  }

  try {
    const clients = getLocalClients().filter((c) => c.id !== clientId);
    localStorage.setItem('vetline_saved_clients', JSON.stringify(clients));
  } catch (e) {}

  return { success: true };
};

/**
 * Dispara o webhook no N8N ao confirmar / aprovar o cadastro do cliente no Painel Administrativo
 * Webhook URL: https://n8n.srv1055305.hstgr.cloud/webhook/novo-cliente-moinho
 * 
 * Retornos esperados:
 * 1. Cliente criado com sucesso: [{ "cd_clien": 45279, "resultado": "OK" }]
 * 2. CPF/CNPJ já cadastrado: [{ "cd_clien": null, "resultado": "JA_EXISTE" }]
 * 3. Erro: [{ "error": "CPF/CNPJ invalido: 123" }]
 * 
 * @param {Object} clientData Dados completos do cliente aprovado
 * @returns {Promise<{
 *   success: boolean,
 *   statusType: 'created' | 'already_exists' | 'error',
 *   cd_clien: number | null,
 *   resultado: string,
 *   message: string,
 *   error?: string | null,
 *   response?: any
 * }>}
 */
export const enviarWebhookNovoClienteMoinho = async (clientData) => {
  if (!clientData || !clientData.id) {
    return {
      success: false,
      statusType: 'error',
      cd_clien: null,
      resultado: 'ERRO',
      message: 'ID do cliente não informado para o webhook.',
      error: 'ID do cliente não informado para o webhook.'
    };
  }

  try {
    // 1. Obtém o token JWT da sessão atual do admin (se houver)
    let authToken = '';
    try {
      const { data: sessionData } = await supabase.auth.getSession();
      authToken = sessionData?.session?.access_token || '';
    } catch (e) {}

    // 2. Chama a API server-side segura em vez de chamar o webhook aberto diretamente
    const response = await fetch('/api/aprovar-cliente', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(authToken ? { 'Authorization': `Bearer ${authToken}` } : {})
      },
      body: JSON.stringify({
        clientId: clientData.id
      })
    });

    let resData = null;
    try {
      resData = await response.json();
    } catch (_) {
      try {
        resData = await response.text();
      } catch (_) {}
    }

    if (!response.ok || !resData?.success) {
      const errMsg = resData?.error || resData?.data?.[0]?.error || `Falha no processamento da aprovação (HTTP ${response.status})`;
      console.warn(`Servidor de aprovação retornou erro HTTP ${response.status}:`, resData);
      return {
        success: false,
        statusType: 'error',
        cd_clien: null,
        resultado: 'ERRO',
        message: errMsg,
        error: errMsg,
        response: resData
      };
    }

    const n8nData = resData.data;
    const firstItem = Array.isArray(n8nData) ? (n8nData[0] || {}) : (n8nData && typeof n8nData === 'object' ? n8nData : {});

    const cdClien = firstItem.cd_clien ?? firstItem.CD_CLIEN ?? firstItem.cd_cliente ?? null;
    const cdVend = firstItem.cd_vend ?? firstItem.CD_VEND ?? firstItem.cd_vendedor ?? null;

    // 3. Erro (validação ou falha no SQL Server)
    if (firstItem.error || firstItem.resultado === 'ERRO' || firstItem.status === 'error') {
      const errMsg = firstItem.error || firstItem.message || 'Falha de validação ou erro no SQL Server.';
      return {
        success: false,
        statusType: 'error',
        cd_clien: null,
        cd_vend: null,
        resultado: 'ERRO',
        message: errMsg,
        error: errMsg,
        response: n8nData
      };
    }

    // 2. CPF/CNPJ já cadastrado (caso esperado)
    if (firstItem.resultado === 'JA_EXISTE') {
      return {
        success: true,
        statusType: 'already_exists',
        cd_clien: cdClien,
        cd_vend: cdVend,
        resultado: 'JA_EXISTE',
        message: 'CPF/CNPJ já cadastrado no ERP MOINHO (JA_EXISTE).',
        error: null,
        response: n8nData
      };
    }

    // 1. Cliente criado com sucesso
    if (firstItem.resultado === 'OK' || cdClien !== null) {
      return {
        success: true,
        statusType: 'created',
        cd_clien: cdClien,
        cd_vend: cdVend,
        resultado: 'OK',
        message: `Cliente criado com sucesso no MOINHO! Código: ${cdClien || ''}`,
        error: null,
        response: n8nData
      };
    }

    // Se não veio confirmação nem código do cliente gerado pelo ERP, não assumir sucesso
    const failMsg = firstItem.error || firstItem.message || 'O ERP MOINHO não confirmou a criação do cliente.';
    return {
      success: false,
      statusType: 'error',
      cd_clien: null,
      cd_vend: null,
      resultado: 'ERRO',
      message: failMsg,
      error: failMsg,
      response: n8nData
    };
  } catch (err) {
    console.error('Erro ao aprovar cliente via servidor:', err);
    return {
      success: false,
      statusType: 'error',
      cd_clien: null,
      resultado: 'ERRO',
      message: err.message || 'Falha de conexão com o servidor de aprovação',
      error: err.message || 'Falha de conexão com o servidor de aprovação'
    };
  }
};
