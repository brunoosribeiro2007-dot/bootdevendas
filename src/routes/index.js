const express = require('express');
const router = express.Router();
const repository = require('../database/repository');
const logger = require('../config/logger');
const { captureTask } = require('../jobs/capture.job');
const { publishTask } = require('../jobs/publisher.job');
const cookieRefreshJob = require('../jobs/cookieRefresh.job');
const { getCookieStatus } = require('../services/cookieRefresh.service');
const couponFetcher = require('../services/couponFetcher.service');
const whatsappPublisher = require('../publishers/whatsapp.publisher');
const promoParser = require('../services/promoParser.service');
const whatsappSender = require('../services/whatsappSender.service');

const VALID_QUEUE_STATUSES = new Set(['pending', 'approved', 'sending', 'published', 'rejected']);

// Listar fila com validação de status e paginação limitada
router.get('/queue', async (req, res) => {
  try {
    const rawStatus = req.query.status ? String(req.query.status).trim() : 'approved';
    const status = VALID_QUEUE_STATUSES.has(rawStatus) ? rawStatus : 'approved';
    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit, 10) || 100));
    const offset = Math.max(0, parseInt(req.query.offset, 10) || 0);

    const items = await repository.getQueue(status, limit, offset);
    return res.json(items);
  } catch (err) {
    logger.error('Erro ao listar fila:', err);
    return res.status(500).json({ error: 'Erro ao consultar fila de publicações.' });
  }
});

// Forçar Captura Manual
router.get('/capture/force', async (req, res) => {
  try {
    logger.info('Solicitação de captura manual recebida via API.');
    captureTask().catch(err => logger.error('Erro na captura manual:', err));
    return res.json({ message: 'Captura iniciada em background. Verifique se novos itens aparecem em /api/queue?status=approved' });
  } catch (err) {
    logger.error('Erro ao iniciar captura manual:', err);
    return res.status(500).json({ error: 'Erro ao iniciar captura.' });
  }
});

// Forçar Publicação Manual
router.get('/publish/force', async (req, res) => {
  try {
    logger.info('Solicitação de publicação manual recebida via API.');
    publishTask(true).catch(err => logger.error('Erro na publicação manual:', err));
    return res.json({ message: 'Tentativa de publicação iniciada para todos os destinos configurados. Acompanhe os logs!' });
  } catch (err) {
    logger.error('Erro ao iniciar publicação manual:', err);
    return res.status(500).json({ error: 'Erro ao iniciar publicação.' });
  }
});

// Forçar Envio Manual das Mensagens de Convite
router.get('/invite/force', async (req, res) => {
  try {
    logger.info('Solicitação de envio manual de convite recebida via API.');
    const { sendInviteTask } = require('../jobs/invite.job');
    sendInviteTask(true)
      .then(result => logger.info('Resultado do envio manual de convite:', result))
      .catch(err => logger.error('Erro no envio manual de convite:', err));
    return res.json({ message: 'Disparo de mensagens de convite iniciado em background. Acompanhe os logs!' });
  } catch (err) {
    logger.error('Erro ao iniciar disparo de convite:', err);
    return res.status(500).json({ error: 'Erro ao iniciar disparo de convite.' });
  }
});

// Testar Scraper
router.get('/search/test', async (req, res) => {
  const q = String(req.query.q || 'Xiaomi').trim().slice(0, 100);
  const mlService = require('../services/mercadoLivre.service');
  logger.info(`Teste de busca manual solicitado para: ${q}`);
  try {
    const products = await mlService.searchProducts(q);
    return res.json({
      query: q,
      count: products.length,
      products: products.map(p => ({
        id: p.id,
        title: p.title,
        price: p.price,
        link: p.link,
        hasImage: Boolean(p.imageUrl)
      }))
    });
  } catch (err) {
    logger.error('Erro no teste de busca manual:', err);
    return res.status(500).json({ error: 'Erro ao testar busca no Mercado Livre.' });
  }
});

// Desconectar e Resetar Sessão do WhatsApp
router.post('/whatsapp/disconnect', async (req, res) => {
  logger.info('Solicitação de reset/desconexão da sessão do WhatsApp recebida.');
  try {
    await whatsappPublisher.disconnectAndResetSession();
    return res.json({ success: true, message: 'Sessão do WhatsApp limpa com sucesso. Um novo QR Code está sendo gerado.' });
  } catch (err) {
    logger.error('Erro ao desconectar WhatsApp:', err);
    return res.status(500).json({ error: 'Erro ao desconectar sessão do WhatsApp.' });
  }
});

