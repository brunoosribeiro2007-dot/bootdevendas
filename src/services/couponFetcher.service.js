/**
 * ==============================================================================
 * COUPON FETCHER SERVICE - MÓDULO DE CAPTURA E GERENCIAMENTO DE CUPONS DIÁRIOS
 * ==============================================================================
 * Responsabilidades:
 * 1. Web Scraper e Collector de cupons vigentes no Mercado Livre (/cupons e /ofertas).
 * 2. Extração de código, regra/descrição, compra mínima e categoria/elegibilidade.
 * 3. Persistência e atualização contínua no banco de dados (SQLite/PostgreSQL).
 * 4. Associação inteligente do melhor cupom diário aplicável a cada produto.
 * 5. Cache em memória com renovação periódica e tolerância total a falhas de rede.
 * ==============================================================================
 */

const axios = require('axios');
const cheerio = require('cheerio');
const fs = require('fs');
const path = require('path');
const logger = require('../config/logger');
const env = require('../config/env');
const repository = require('../database/repository');

/**
 * Cache em memória de cupons do dia.
 * Renovado a cada ciclo ou a cada 1 hora.
 */
let couponCache = [];
let cacheTimestamp = 0;
const CACHE_TTL_MS = 60 * 60 * 1000; // 1 hora
let inMemoryActiveCoupon = null;
let inMemoryActiveCouponDate = null;

// Termos e falsos positivos bloqueados
const BLOCKED_COUPON_CODES = new Set([
  'TUDOPARACASA', 'ILUMINESUACASA', 'CASAESADE', 'MELHORESOFERTAS',
  'ACESSRIOSPRAVOC', 'ITENSPARASUAMOTO', 'SOPAULOAUTOPEAS', 'VERECOMPRAR2024',
  'CAMAINBOXLOJAOFICIAL', 'OOCEANDROPSA97032', 'UNIVERSALCASES2', 'BLMOTOPARTS',
  'SAOPAULOACESSORIOS', 'ANIMAFESTCAMPINAS', 'BRIMPORTSPEAS', 'SHOPFLEXCOM',
  'CASA', 'LAR', 'ELETRO', 'OFF', 'CUPOM', 'CUPONS', 'DESCONTO', 'DESCONTOS',
  'PRODUTO', 'PRODUTOS', 'SELECIONADOS', 'SELECIONADAS', 'COMPRA', 'COMPRAS',
  'MINIMA', 'MÍNIMA', 'SEMCOMPRA', 'FRETE', 'FRETEGRATIS', 'GRATIS', 'GRÁTIS',
  'CONFIRA', 'OFERTA', 'OFERTAS', 'MELI', 'BR', 'MERCADOLIVRE', 'MERCADO', 'LIVRE',
  'COM', 'SEM', 'DE', 'DO', 'DA', 'DOS', 'DAS', 'EM', 'NO', 'NA', 'NOS', 'NAS',
  'POR', 'PARA', 'PRA', 'PRO', 'PELO', 'PELA', 'PELOS', 'PELAS', 'ATE', 'ATÉ',
  'MAIS', 'MENOS', 'QUE', 'SEU', 'SUA', 'SEUS', 'SUAS', 'ESTE', 'ESTA', 'ESSE', 'ESSA',
  'ISTO', 'ISSO', 'AQUI', 'ALI', 'HOJE', 'ONTEM', 'TODO', 'TODA', 'TODOS', 'TODAS',
  'TUDO', 'NADA', 'QUALQUER', 'APENAS', 'SOMENTE', 'BEM', 'MUITO', 'POUCO', 'SIM',
  'NAO', 'NÃO', 'VOCE', 'VOCÊ', 'CODIGO', 'CÓDIGO', 'COD', 'CODS', 'PROMO', 'PROMOS',
  'PROMOCAO', 'PROMOÇÃO', 'VALE', 'LEVE', 'PAGUE', 'GANHE', 'LOJA', 'OFICIAL',
  'NOVO', 'NOVA', 'NOVOS', 'NOVAS', 'CATEGORIA', 'CLIQUE', 'ACESSE', 'VEJA', 'PEGA',
  'PEGUE', 'USE', 'RESGATE', 'APROVEITE', 'BENEFICIO', 'VANTAGEM', 'LINK', 'URL',
  'SITE', 'APP', 'APLICATIVO', 'EXCLUSIVO', 'ESPECIAL', 'VALOR', 'PRECO', 'PREÇO',
  'CARRINHO', 'CHECKOUT', 'ITEM', 'ITENS', 'SHOPEE', 'AMAZON', 'MAGALU'
]);

/**
 * Cupons oficiais e verificados do Mercado Livre para auto-semeadura inicial.
 * Desabilitado: não deve semear cupons fixos/estáticos antigos.
 */
const VERIFIED_ML_COUPONS = [];

/**
 * Valida se a string tem formato aceitável para ser código de cupom real.
 * @param {string} c
 * @returns {boolean}
 */
function isValidRealCouponCode(c) {
  if (!c || typeof c !== 'string') return false;
  const clean = c.trim().toUpperCase();
  if (clean.length < 3 || clean.length > 25) return false;
  if (!/^[A-Z0-9_-]+$/.test(clean)) return false;

  // Cupons válidos no Mercado Livre quase invariavelmente contêm números (ex: CASA15, TECH10, APP10).
  // Se for puramente alfabético (sem dígitos):
  // 1) Rejeita qualquer código com menos de 4 caracteres (ex: COM, PRA, POR, SEM, APP, LAR, PIX).
  // 2) Rejeita qualquer palavra da lista de bloqueio ou termos comuns.
  if (!/\d/.test(clean)) {
    if (clean.length < 4) return false;
  }

  if (BLOCKED_COUPON_CODES.has(clean)) return false;

  // Bloqueia termos que são apenas palavras-chave soltas ou variações
  if (/^(OFF|DESCONTO|CUPOM|FRETE|REAIS|GRATIS|PRODUTO|OFERTA|CONFIRA|COMPRA|MINIMA|ACESSE|APROVEITE|ESPECIAL|SELECAO|CATEGORIA|VALIDO|VALIDA)$/i.test(clean)) {
    return false;
  }

  return true;
}

