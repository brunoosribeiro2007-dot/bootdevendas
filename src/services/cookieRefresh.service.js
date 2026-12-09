/**
 * ==============================================================================
 * COOKIE REFRESH SERVICE - SERVIÇO AUTOMATIZADO DE RENOVAÇÃO DE COOKIES ML
 * ==============================================================================
 *
 * Este serviço gerencia automaticamente a renovação de cookies de sessão do
 * Mercado Livre para afiliados, garantindo que o projeto continue funcionando
 * independentemente sem intervenção manual.
 *
 * Funcionamento:
 * 1. Verifica validade dos cookies existentes
 * 2. Se expirados, inicia o processo de renovação via Puppeteer
 * 3. Notifica quando renovação é necessária (modo automático ou manual)
 * ==============================================================================
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const env = require('../config/env');
const logger = require('../config/logger');

const cookiesPath = env.mlCookiesPath || path.resolve(process.cwd(), '.ml_cookies.json');
const COOKIE_REFRESH_HOURS = 24; // Renova cookies a cada 24 horas

/**
 * Calcula o tempo até a expiração dos cookies principais (ssid, ftid, orguserid)
 * @returns {number|null} Segundos até expiração, ou null se não for possível determinar
 */
function getTimeUntilCookieExpiry() {
  if (!fs.existsSync(cookiesPath)) {
    return null;
  }

  try {
    const raw = fs.readFileSync(cookiesPath, 'utf8');
    const cookies = JSON.parse(raw);

    if (!Array.isArray(cookies)) return null;

    // Cookies críticos para autenticação de afiliados
    const criticalNames = ['ssid', 'ftid', 'orguserid', '_mldataSessionId'];
    let minExpiry = null;

    for (const cookie of cookies) {
      if (criticalNames.includes(cookie.name) && cookie.expires) {
        const expiryTimestamp = cookie.expires;
        if (typeof expiryTimestamp === 'number') {
          const expiryDate = new Date(expiryTimestamp * 1000);
          const now = new Date();
          const secondsUntilExpiry = (expiryDate - now) / 1000;

          if (secondsUntilExpiry > 0 && (minExpiry === null || secondsUntilExpiry < minExpiry)) {
            minExpiry = secondsUntilExpiry;
          }
        }
      }
    }

    return minExpiry;
  } catch (e) {
    logger.warn('Falha ao ler cookies para verificar validade:', e.message);
    return null;
  }
}

/**
 * Verifica se os cookies ML estão válidos para uso na API de afiliados
 * @returns {boolean} True se cookies estão válidos
 */
function areCookiesValid() {
  const timeUntilExpiry = getTimeUntilCookieExpiry();

  if (timeUntilExpiry === null) {
    logger.debug('Cookies ML não encontrados ou formato inválido');
    return false;
  }

  if (timeUntilExpiry < 0) {
    logger.debug(`Cookies ML expirados há ${Math.abs(Math.round(timeUntilExpiry))} segundos`);
    return false;
  }

  // Se faltam menos de COOKIE_REFRESH_HOURS horas, consideramos precisa renovação
  const thresholdSeconds = COOKIE_REFRESH_HOURS * 3600;
  if (timeUntilExpiry < thresholdSeconds) {
    logger.debug(`Cookies ML expiram em ${Math.round(timeUntilExpiry / 3600)} horas - renovação recomendada`);
  }

  return timeUntilExpiry > 0;
}

/**
 * Obtem os cookies formatados como cabeçalho HTTP
 * @returns {string|null} String de cookies ou null
 */
function getCookieHeader() {
  if (!fs.existsSync(cookiesPath)) {
    return null;
  }

  try {
    const raw = fs.readFileSync(cookiesPath, 'utf8');
    const cookies = JSON.parse(raw);

    if (!Array.isArray(cookies) || cookies.length === 0) return null;

    // Filtra cookies válidos e formata como header
    const validCookies = cookies.filter(c => c && c.name && c.value);
    return validCookies.map(c => `${c.name}=${c.value}`).join('; ');
  } catch (e) {
    logger.warn('Falha ao ler cookies para header:', e.message);
    return null;
  }
}

/**
 * Salva cookies no arquivo, mantendo formatação esperada
 * @param {Array} cookies - Array de objetos cookies {name, value, domain, ...}
 */