// Limpar Banco de Dados Total (POST evita disparo acidental/CSRF por prefetch/GET)
router.post('/database/clear', async (req, res) => {
  logger.info('Solicitação de limpeza total do banco recebida.');
  try {
    await repository.clearQueue();
    return res.json({ success: true, message: 'Banco de dados e fila limpos com sucesso! O bot agora buscará apenas os novos nichos.' });
  } catch (err) {
    logger.error('Erro ao limpar banco via API:', err);
    return res.status(500).json({ error: 'Erro ao limpar banco de dados.' });
  }
});

// Cupons do dia
router.get('/coupons/daily', async (req, res) => {
  try {
    let coupons = await couponFetcher.fetchDailyCoupons();
    if (!coupons || coupons.length === 0) {
      coupons = await repository.getActiveCoupons();
    }
    const cacheInfo = couponFetcher.getCacheInfo();
    const activeCoupon = await couponFetcher.getActiveDailyCoupon();
    const normalized = (coupons || []).map(c => ({
      code: c.code,
      rule: c.rule || c.discount || c.description || '',
      discount: c.rule || c.discount || (c.discountValue ? `${c.discountValue}%` : ''),
      description: c.description || c.rule || '',
      minAmount: c.minAmount !== undefined ? c.minAmount : (c.min_amount || 0),
      source: c.source || 'ml_cupons_page'
    }));
    return res.json({ coupons: normalized, cacheInfo, activeCoupon });
  } catch (err) {
    logger.error('Erro ao buscar cupons diários:', err);
    return res.status(500).json({ error: 'Erro ao buscar cupons diários.' });
  }
});

// Cadastrar ou atualizar cupom manualmente no banco de dados
router.post('/coupons', async (req, res) => {
  try {
    const { code, description, rule, category, minAmount, discountValue, discountType } = req.body || {};
    if (!code || typeof code !== 'string' || !code.trim()) {
      return res.status(400).json({ error: 'O campo "code" é obrigatório.' });
    }

    const cleanCode = code.trim().toUpperCase();
    if (!couponFetcher.isValidRealCouponCode(cleanCode)) {
      return res.status(400).json({ error: 'Código de cupom inválido ou bloqueado.' });
    }

    const parsedMinAmount = minAmount !== undefined ? parseFloat(minAmount) : 0;
    const parsedDiscountValue = discountValue !== undefined ? parseFloat(discountValue) : null;

    await repository.saveCoupon({
      code: cleanCode,
      description: description ? String(description).slice(0, 200) : `Cupom ${cleanCode}`,
      rule: rule ? String(rule).slice(0, 200) : (description ? String(description).slice(0, 200) : ''),
      category: category ? String(category).slice(0, 60) : null,
      minAmount: Number.isFinite(parsedMinAmount) ? parsedMinAmount : 0,
      discountValue: Number.isFinite(parsedDiscountValue) ? parsedDiscountValue : null,
      discountType: discountType ? String(discountType).slice(0, 30) : 'unknown',
      source: 'manual_api',
      isActive: 1
    });

    await couponFetcher.fetchDailyCoupons(true);
    return res.json({ success: true, message: `Cupom ${cleanCode} salvo com sucesso no banco de dados!` });
  } catch (err) {
    logger.error('Erro ao cadastrar cupom via API:', err);
    return res.status(500).json({ error: 'Erro ao salvar cupom.' });
  }
});

// Força atualização imediata do cache e banco de cupons do dia
router.get('/coupons/daily/refresh', async (req, res) => {
  try {
    logger.info('[API] Refresh manual de cupons do dia solicitado.');
    const updated = await couponFetcher.fetchDailyCoupons(true);
    return res.json({ success: true, count: (updated || []).length, message: 'Cupons atualizados com sucesso!' });
  } catch (err) {
    logger.error('Erro ao iniciar refresh de cupons:', err);
    return res.status(500).json({ error: 'Erro ao atualizar cupons.' });
  }
});

// Obter cupom ativo atual
router.get('/coupons/active', async (req, res) => {
  try {
    const active = await couponFetcher.getActiveDailyCoupon();
    return res.json({ activeCoupon: active });
  } catch (err) {
    logger.error('Erro ao obter cupom ativo:', err);
    return res.status(500).json({ error: 'Erro ao consultar cupom ativo.' });
  }
});