/**
 * Retorna a data atual no fuso de Brasília (YYYY-MM-DD).
 */
function getTodayDateStr() {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Sao_Paulo' }).format(new Date());
}

/**
 * Recupera cookies autenticados salvos do Mercado Livre.
 */
function getAuthCookies() {
  let cookieHeader = null;

  // Prioriza cookies atualizados via painel / variável de ambiente
  if (env.mlCookieString && env.mlCookieString.trim()) {
    cookieHeader = env.mlCookieString.trim();
  }

  if (!cookieHeader) {
    const cookiesPath = env.mlCookiesPath || path.resolve(process.cwd(), '.ml_cookies.json');
    if (fs.existsSync(cookiesPath)) {
      try {
        const rawCookies = JSON.parse(fs.readFileSync(cookiesPath, 'utf8'));
        const nowSec = Date.now() / 1000;
        const validCookies = Array.isArray(rawCookies)
          ? rawCookies.filter(c => c && c.name && c.value && (!c.expirationDate || c.expirationDate > nowSec))
          : [];
        if (validCookies.length > 0) {
          cookieHeader = validCookies.map(c => `${c.name}=${c.value}`).join('; ');
        }
      } catch (e) {
        logger.warn('[CouponFetcher] Falha ao ler .ml_cookies.json: ' + e.message);
      }
    }
  }

  if (cookieHeader) {
    return cookieHeader.replace(/[^\x20-\x7E]/g, '').trim();
  }
  return null;
}

/**
 * Detecta a categoria de restrição do cupom a partir do texto ou título do card.
 * @param {string} text
 * @returns {string|null} 'casa', 'eletro', 'tech', 'moda', etc. ou null se geral.
 */
function detectCouponCategory(text) {
  if (!text || typeof text !== 'string') return null;
  const t = text.toLowerCase();

  // Eletrodomésticos
  if (/eletro|refrigera|geladeira|fog[aã]o|micro-?ondas|ar-condicionado|lavadora|liquidificador|air\s*fryer/i.test(t)) {
    return 'eletro';
  }
  // Casa / Decoração / Móveis
  if (/\bcasa\b|m[oó]veis|decora|cozinha|cama|mesa|banho|colch[aã]o|sala|quarto|ilumina|jardim/i.test(t)) {
    return 'casa';
  }
  // Informática / Tecnologia / Eletrônicos / Games
  if (/inform[aá]tica|eletr[oô]nic|computador|notebook|celular|smartphone|tablet|tecnologia|gamer|games?|consoles?|hardware|perif[eé]ric|smart\s*tv|\b[aá]udio\b/i.test(t)) {
    return 'tech';
  }
  // Moda / Calçados
  if (/\bmoda\b|roupas?|cal[cç]ados?|vestu[aá]rio|t[eê]nis|\blook\b/i.test(t)) {
    return 'moda';
  }
  // Beleza / Cuidados
  if (/beleza|perfumaria|cosm[eé]tico|cabelo|pele|maquiagem/i.test(t)) {
    return 'beleza';
  }
  // Automotivo
  if (/automotivo|\bauto\b|ve[ií]culo|moto|pe[cç]as|garagem|pneu/i.test(t)) {
    return 'auto';
  }
  // Brinquedos / Infantil / Bebês
  if (/brinqued|infantil|beb[eê]s?/i.test(t)) {
    return 'brinquedos';
  }
  // Ferramentas / Construção
  if (/ferrament|constru[çc][aã]o|oficina|ind[uú]stria/i.test(t)) {
    return 'ferramentas';
  }
  // Saúde / Suplementos / Esportes
  if (/sa[uú]de|suplement|farm[aá]cia|bem-?estar|fitness|esport/i.test(t)) {
    return 'saude_esporte';
  }
  // Pet Shop
  if (/\bpet\b|cachorro|gato|ra[çc][aã]o/i.test(t)) {
    return 'pet';
  }
  // Supermercado / Alimentos / Bebidas
  if (/supermercado|alimentos|bebidas|mercado/i.test(t) && !/mercado\s+livre/i.test(t)) {
    return 'mercado';
  }
  // Cupons restritos a lista fechada ("em selecionados") — não são universais
  if (/em\s+selecionad|produtos?\s+selecionad|itens?\s+selecionad/i.test(t)) {
    return 'selecionados';
  }

  return null;
}

/**
 * Identifica a categoria de um produto a partir do título para casar com o cupom.
 * @param {string} title
 * @returns {string|null}
 */