function saveCookies(cookies) {
  try {
    fs.writeFileSync(cookiesPath, JSON.stringify(cookies, null, 2));
    logger.info(`✅ Cookies ML salvos com sucesso em ${cookiesPath} (${cookies.length} cookies)`);
    return true;
  } catch (e) {
    logger.error('Falha ao salvar cookies:', e.message);
    return false;
  }
}

/**
 * Inicia o processo de renovação de cookies via script Puppeteer
 * @param {Object} options - Opções de renovação
 * @param {number} options.timeoutMs - Timeout em milissegundos (padrão: 120000)
 * @param {boolean} options.headless - Se deve rodar em modo headless (padrão: true para automação)
 * @returns {Promise<{success: boolean, message: string}>}
 */
async function refreshCookies({ timeoutMs = 120000, headless = true } = {}) {
  const scriptPath = path.resolve(__dirname, '../../scripts/auto_save_cookies.js');

  return new Promise((resolve) => {
    logger.info('🔄 Iniciando renovação de cookies ML...');

    const env = {
      ...process.env,
      PUPPETEER_HEADLESS: headless.toString()
    };

    const proc = spawn('node', [scriptPath], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: timeoutMs
    });

    let stdout = '';
    let stderr = '';
    let finished = false;

    proc.stdout.on('data', (data) => {
      stdout += data.toString();
    });

    proc.stderr.on('data', (data) => {
      stderr += data.toString();
    });

    const to = setTimeout(() => {
      if (!finished) {
        proc.kill();
        finished = true;
        logger.error('Timeout ao renovar cookies ML');
        resolve({ success: false, message: 'Timeout ao renovar cookies' });
      }
    }, timeoutMs);

    proc.on('close', (code) => {
      clearTimeout(to);
      finished = true;

      if (code === 0 && stdout.includes('Cookies salvos')) {
        logger.info('✅ Renovação de cookies concluída com sucesso');
        resolve({ success: true, message: 'Cookies renovados com sucesso' });
      } else {
        const errorMsg = stderr || stdout || 'Código de saída: ' + code;
        logger.error('Falha ao renovar cookies:', errorMsg);
        resolve({ success: false, message: `Falha: ${errorMsg}` });
      }
    });

    proc.on('error', (err) => {
      if (!finished) {
        finished = true;
        logger.error('Erro ao iniciar processo de renovação:', err.message);
        resolve({ success: false, message: err.message });
      }
    });
  });
}

/**
 * Verifica se é necessário renovar os cookies e, se sim, inicia o processo
 * @returns {Promise<{valid: boolean, needsRefresh: boolean, refreshResult?: Object}>
 */
async function checkAndRefreshIfNeeded() {
  const valid = areCookiesValid();
  const needsRefresh = !valid;

  let refreshResult = null;

  if (needsRefresh) {
    logger.info('🛡️ Cookies expirados detectados - iniciando renovação automática...');
    refreshResult = await refreshCookies();
  }

  return {
    valid: refreshResult?.success !== false,
    needsRefresh,
    refreshResult
  };
}

/**
 * Obtém informações de status dos cookies
 * @returns {Object} Informações sobre os cookies
 */
function getCookieStatus() {
  const exists = fs.existsSync(cookiesPath);
  const timeUntilExpiry = getTimeUntilCookieExpiry();

  let criticalCookies = {};
  if (exists) {
    try {
      const raw = fs.readFileSync(cookiesPath, 'utf8');
      const cookies = JSON.parse(raw);

      if (Array.isArray(cookies)) {
        const criticalNames = ['ssid', 'ftid', 'orguserid', '_mldataSessionId', '_csrf', 'orgnickp'];
        criticalNames.forEach(name => {
          const cookie = cookies.find(c => c.name === name);
          if (cookie) {
            criticalCookies[name] = {
              value: cookie.value ? cookie.value.substring(0, 20) + '...' : null,
              expires: cookie.expires ? new Date(cookie.expires * 1000).toISOString() : null,
              expired: cookie.expires ? cookie.expires < Date.now() / 1000 : null
            };
          }
        });
      }
    } catch (e) {
      // ignore
    }
  }

  return {
    exists,
    path: cookiesPath,
    timeUntilExpiry,
    valid: areCookiesValid(),
    criticalCookies,
    needsRefresh: !areCookiesValid()
  };
}

module.exports = {
  areCookiesValid,
  getTimeUntilCookieExpiry,
  getCookieHeader,
  getCookieStatus,
  saveCookies,
  refreshCookies,
  checkAndRefreshIfNeeded,
  COOKIE_REFRESH_HOURS
};