// Definir manualmente o cupom ativo do dia (ou limpar para modo automático)
router.post('/coupons/active', async (req, res) => {
  try {
    const { coupon } = req.body || {};
    if (coupon && typeof coupon === 'string' && coupon.trim()) {
      const cleanCode = coupon.trim().toUpperCase();
      if (!couponFetcher.isValidRealCouponCode(cleanCode)) {
        return res.status(400).json({ error: 'Código de cupom inválido ou bloqueado.' });
      }
      await repository.saveCoupon({
        code: cleanCode,
        description: `Cupom ${cleanCode}`,
        rule: 'Cupom ativado pelo painel',
        minAmount: 0,
        source: 'dashboard_manual',
        isActive: 1
      }).catch(() => {});
    }
    await couponFetcher.setActiveDailyCoupon(coupon || null);
    const active = await couponFetcher.getActiveDailyCoupon();
    return res.json({
      success: true,
      activeCoupon: active,
      message: active ? `Cupom ${active} ativado com sucesso!` : 'Modo automático reativado!'
    });
  } catch (err) {
    logger.error('Erro ao definir cupom ativo:', err);
    return res.status(500).json({ error: 'Erro ao configurar cupom ativo.' });
  }
});

// Testar associação de cupom para um produto
router.get('/coupons/match', async (req, res) => {
  try {
    const { price, title } = req.query;
    if (!title && !price) {
      return res.status(400).json({ error: 'Forneça ao menos "title" ou "price" na query string.' });
    }
    const parsedPrice = price ? parseFloat(price) : 100;
    const safePrice = Number.isFinite(parsedPrice) ? parsedPrice : 100;
    const matched = await couponFetcher.findBestCouponForProduct({
      title: title ? String(title).slice(0, 200) : 'Produto Teste',
      price: safePrice
    });
    return res.json({
      product: { title: title ? String(title).slice(0, 200) : 'Produto Teste', price: safePrice },
      matchedCoupon: matched
    });
  } catch (err) {
    logger.error('Erro ao testar match de cupom:', err);
    return res.status(500).json({ error: 'Erro ao testar match de cupom.' });
  }
});

// Extrair e raspar promoção a partir de texto bruto ou URL
router.post('/promo/parse', async (req, res) => {
  try {
    const { text, url } = req.body || {};
    if (!text && !url) {
      return res.status(400).json({ error: 'Informe "text" ou "url" no corpo da requisição.' });
    }
    if (text) {
      const result = await promoParser.parsePromotion(String(text));
      return res.json(result);
    }
    const cleanUrl = await promoParser.unshortenUrl(String(url));
    const product = await promoParser.scrapeProductData(cleanUrl);
    return res.json({ found: true, cleanUrl, product });
  } catch (err) {
    logger.error('[API /promo/parse] Erro:', err);
    return res.status(500).json({ error: 'Erro ao extrair promoção.' });
  }
});

// Gerar pré-visualização completa
router.post('/promo/preview', async (req, res) => {
  try {
    const preview = await whatsappSender.previewPromotion(req.body || {});
    return res.json(preview);
  } catch (err) {
    logger.error('[API /promo/preview] Erro:', err);
    return res.status(400).json({ error: err.message || 'Erro ao gerar pré-visualização.' });
  }
});

// Processar e publicar imediatamente
router.post('/promo/publish', async (req, res) => {
  try {
    const { targetChatId, ...input } = req.body || {};
    const result = await whatsappSender.sendPromotion(input, targetChatId);
    return res.json(result);
  } catch (err) {
    logger.error('[API /promo/publish] Erro:', err);
    return res.status(500).json({ error: 'Erro ao publicar promoção.' });
  }
});

// Listar canais do WhatsApp
router.get('/whatsapp/channels', async (req, res) => {
  try {
    const channels = await whatsappPublisher.getSubscribedChannels();
    const currentDest = await whatsappPublisher.getDestinationInfo();
    return res.json({ success: true, currentDestination: currentDest, channels });
  } catch (err) {
    logger.error('[API /whatsapp/channels] Erro:', err);
    return res.status(500).json({ error: 'Erro ao listar canais do WhatsApp.' });
  }
});

// Listar grupos/comunidades do WhatsApp
router.get('/whatsapp/groups', async (req, res) => {
  try {
    const groups = await whatsappPublisher.getParticipatingGroups(true);
    const list = Object.values(groups || {}).map(g => ({
      id: g.id,
      subject: g.subject,
      isCommunity: Boolean(g.isCommunity),
      isAnnounce: Boolean(g.announce || g.isCommunityAnnounce),
      participantsCount: g.participants?.length || 0
    }));
    const currentDest = await whatsappPublisher.getDestinationInfo();
    return res.json({ success: true, count: list.length, currentDestination: currentDest, groups: list });
  } catch (err) {
    logger.error('[API /whatsapp/groups] Erro:', err);
    return res.status(500).json({ error: 'Erro ao listar grupos do WhatsApp.' });
  }
});