function detectProductCategory(title) {
  if (!title || typeof title !== 'string') return null;
  const t = title.toLowerCase();

  if (/geladeira|refrigerador|freezer|fog[aã]o|forno|micro-?ondas|cooktop|lavadora|m[aá]quina de lavar|lava e seca|ar-condicionado|climatizador|ventilador|aspirador|air\s*fryer|fritadeira|liquidificador|batedeira|cafeteira|sanduicheira|mixer|purificador|chaleira|torradeira|ferro de passar|depurador|coifa|eletro/i.test(t)) {
    return 'eletro';
  }
  if (/guarda-roupa|cama|mesa|cadeira|escrivaninha|sof[aá]|sofa|colch[aã]o|travesseiro|arm[aá]rio|estante|rack|painel|cortina|tapete|decora|panela|jogo de panelas|faqueiro|edredom|len[cç]ol|toalha|cozinha|casa|banho|chuveiro|torneira/i.test(t)) {
    return 'casa';
  }
  if (/celular|smartphone|iphone|galaxy|xiaomi|notebook|computador|\bpc\b|tablet|ipad|monitor|teclado|mouse|headset|fone|earbud|impressora|placa de v[ií]deo|rtx|gtx|radeon|rx\s*\d|processador|ryzen|core i\d|placa-?m[aã]e|ssd|nvme|mem[oó]ria ram|ddr[45]|gabinete|water cooler|fonte \d+w|playstation|ps5|ps4|xbox|nintendo|switch|console|controle|joystick|smart\s*tv|televis[aã]o|projetor|caixa de som|soundbar|c[aâ]mera|webcam|microfone|roteador|alexa|echo|kindle|smartwatch/i.test(t)) {
    return 'tech';
  }
  if (/furadeira|parafusadeira|serra|esmerilhadeira|lixadeira|martelete|ferramenta/i.test(t)) {
    return 'ferramentas';
  }
  if (/t[eê]nis|sapato|sand[aá]lia|bota|camisa|camiseta|cal[cç]a|jaqueta|casaco|bermuda|vestido|bolsa|mochila/i.test(t)) {
    return 'moda';
  }
  return null;
}

/**
 * Normaliza um cupom em um objeto rico com método toString() compatível com strings.
 */
function createCouponObject(data) {
  const code = String(data.code).trim().toUpperCase();
  const rule = data.rule || data.discount || '';
  const description = data.description || data.title || rule || '';
  const minAmount = typeof data.minAmount === 'number' ? data.minAmount : (typeof data.min_amount === 'number' ? data.min_amount : 0);
  const discountValue = data.discountValue !== undefined ? data.discountValue : (data.discount_value !== undefined ? data.discount_value : null);
  const discountType = data.discountType || data.discount_type || 'unknown';
  const category = data.category || null;
  const source = data.source || 'collector';

  const couponObj = {
    code,
    rule,
    description,
    minAmount,
    min_amount: minAmount,
    discountValue,
    discount_value: discountValue,
    discountType,
    discount_type: discountType,
    category,
    source,
    capturedAt: data.capturedAt || data.captured_at || new Date().toISOString(),
    // Garante que se for interpolado como string (ex: `${coupon}`), retorna o código do cupom
    toString: () => code
  };

  return couponObj;
}

// ──────────────────────────────────────────────────────────────────────────────
// BLOCO 1: ROTINAS DE CAPTURA (WEB SCRAPING & APIS DO MERCADO LIVRE)
// ──────────────────────────────────────────────────────────────────────────────

/**
 * Busca cupons via API pública do Mercado Livre (MLB search e promotions).
 */
async function fetchFromApi() {
  const found = [];

  let oauthToken = null;
  try {
    const tokenManager = require('../auth/tokenManager');
    oauthToken = await tokenManager.getValidAccessToken();
    if (!oauthToken && (process.env.ML_ACCESS_TOKEN || env.mlAccessToken)) {
      oauthToken = process.env.ML_ACCESS_TOKEN || env.mlAccessToken;
    }
  } catch (_) {}

  const baseHeaders = {
    'User-Agent': 'MercadoLibre/10.428.1 (iPhone; iOS 17.5.1; Mobile/21F90)',
    'Accept': 'application/json',
    'Accept-Language': 'pt-BR,pt;q=0.9',
  };
  if (oauthToken) {
    baseHeaders['Authorization'] = `Bearer ${oauthToken}`;
  }

  try {
    const res = await axios.get('https://api.mercadolibre.com/sites/MLB/search?tag=best_seller&has_discount=true&limit=50&sort=relevance', {
      headers: baseHeaders,
      timeout: 8000
    });

    if (res.data && res.data.results) {
      for (const item of res.data.results) {
        const couponLabel = item.discount_label || (item.attributes && item.attributes.find(a => a.id === 'COUPON_CODE'));
        if (couponLabel) {
          const rawCode = typeof couponLabel === 'string' ? couponLabel : couponLabel.value_name || couponLabel.value_id;
          const cleanCode = rawCode ? rawCode.trim().toUpperCase() : null;
          if (cleanCode && isValidRealCouponCode(cleanCode) && !found.some(c => c.code === cleanCode)) {
            found.push(createCouponObject({
              code: cleanCode,
              description: `Cupom ${cleanCode}`,
              rule: 'Desconto no anúncio',
              source: 'api_search',
              minAmount: 0
            }));
          }
        }
      }
    }
  } catch (e) {
    logger.debug(`[CouponFetcher] API source 1 indisponível: ${e.message}`);
  }

  try {
    const res2 = await axios.get('https://api.mercadolibre.com/sites/MLB/promotions?type=coupon', {
      headers: baseHeaders,
      timeout: 8000
    });

    if (res2.data && Array.isArray(res2.data)) {
      for (const promo of res2.data) {
        const code = promo.code || promo.coupon_code || promo.id;
        if (!code) continue;
        const cleanCode = String(code).trim().toUpperCase();
        if (!isValidRealCouponCode(cleanCode)) continue;

        let discountRule = null;
        let discountValue = null;
        let discountType = 'unknown';

        if (promo.discount_percent) {
          discountRule = `${promo.discount_percent}% de desconto`;
          discountValue = parseFloat(promo.discount_percent);
          discountType = 'percentage';
        } else if (promo.amount) {
          discountRule = `R$ ${promo.amount} OFF`;
          discountValue = parseFloat(promo.amount);
          discountType = 'fixed';
        }

        const minAmount = promo.min_amount || 0;
        const ruleWithMin = minAmount > 0 && discountRule ? `${discountRule} acima de R$ ${minAmount}` : (discountRule || `Cupom ${cleanCode}`);

        if (!found.some(c => c.code === cleanCode)) {
          found.push(createCouponObject({
            code: cleanCode,
            description: promo.title || promo.name || ruleWithMin,
            rule: ruleWithMin,
            category: detectCouponCategory(promo.title || promo.name || ''),
            discountValue,
            discountType,
            minAmount,
            source: 'api_promotions'
          }));
        }
      }
    }
  } catch (e) {
    logger.debug(`[CouponFetcher] API source 2 indisponível: ${e.message}`);
  }

  return found;
}

