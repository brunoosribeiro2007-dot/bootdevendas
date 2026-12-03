/**
 * ==============================================================================
 * AFFILIATE CONVERTER SERVICE - CONVERSOR DE LINKS DE AFILIADO DO MERCADO LIVRE
 * ==============================================================================
 * Delega ao FormatterService oficial para exigir exclusivamente links meli.la.
 * Links crus com ?matt_tool= não garantem comissão e são bloqueados.
 * ==============================================================================
 */

const formatterService = require('./formatter.service');
const logger = require('../config/logger');

class AffiliateConverterService {
  /**
   * Mantido por compatibilidade; lê as fontes de cookies via FormatterService.
   */
  getCookieHeader() {
    const sources = formatterService.getCookieSources();
    return sources.length > 0 ? sources[0] : null;
  }

  /**
   * Converte URL do produto para link oficial encurtado meli.la.
   * Retorna null caso não seja possível gerar meli.la (sem fallback sem comissão).
   */
  async convertToAffiliateLink(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') return '';

    if (formatterService.isMeliLaUrl(rawUrl)) {
      return formatterService.normalizeMercadoLivreUrl(rawUrl);
    }

    const cleanUrl = formatterService.normalizeMercadoLivreUrl(rawUrl);
    const shortUrl = await formatterService.formatLink(cleanUrl);
    if (formatterService.isMeliLaUrl(shortUrl)) {
      return shortUrl;
    }

    logger.warn(`[AffiliateConverter] ⚠️ Não foi possível gerar link oficial meli.la para: ${cleanUrl}`);
    return null;
  }

  async formatLink(url) {
    return this.convertToAffiliateLink(url);
  }
}

module.exports = new AffiliateConverterService();