// Testar envio de mensagem para todos os destinos configurados
router.post('/whatsapp/test', async (req, res) => {
  const { target, message } = req.body || {};
  try {
    if (!whatsappPublisher.isReady || !whatsappPublisher.sock) {
      return res.status(400).json({
        success: false,
        error: 'WhatsApp não está conectado. Escaneie o QR Code no dashboard primeiro.'
      });
    }
    const testText = message ? String(message).slice(0, 1000) : '🚀 *OfertaLar Bot:* Teste de envio disparado com sucesso para o Canal e Grupo do WhatsApp!';
    const sent = await whatsappPublisher.sendTextMessage(testText, target || null);
    const dest = await whatsappPublisher.getDestinationInfo();
    if (sent) {
      return res.json({ success: true, message: 'Mensagem de teste enviada com sucesso para os destinos configurados!', destination: dest });
    }
    let availableGroups = [];
    try {
      const grps = await whatsappPublisher.getParticipatingGroups();
      availableGroups = Object.values(grps || {}).map(g => g.subject);
    } catch (_) {}
    return res.status(500).json({
      success: false,
      error: 'Falha ao enviar mensagem de teste. Verifique se o nome do grupo está correto ou se o bot é administrador do grupo/comunidade.',
      destination: dest,
      availableGroups
    });
  } catch (err) {
    logger.error('[API /whatsapp/test] Erro:', err);
    return res.status(500).json({ error: 'Erro ao enviar mensagem de teste.' });
  }
});

// Atualizar Cookies do Mercado Livre (para geração de links meli.la)
router.post('/cookies', async (req, res) => {
  const { cookies } = req.body || {};
  if (!cookies || typeof cookies !== 'string' || !cookies.trim()) {
    return res.status(400).json({ error: 'Envie { "cookies": "sua string de cookies aqui" }' });
  }
  const env = require('../config/env');
  const cleanCookies = cookies.replace(/[^\x20-\x7E]/g, '').trim();
  env.mlCookieString = cleanCookies;
  try {
    await repository.setSetting('ML_COOKIE_STRING', cleanCookies);
  } catch (e) {
    logger.warn('Falha ao persistir cookies no banco:', e.message);
  }
  logger.info('✅ Cookies do Mercado Livre atualizados com sucesso via API!');
  return res.json({ success: true, message: 'Cookies atualizados com sucesso! A geração de links meli.la agora está ativa.' });
});

router.get('/cookies', async (req, res) => {
  const env = require('../config/env');
  const hasCookies = Boolean(env.mlCookieString);
  res.send(`<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8"/>
  <meta name="viewport" content="width=device-width, initial-scale=1.0"/>
  <title>Cookies Mercado Livre · Affiliate Engine</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; max-width: 640px; margin: 40px auto; padding: 20px; background: #0b0d12; color: #f1f4f8; line-height: 1.5; }
    .card { background: #12161f; border: 1px solid rgba(255,255,255,0.08); border-radius: 14px; padding: 24px; }
    h2 { margin-top: 0; font-size: 1.2rem; }
    .status { padding: 10px 14px; border-radius: 8px; font-weight: 600; margin-bottom: 18px; font-size: 0.9rem; }
    .status-active { background: rgba(54,179,126,0.12); color: #7cd9af; border: 1px solid rgba(54,179,126,0.3); }
    .status-inactive { background: rgba(217,92,92,0.12); color: #f3a1a1; border: 1px solid rgba(217,92,92,0.3); }
    textarea { width: 100%; box-sizing: border-box; background: #090b10; color: #f1f4f8; border: 1px solid rgba(255,255,255,0.1); border-radius: 8px; padding: 12px; font-family: monospace; font-size: 13px; }
    .actions { display: flex; gap: 10px; margin-top: 14px; align-items: center; }
    button { background: #36b37e; color: #07140e; border: none; padding: 10px 18px; border-radius: 8px; font-size: 0.9rem; font-weight: 600; cursor: pointer; }
    a { color: #98a3b3; text-decoration: none; font-size: 0.9rem; }
    #cookieFeedback { margin-top: 12px; font-size: 0.85rem; }
  </style>
</head>
<body>
  <div class="card">
    <h2>Sessão de cookies do Mercado Livre (meli.la)</h2>
    <div class="status ${hasCookies ? 'status-active' : 'status-inactive'}">
      Status: ${hasCookies ? 'Cookies configurados no sistema' : 'Nenhum cookie ativo (links meli.la ficarão bloqueados)'}
    </div>
    <p>Cole abaixo o cabeçalho <code>cookie</code> da sua conta logada no portal de afiliados do Mercado Livre:</p>
    <form id="cookieForm">
      <textarea id="cookies" rows="6" placeholder="Ex: cp=...; ssid=...; _csrf=...;"></textarea>
      <div class="actions">
        <button type="submit">Salvar cookies e ativar meli.la</button>
        <a href="/qr">Voltar ao painel</a>
      </div>
      <div id="cookieFeedback" role="status"></div>
    </form>
  </div>
  <script>
    document.getElementById('cookieForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const feedback = document.getElementById('cookieFeedback');
      const val = document.getElementById('cookies').value.trim();
      if (!val) {
        feedback.textContent = 'Cole a string de cookies antes de salvar.';
        feedback.style.color = '#f3a1a1';
        return;
      }
      try {
        const res = await fetch('/api/cookies', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
          body: JSON.stringify({ cookies: val })
        });
        const data = await res.json();
        feedback.textContent = data.message || data.error || 'Atualizado.';
        feedback.style.color = res.ok ? '#7cd9af' : '#f3a1a1';
        if (res.ok) setTimeout(() => location.reload(), 1000);
      } catch (err) {
        feedback.textContent = 'Erro ao salvar cookies: ' + err.message;
        feedback.style.color = '#f3a1a1';
      }
    });
  </script>
</body>
</html>`);
});