/**
 * Raspa a página oficial de cupons (https://www.mercadolivre.com.br/cupons)
 * e a central de ofertas do Mercado Livre.
 */
async function fetchFromHtml() {
  const found = [];
  const cookieHeader = getAuthCookies();

  const headers = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
    'Accept-Language': 'pt-BR,pt;q=0.9'
  };

  if (cookieHeader) {
    headers['Cookie'] = cookieHeader;
  }

  const urls = [
    'https://www.mercadolivre.com.br/cupons',
    'https://www.mercadolivre.com.br/ofertas#nav-header'
  ];

  for (const url of urls) {
    try {
      const res = await axios.get(url, {
        headers,
        timeout: 10000,
        validateStatus: (status) => status >= 200 && status < 400
      });

      const html = res.data;
      if (!html || typeof html !== 'string') continue;
      const $ = cheerio.load(html);

      // ─── 1. Cards de Cupons (.coupon-card e variações) ───────────────────────
      $('.coupon-card, [class*="coupon-card"], [class*="poly-coupon"], [class*="coupon-item"]').each((_, el) => {
        const fullText = $(el).text().replace(/\s+/g, ' ').trim();
        if (!fullText) return;

        // Extrai código explícito
        let code = '';
        const explicitCodeEl = $(el).find('.coupon-card__code, [class*="coupon-code"], [class*="coupon__code"], [class*="coupon-pill"]');
        if (explicitCodeEl.length > 0) {
          code = explicitCodeEl.first().text().trim().replace(/[^A-Za-z0-9_-]/g, '').toUpperCase();
        } else {
          code = extractCouponCode(fullText) || '';
        }

        if (!code || !isValidRealCouponCode(code)) return;

        // Extrai desconto
        let discountRule = '';
        let discountValue = null;
        let discountType = 'unknown';

        const percentMatch = fullText.match(/(\d+)\s*%\s*(?:OFF|de desconto)/i);
        const fixedMatch = fullText.match(/R\$\s*([\d,.]+)\s*(?:OFF|de desconto)/i);

        if (percentMatch) {
          discountValue = parseInt(percentMatch[1], 10);
          discountType = 'percentage';
          discountRule = `${discountValue}% de desconto`;
        } else if (fixedMatch) {
          discountValue = parseFloat(fixedMatch[1].replace(/\./g, '').replace(',', '.'));
          discountType = 'fixed';
          discountRule = `R$ ${discountValue} OFF`;
        }

        // Extrai compra mínima
        let minAmount = 0;
        const minMatch = fullText.match(/(?:compra m[ií]nima|acima de|a partir de)\s*(?:de)?\s*R\$\s*([\d,.]+)/i);
        if (minMatch) {
          minAmount = parseFloat(minMatch[1].replace(/\./g, '').replace(',', '.'));
        }

        // Constrói regra descritiva completa (ex: "R$ 20 OFF acima de R$ 100")
        let fullRule = discountRule;
        if (discountRule && minAmount > 0) {
          fullRule = `${discountRule} acima de R$ ${minAmount}`;
        } else if (!fullRule && minAmount > 0) {
          fullRule = `Compra mínima de R$ ${minAmount}`;
        }

        // Título / descrição do escopo
        let title = '';
        const titleEl = $(el).find('h2, h3, p, span').first();
        if (titleEl.length > 0) {
          title = titleEl.text().replace(/\s+/g, ' ').trim();
        }
        if (!title) {
          title = fullRule || `Cupom ${code}`;
        }

        // Categoria / elegibilidade
        const category = detectCouponCategory(fullText);

        if (!found.some(c => c.code === code)) {
          found.push(createCouponObject({
            code,
            description: title,
            rule: fullRule || title,
            category,
            minAmount,
            discountValue,
            discountType,
            source: 'ml_cupons_page'
          }));
        }
      });

      // ─── 2. Pills e tags isoladas de cupom ──────────────────────────────────
      const pillSelectors = [
        '.coupon-card__code',
        '[class*="coupon-code"]',
        '[class*="coupon__code"]',
        '.poly-coupons__pill',
        '[class*="coupons__pill"]',
        '[class*="coupon-pill"]',
        '[data-testid*="coupon"]',
        '.ui-pdp-promotions-pill__text'
      ];

      for (const sel of pillSelectors) {
        $(sel).each((_, el) => {
          const text = $(el).text().replace(/\s+/g, ' ').trim();
          const codeMatch = text.match(/\b([A-Z0-9_-]{4,15})\b/g);
          if (codeMatch) {
            for (const c of codeMatch) {
              const cleanCode = c.trim().toUpperCase();
              if (isValidRealCouponCode(cleanCode) && !found.some(item => item.code === cleanCode)) {
                found.push(createCouponObject({
                  code: cleanCode,
                  description: `Cupom ${cleanCode}`,
                  rule: text !== cleanCode ? text : `Cupom ${cleanCode}`,
                  category: detectCouponCategory(text),
                  minAmount: 0,
                  source: 'html_pill'
                }));
              }
            }
          }
        });
      }

    } catch (e) {
      logger.debug(`[CouponFetcher] Scraping HTML falhou para ${url}: ${e.message}`);
    }
  }

  return found;
}

