/**
 * ==============================================================================
 * COOKIE REFRESH JOB - TAREFA DE RENOVAÇÃO AUTOMÁTICA DE COOKIES ML
 * ==============================================================================
 *
 * Job que roda periodicamente para verificar e renovar cookies do Mercado Livre
 * automaticamente quando necessário.
 *
 * Configuração via .env:
 * - ML_AUTO_COOKIE_REFRESH: ativar/desativar renovação automática (default: true)
 * - ML_COOKIE_REFRESH_INTERVAL_HOURS: frequência de verificação em horas (default: 6)
 * - ML_COOKIE_REFRESH_HEADLESS: renovar em modo headless (default: true)
 *
 * Para usar:
 * - Habilitar ML_AUTO_COOKIE_REFRESH=true
 * - Configurar ML_COOKIE_REFRESH_AUTOMATIC_MODE=true (necessário para renovação automática)
 * ==============================================================================
 */

const cron = require('node-cron');
const logger = require('../config/logger');
const cookieRefreshService = require('../services/cookieRefresh.service');
const env = require('../config/env');

// Estado do job
let cookieRefreshJob = null;
let nextScheduledRefresh = null;

/**
 * Executa a verificação e renovação de cookies
 */
async function runCookieRefresh() {
  const status = cookieRefreshService.getCookieStatus();

  logger.info(`🔍 Verificação de cookies - Válidos: ${status.valid}, Expira em: ${status.timeUntilExpiry ? Math.round(status.timeUntilExpiry / 3600) + 'h' : 'inválido'}`);

  if (!status.valid || status.expiresSoon) {
    logger.info('🔄 Iniciando renovação automática de cookies ML...');

    try {
      const result = await cookieRefreshService.refreshCookies({
        timeoutMs: env.mlCookieRefreshTimeoutMs || 120000,
        headless: env.mlCookieRefreshHeadless !== false
      });

      if (result.success) {
        logger.info('✅ Cookies renovados com sucesso via job automático');
      } else {
        logger.error('❌ Falha na renovação automática de cookies:', result.message);
      }

      return result;
    } catch (e) {
      logger.error('Erro durante renovação de cookies:', e.message);
      return { success: false, message: e.message };
    }
  }

  logger.debug('✅ Cookies válidos - renovação não necessária');
  return { success: true, message: 'Cookies válidos' };
}

/**
 * Inicia o job de renovação automática de cookies
 * @param {Object} options - Opções de configuração
 * @param {boolean} options.enabled - Se deve habilitar o job (default: true)
 * @param {string} options.cronExpression - Expressão cron para frequência (default: a cada 6h)
 */
function startCookieRefreshJob(options = {}) {
  const enabled = options.enabled !== false && env.mlAutoCookieRefresh !== false;

  if (!enabled) {
    logger.debug('Job de renovação automática de cookies está desabilitado');
    return;
  }

  if (cookieRefreshJob) {
    logger.warn('Job de renovação de cookies já está ativo');
    return;
  }

  // Expressão cron padrão: executa a cada N horas
  // Default: a cada 6 horas, ou configurado via .env
  // Formato: 5 partes (sem segundos) - compatível com node-cron
  const intervalHours = parseInt(env.mlCookieRefreshIntervalHours || '6', 10);
  const cronExpr = options.cronExpression || `0 */${intervalHours} * * *`; // a cada N horas

  logger.info(`⚙️ Iniciando job de renovação automática de cookies (cron: ${cronExpr})`);

  try {
    cookieRefreshJob = cron.schedule(cronExpr, async () => {
      await runCookieRefresh();
    }, { scheduled: false }); // Não inicia automaticamente

    nextScheduledRefresh = cronExpressionToDate(cronExpr);

    // Inicia o job
    cookieRefreshJob.start();
    logger.info(`✅ Job de renovação de cookies iniciado. Próxima execução: ${nextScheduledRefresh}`);

  } catch (e) {
    logger.error('Falha ao iniciar job de renovação de cookies:', e.message);
    cookieRefreshJob = null;
  }
}

/**
 * Para o job de renovação de cookies
 */
function stopCookieRefreshJob() {
  if (cookieRefreshJob) {
    cookieRefreshJob.stop();
    cookieRefreshJob = null;
    nextScheduledRefresh = null;
    logger.info('🛑 Job de renovação de cookies parado');
  }
}

/**
 * Verifica se o job está ativo
 * @returns {boolean}
 */
function isJobActive() {
  return cookieRefreshJob !== null;
}

/**
 * Força a renovação imediata de cookies
 */
async function forceRefresh() {
  logger.info('🔄 Forçando renovação imediata de cookies...');
  return await runCookieRefresh();
}

/**
 * Obtém informações de status do job
 * @returns {Object}
 */
function getJobStatus() {
  const cookieStatus = cookieRefreshService.getCookieStatus();

  return {
    active: isJobActive(),
    intervalHours: parseInt(env.mlCookieRefreshIntervalHours || '6', 10),
    nextRefresh: nextScheduledRefresh ? nextScheduledRefresh.toISOString() : null,
    cookies: cookieStatus
  };
}

/**
 * Converte expressão cron em próxima data
 * @param {string} cronExpr - Expressão cron
 * @returns {Date|null}
 */
function cronExpressionToDate(cronExpr) {
  try {
    const parts = cronExpr.split(' ');
    if (parts.length !== 5) return null;

    const [minute, hour, dayOfMonth, month, dayOfWeek] = parts;

    const now = new Date();
    const next = new Date(now);

    // Ajusta minuto
    if (minute !== '*') next.setMinutes(parseInt(minute, 10) || 0);
    else next.setMinutes(0);

    // Ajusta hora
    if (hour !== '*') next.setHours(parseInt(hour, 10) || 0);
    else next.setHours(0);

    // Se a data já passou, incrementa
    if (next <= now) {
      next.setDate(now.getDate() + 1);
    }

    return next;
  } catch (e) {
    return null;
  }
}

/**
 * Reinicia o job com nova configuração
 * @param {Object} newConfig - Nova configuração
 */
function reconfigureJob(newConfig = {}) {
  stopCookieRefreshJob();
  startCookieRefreshJob(newConfig);
}

module.exports = {
  startCookieRefreshJob,
  stopCookieRefreshJob,
  isJobActive,
  runCookieRefresh,
  forceRefresh,
  getJobStatus,
  reconfigureJob
};