// ──────────────────────────────────────────────────────────────────────────────
// ENDPOINTS DE GESTÃO DE COOKIES ML AUTOMATIZADOS
// ──────────────────────────────────────────────────────────────────────────────

// Obter status detalhado dos cookies e job de renovação
router.get('/cookies/status', async (req, res) => {
  try {
    const status = getCookieStatus();
    const jobStatus = cookieRefreshJob.getJobStatus();

    return res.json({
      success: true,
      cookies: {
        path: status.path,
        valid: status.valid,
        exists: status.exists,
        timeUntilExpiry: status.timeUntilExpiry,
        needsRefresh: status.needsRefresh,
        criticalCookies: status.criticalCookies
      },
      autoRefreshJob: {
        active: jobStatus.active,
        intervalHours: jobStatus.intervalHours,
        nextRefresh: jobStatus.nextRefresh
      }
    });
  } catch (err) {
    logger.error('Erro ao obter status de cookies:', err);
    return res.status(500).json({ error: 'Erro ao consultar status de cookies.' });
  }
});

// Forçar renovação automática de cookies (requer login admin)
router.post('/cookies/refresh', async (req, res) => {
  try {
    logger.info('Solicitação de renovação forçada de cookies recebida.');

    const result = await cookieRefreshJob.forceRefresh();

    if (result.success) {
      return res.json({
        success: true,
        message: result.message,
        cookies: getCookieStatus()
      });
    } else {
      return res.status(400).json({
        success: false,
        message: result.message
      });
    }
  } catch (err) {
    logger.error('Erro na renovação forçada de cookies:', err);
    return res.status(500).json({ error: 'Erro interno ao renovar cookies.' });
  }
});

// Iniciar ou reconfigurar job de renovação automática
router.post('/cookies/auto-refresh', async (req, res) => {
  try {
    const { enabled, intervalHours } = req.body || {};

    const config = {
      enabled: enabled !== undefined ? enabled : true,
      cronExpression: intervalHours ? `0 */${intervalHours} * * * *` : undefined
    };

    if (config.enabled) {
      cookieRefreshJob.startCookieRefreshJob({
        enabled: config.enabled,
        cronExpression: config.cronExpression
      });
      logger.info(`Job de renovação automática de cookies ${config.enabled ? 'ativado' : 'desativado'}`);
    } else {
      cookieRefreshJob.stopCookieRefreshJob();
      logger.info('Job de renovação automática de cookies desativado');
    }

    return res.json({
      success: true,
      message: `Job de renovação automática ${config.enabled ? 'ativado' : 'desativado'}`,
      jobStatus: cookieRefreshJob.getJobStatus()
    });
  } catch (err) {
    logger.error('Erro ao configurar auto-refresh:', err);
    return res.status(500).json({ error: 'Erro ao configurar renovação automática.' });
  }
});

module.exports = router;