/**
 * Extrai cupons vigentes do Mercado Livre a partir de agregadores públicos confiáveis
 * (ex: Promobit __NEXT_DATA__), usado como fonte complementar quando /cupons exige login.
 */
function parsePromobitNextData(html) {
  const found = [];
  if (!html || typeof html !== 'string') return found;

  try {
    const $ = cheerio.load(html);
    const nextDataStr = $('#__NEXT_DATA__').text();
    if (!nextDataStr) return found;

    const data = JSON.parse(nextDataStr);
    const rawItems = [];
    const seenIds = new Set();

    const walk = (node) => {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) {
        for (const item of node) walk(item);
        return;
      }
      if (typeof node.couponCode === 'string' && node.couponCode.trim()) {
        const idKey = node.couponId || node.couponCode;
        if (!seenIds.has(idKey)) {
          seenIds.add(idKey);
          rawItems.push(node);
        }
        return;
      }
      for (const k of Object.keys(node)) {
        walk(node[k]);
      }
    };

    walk(data);
    const nowMs = Date.now();

    for (const item of rawItems) {
      if (item.storeSlug && item.storeSlug !== 'mercado-livre') continue;
      if (item.couponStatusName && item.couponStatusName !== 'APPROVED') continue;

      if (item.couponUntil) {
        const untilMs = Date.parse(item.couponUntil);
        if (!Number.isNaN(untilMs) && untilMs < nowMs) continue;
      }

      const code = String(item.couponCode).trim().toUpperCase();
      if (!isValidRealCouponCode(code)) continue;
      if (found.some(c => c.code === code)) continue;

      const discountText = String(item.couponDiscount || item.couponDiscountShort || item.couponDiscountValue || '').trim();
      const instructions = String(item.couponInstructions || '').trim();
      const title = String(item.couponTitle || '').trim();
      const combinedText = `${discountText} ${title} ${instructions}`;

      let discountValue = null;
      let discountType = 'unknown';
      const percentMatch = combinedText.match(/(\d+)\s*%/i);
      const fixedMatch = combinedText.match(/R\$\s*([\d,.]+)\s*(?:OFF|de desconto)/i);

      if (percentMatch) {
        discountValue = parseInt(percentMatch[1], 10);
        discountType = 'percentage';
      } else if (fixedMatch) {
        discountValue = parseFloat(fixedMatch[1].replace(/\./g, '').replace(',', '.'));
        discountType = 'fixed';
      }

      let minAmount = 0;
      const minMatch = combinedText.match(/(?:compra m[ií]nima|acima de|a partir de|m[ií]nimo de)\s*(?:de)?\s*R\$\s*([\d,.]+)/i);
      if (minMatch) {
        const parsedMin = parseFloat(minMatch[1].replace(/\./g, '').replace(',', '.'));
        if (Number.isFinite(parsedMin)) minAmount = parsedMin;
      }

      let rule = discountText || title || `Cupom ${code}`;
      if (minAmount > 0 && !/R\$\s*[\d,.]+/i.test(rule)) {
        rule = `${rule} acima de R$ ${minAmount}`;
      }

      const category = detectCouponCategory(`${title} ${instructions}`);

      found.push(createCouponObject({
        code,
        description: title || rule,
        rule,
        category,
        minAmount,
        discountValue,
        discountType,
        source: 'promobit_ml'
      }));
    }
  } catch (err) {
    logger.debug(`[CouponFetcher] Erro ao parsear cupons Promobit: ${err.message}`);
  }

  return found;
}

async function fetchFromPublicAggregators() {
  try {
    const res = await axios.get('https://www.promobit.com.br/cupons/loja/mercado-livre/', {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'pt-BR,pt;q=0.9'
      },
      timeout: 10000,
      validateStatus: (status) => status >= 200 && status < 400
    });

    return parsePromobitNextData(res.data);
  } catch (e) {
    logger.debug(`[CouponFetcher] Agregador público indisponível: ${e.message}`);
    return [];
  }
}

/**
 * Orquestra o ciclo de coleta diária de cupons:
 * 1. Dispara scrapers e APIs em paralelo.
 * 2. Salva e atualiza os cupons capturados no Banco de Dados.
 * 3. Alimenta o cache em memória para resposta instantânea.
 * 4. Fallback: Se a internet/ML falhar, carrega os cupons ativos já salvos no banco.
 * 
 * @param {boolean} forceRefresh - Força renovação imediata ignorando TTL do cache.
 * @returns {Promise<Array>} Lista de cupons ativos.
 */
async function fetchDailyCoupons(forceRefresh = false) {
  const now = Date.now();
  const cacheAge = now - cacheTimestamp;

  if (!forceRefresh && couponCache.length > 0 && cacheAge < CACHE_TTL_MS) {
    logger.debug(`[CouponFetcher] Retornando ${couponCache.length} cupons do cache (idade: ${Math.round(cacheAge / 60000)} min).`);
    return couponCache;
  }

  logger.info('🔄 [CouponFetcher] Buscando cupons vigentes no Mercado Livre...');

  try {
    // 0. Desativa preventivamente cupons expirados no banco
    try {
      await repository.deactivateExpiredCoupons(24);
    } catch (_) {}

    const [apiResults, htmlResults, aggregatorResults] = await Promise.allSettled([
      fetchFromApi(),
      fetchFromHtml(),
      fetchFromPublicAggregators()
    ]);

    const collected = [];
    if (apiResults.status === 'fulfilled' && Array.isArray(apiResults.value)) {
      collected.push(...apiResults.value);
    }
    if (htmlResults.status === 'fulfilled' && Array.isArray(htmlResults.value)) {
      collected.push(...htmlResults.value);
    }
    if (aggregatorResults.status === 'fulfilled' && Array.isArray(aggregatorResults.value)) {
      collected.push(...aggregatorResults.value);
    }

    // Deduplica por código
    const uniqueMap = new Map();
    for (const c of collected) {
      if (c && c.code && !uniqueMap.has(c.code)) {
        uniqueMap.set(c.code, c);
      }
    }

    const uniqueCoupons = Array.from(uniqueMap.values());

    // ─── Salva / atualiza no Banco de Dados ─────────────────────────────────
    if (uniqueCoupons.length > 0) {
      try {
        await repository.saveCouponsBatch(uniqueCoupons);
        logger.info(`✅ [CouponFetcher] ${uniqueCoupons.length} cupons capturados e persistidos no banco de dados.`);
      } catch (dbErr) {
        logger.warn(`⚠️ [CouponFetcher] Falha ao persistir cupons no banco: ${dbErr.message}`);
      }
    }

    // Carrega todos os cupons ativos diretamente do banco de dados
    let dbActiveCoupons = [];
    try {
      dbActiveCoupons = await repository.getActiveCoupons();
    } catch (dbReadErr) {
      logger.warn(`⚠️ [CouponFetcher] Falha ao ler cupons do banco: ${dbReadErr.message}`);
    }

    if (dbActiveCoupons && dbActiveCoupons.length > 0) {
      couponCache = dbActiveCoupons.map(createCouponObject);
      cacheTimestamp = now;
      logger.info(`🎯 [CouponFetcher] Cache atualizado com ${couponCache.length} cupons ativos do banco.`);
    } else if (uniqueCoupons.length > 0) {
      couponCache = uniqueCoupons;
      cacheTimestamp = now;
    } else {
      logger.info('[CouponFetcher] ℹ️ Nenhum cupom público encontrado nesta rodada.');
      couponCache = [];
      cacheTimestamp = now;
    }

    return couponCache;

  } catch (error) {
    logger.error(`❌ [CouponFetcher] Erro inesperado na captura de cupons: ${error.message}`);
    // Fallback: tenta recuperar do banco
    try {
      const fallbackCoupons = await repository.getActiveCoupons();
      if (fallbackCoupons && fallbackCoupons.length > 0) {
        couponCache = fallbackCoupons.map(createCouponObject);
        return couponCache;
      }
    } catch (e) {}

    return couponCache;
  }
}

/**
 * Retorna os cupons atualmente em cache (síncrono, sem fetch).
 */
function getCachedCoupons() {
  return couponCache;
}

// ──────────────────────────────────────────────────────────────────────────────
// BLOCO 2: LÓGICA DE ASSOCIAÇÃO DO MELHOR CUPOM AO PRODUTO
// ──────────────────────────────────────────────────────────────────────────────

/**
 * Avalia todos os cupons ativos no banco e seleciona o mais vantajoso ou o mais
 * geral para o produto especificado.
 * 
 * Regras:
 * 1. Preço do produto deve ser maior ou igual a compra mínima (min_amount) do cupom.
 * 2. Se o cupom tiver restrição de categoria, valida com as palavras-chave do título.
 * 3. Calcula a vantagem financeira real em R$ (desconto fixo ou percentual sobre o preço).
 * 4. Desempate: Maior economia > Cupom de categoria específica > Menor compra mínima.
 * 
 * @param {Object} product - Produto contendo { title, price, category, ... }
 * @returns {Promise<Object|null>} Cupom selecionado ou null.
 */
async function findBestCouponForProduct(product) {
  if (!product) return null;

  const price = typeof product.price === 'number' ? product.price : parseFloat(product.price) || 0;
  const title = (product.title || '').trim();
  const productCategory = detectProductCategory(title);

  // Busca cupons ativos: primeiro do banco, fallback para cache
  let activeList = [];
  try {
    const fromDb = await repository.getActiveCoupons();
    if (fromDb && fromDb.length > 0) {
      activeList = fromDb.map(createCouponObject);
    }
  } catch (e) {
    logger.debug('[CouponFetcher] Erro ao buscar cupons ativos do banco: ' + e.message);
  }

  if (activeList.length === 0) {
    activeList = couponCache;
  }

  if (!activeList || activeList.length === 0) {
    return null;
  }

  // 1. Filtragem por elegibilidade
  const eligibleCoupons = activeList.filter(c => {
    if (!c.code || !isValidRealCouponCode(c.code)) return false;

    // Regra de valor mínimo de compra
    const min = c.minAmount || c.min_amount || 0;
    if (min > 0 && price > 0 && price < min) {
      return false;
    }

    // Regra de categoria / elegibilidade
    // Rejeita cupons de lista fechada ("em selecionados") na associação automática para evitar erro no checkout
    if (c.category === 'selecionados') {
      return false;
    }

    if (c.category && c.category !== 'geral') {
      // Se o cupom for restrito a uma categoria e identificamos a categoria do produto
      if (productCategory && c.category !== productCategory) {
        // Exceção de compatibilidade: Eletrodomésticos e Casa frequentemente compartilham campanhas
        const isHomeEletroCross = (c.category === 'casa' && productCategory === 'eletro') || (c.category === 'eletro' && productCategory === 'casa');
        if (!isHomeEletroCross) {
          return false;
        }
      } else if (!productCategory) {
        // Produto sem categoria clara: não arrisca associar cupom estritamente restrito
        return false;
      }
    }

    return true;
  });

  if (eligibleCoupons.length === 0) {
    return null;
  }

  // 2. Cálculo da vantagem financeira de cada cupom para ordenação
  const scoredCoupons = eligibleCoupons.map(c => {
    let savings = 0;
    const val = c.discountValue !== undefined ? c.discountValue : c.discount_value;
    const type = c.discountType || c.discount_type;

    if (type === 'percentage' && val && price > 0) {
      savings = price * (val / 100);
    } else if (type === 'fixed' && val) {
      savings = val;
    } else if (c.rule) {
      const pMatch = c.rule.match(/(\d+)\s*%/);
      const fMatch = c.rule.match(/R\$\s*([\d,.]+)/i);
      if (pMatch && price > 0) {
        savings = price * (parseInt(pMatch[1], 10) / 100);
      } else if (fMatch) {
        savings = parseFloat(fMatch[1].replace(/\./g, '').replace(',', '.'));
      }
    }

    const isCategorySpecific = (c.category && productCategory && (
      c.category === productCategory ||
      (c.category === 'casa' && productCategory === 'eletro') ||
      (c.category === 'eletro' && productCategory === 'casa')
    )) ? 1 : 0;
    const minAmount = c.minAmount || c.min_amount || 0;

    return {
      coupon: c,
      savings,
      isCategorySpecific,
      minAmount
    };
  });

  // Ordena pelo melhor benefício:
  // 1) Cupom da categoria específica do produto tem prioridade sobre cupom genérico
  // 2) Maior economia em R$
  // 3) Menor valor de compra mínima
  scoredCoupons.sort((a, b) => {
    if (b.isCategorySpecific !== a.isCategorySpecific) {
      return b.isCategorySpecific - a.isCategorySpecific;
    }
    if (b.savings !== a.savings) {
      return b.savings - a.savings;
    }
    return a.minAmount - b.minAmount;
  });

  const best = scoredCoupons[0].coupon;
  return createCouponObject(best);
}

/**
 * Retorna o Cupom Ativo do Dia configurado manualmente pelo usuário.
 */
async function getActiveDailyCoupon() {
  const today = getTodayDateStr();

  if (inMemoryActiveCoupon) {
    if (BLOCKED_COUPON_CODES.has(inMemoryActiveCoupon) || inMemoryActiveCouponDate !== today) {
      inMemoryActiveCoupon = null;
      inMemoryActiveCouponDate = null;
    } else {
      return inMemoryActiveCoupon;
    }
  }

  if (process.env.NODE_ENV !== 'test') {
    try {
      const raw = await repository.getSetting('active_daily_coupon');
      if (raw && raw.trim()) {
        const parts = raw.trim().split('|');
        let codeCandidate = null;
        if (parts.length === 2 && parts[0] === today) {
          codeCandidate = parts[1].toUpperCase();
        } else if (parts.length === 1 && parts[0]) {
          codeCandidate = parts[0].toUpperCase();
        }

        if (codeCandidate && !BLOCKED_COUPON_CODES.has(codeCandidate)) {
          inMemoryActiveCoupon = codeCandidate;
          inMemoryActiveCouponDate = today;
          return inMemoryActiveCoupon;
        } else if (codeCandidate && BLOCKED_COUPON_CODES.has(codeCandidate)) {
          await repository.setSetting('active_daily_coupon', '');
          inMemoryActiveCoupon = null;
          inMemoryActiveCouponDate = null;
        }
      }
    } catch (e) {
      logger.debug('[CouponFetcher] Erro ao ler active_daily_coupon do banco: ' + e.message);
    }
  }

  const envCoupon = process.env.ML_DAILY_COUPON || env.mlDailyCoupon;
  if (envCoupon && envCoupon.trim()) {
    const cleanEnv = envCoupon.trim().toUpperCase();
    if (!BLOCKED_COUPON_CODES.has(cleanEnv)) {
      inMemoryActiveCoupon = cleanEnv;
      inMemoryActiveCouponDate = today;
      return inMemoryActiveCoupon;
    }
  }

  return null;
}

/**
 * Define manualmente o Cupom Ativo do Dia (salva em memória e no banco).
 */
async function setActiveDailyCoupon(code) {
  const clean = code ? String(code).trim().toUpperCase() : null;
  const today = getTodayDateStr();

  if (clean && BLOCKED_COUPON_CODES.has(clean)) {
    logger.warn(`[CouponFetcher] ⚠️ Tentativa de ativar cupom bloqueado (${clean}).`);
    inMemoryActiveCoupon = null;
    inMemoryActiveCouponDate = null;
    if (process.env.NODE_ENV !== 'test') {
      try {
        await repository.setSetting('active_daily_coupon', '');
      } catch (e) {}
    }
    return false;
  }

  inMemoryActiveCoupon = clean;
  inMemoryActiveCouponDate = clean ? today : null;

  if (process.env.NODE_ENV !== 'test') {
    try {
      if (clean) {
        await repository.setSetting('active_daily_coupon', `${today}|${clean}`);
        logger.info(`[CouponFetcher] 🎯 Cupom diário ativo definido: ${clean} (válido para ${today})`);
      } else {
        await repository.setSetting('active_daily_coupon', '');
        logger.info('[CouponFetcher] ℹ️ Cupom diário manual desativado (modo automático)');
      }
      return true;
    } catch (e) {
      logger.error('[CouponFetcher] Erro ao persistir active_daily_coupon: ' + e.message);
      return false;
    }
  }
  return true;
}

/**
 * Extrai um código de cupom limpo a partir de qualquer string promocional.
 */
function extractCouponCode(input) {
  if (!input || typeof input !== 'string') return null;

  // 1. Caso a string inteira já seja um código limpo (ex: "CASA15", "PROMO50")
  const trimmed = input.trim().replace(/^[*_`"'“”‘’]+|[*_`"'“”‘’]+$/g, '');
  if (/^[A-Z0-9_-]{3,25}$/i.test(trimmed) && isValidRealCouponCode(trimmed)) {
    return trimmed.toUpperCase();
  }

  // 2. Procura com prefixos explícitos de cupom (suporta markdown *, _, emojis 🎟️, 🏷️)
  const prefixRegex = /(?:cupom|use\s+o\s+cupom|c[oó]digo|c[oó]d\.?|🎟️|🏷️)\s*[:=-]?\s*[*_`"'“”‘’]?\s*([A-Za-z0-9_-]{3,25})\b/gi;
  let match;
  while ((match = prefixRegex.exec(input)) !== null) {
    const candidate = match[1].trim().replace(/^[*_`"'“”‘’]+|[*_`"'“”‘’]+$/g, '').toUpperCase();
    if (isValidRealCouponCode(candidate)) {
      return candidate;
    }
  }

  // 3. Fallback: Procura por tokens alfanuméricos que CONTENHAM DÍGITOS (ex: "Use CASA15 para economizar")
  // Importante: Exige ao menos um dígito para evitar que palavras em português da frase (ex: "Brasil", "Mesa") sejam tratadas como cupom
  const tokens = input.split(/[\s,.:;!?"'“”‘’()\[\]{}–—\-/%]+/);
  for (const token of tokens) {
    const cleanToken = token.trim().replace(/^[*_`"'“”‘’]+|[*_`"'“”‘’]+$/g, '').toUpperCase();
    if (/\d/.test(cleanToken) && isValidRealCouponCode(cleanToken)) {
      return cleanToken;
    }
  }

  return null;
}

/**
 * Resolve o cupom mais apropriado para o produto (fluxo de postagem).
 * Prioridade (modo seguro — evita cupons que não se aplicam ao produto):
 * 1. Cupom diário ativo configurado manualmente pelo usuário no painel (respeitando compra mínima).
 * 2. Cupom próprio do anúncio do Mercado Livre (100% verificado para o item).
 * 3. Associação automática por categoria/agregador apenas se AUTO_ATTACH_GENERIC_COUPONS=true.
 *
 * @param {Object} product
 * @returns {Promise<Object|null>} Objeto com { code, rule, description } ou null.
 */
async function resolveCouponForProduct(product) {
  try {
    const price = product && product.price !== undefined
      ? (typeof product.price === 'number' ? product.price : parseFloat(product.price) || 0)
      : 0;

    // 1. Verifica se há cupom ativo manual configurado para hoje no painel
    const activeDailyCode = await getActiveDailyCoupon();
    if (activeDailyCode) {
      let rule = '';
      let description = '';
      let minAmount = 0;
      try {
        const found = await repository.getCouponByCode(activeDailyCode);
        if (found) {
          rule = found.rule || found.description || '';
          description = found.description || '';
          minAmount = Number(found.min_amount) || 0;
        }
      } catch (e) {}

      // Não aplica o cupom manual se o produto não atingir a compra mínima cadastrada
      if (minAmount > 0 && price > 0 && price < minAmount) {
        return null;
      }

      return createCouponObject({
        code: activeDailyCode,
        rule,
        description,
        minAmount,
        source: 'manual_active'
      });
    }

    // 2. Se o próprio anúncio do Mercado Livre já veio com cupom real (100% aplicável ao item)
    if (product && product.coupon) {
      const rawCoupon = typeof product.coupon === 'object' ? product.coupon.code : product.coupon;
      const extracted = extractCouponCode(rawCoupon);
      if (extracted && isValidRealCouponCode(extracted)) {
        let rule = (typeof product.coupon === 'object' && product.coupon.rule) ? product.coupon.rule : '';
        let description = (typeof product.coupon === 'object' && product.coupon.description) ? product.coupon.description : '';
        let isExpired = false;
        try {
          const found = await repository.getCouponByCode(extracted);
          if (found) {
            if (found.is_active === 0) {
              isExpired = true;
            }
            rule = rule || found.rule || '';
            description = description || found.description || '';
          }
        } catch (e) {}

        if (!isExpired) {
          return createCouponObject({
            code: extracted,
            rule,
            description,
            source: 'product_announcement'
          });
        }
      }
    }

    // 3. Por padrão, NÃO anexa cupons genéricos de agregadores a produtos arbitrários,
    // pois campanhas do ML costumam restringir cupons a listas fechadas de anúncios.
    const allowGenericAutoAttach = String(process.env.AUTO_ATTACH_GENERIC_COUPONS || '').trim().toLowerCase() === 'true';
    if (allowGenericAutoAttach) {
      const best = await findBestCouponForProduct(product);
      if (best) {
        return best;
      }
    }

    return null;
  } catch (error) {
    logger.warn(`⚠️ [CouponFetcher] Erro ao resolver cupom para produto: ${error.message}`);
    return null;
  }
}

/**
 * Helper de compatibilidade: retorna o código do melhor cupom em string.
 */
function getBestCouponForMessage(product = null) {
  if (couponCache.length === 0) return null;
  const best = couponCache.find(c => isValidRealCouponCode(c.code));
  return best ? best.code : null;
}

/**
 * Retorna metadados do cache para exibição no dashboard.
 */
function getCacheInfo() {
  if (cacheTimestamp === 0) return { age: null, count: 0, lastUpdate: null };
  const ageMs = Date.now() - cacheTimestamp;
  const ageMin = Math.round(ageMs / 60000);
  return {
    count: couponCache.length,
    ageMinutes: ageMin,
    lastUpdate: new Date(cacheTimestamp).toISOString(),
    isStale: ageMs >= CACHE_TTL_MS
  };
}

module.exports = {
  fetchDailyCoupons,
  getCachedCoupons,
  getBestCouponForMessage,
  getActiveDailyCoupon,
  setActiveDailyCoupon,
  resolveCouponForProduct,
  findBestCouponForProduct,
  extractCouponCode,
  isValidRealCouponCode,
  createCouponObject,
  parsePromobitNextData,
  getCacheInfo
};
