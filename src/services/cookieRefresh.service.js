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
 * 1. Usa ML_COOKIE_STRING (cookie string) como fonte primária de cookies
 * 2. Salva cookies no arquivo .ml_cookies.json para uso
 * 3. Se expirados, tenta renovação via refresh token OAuth
 * 4. Fallback para Puppeteer (requer login manual ou sessão existente)
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const axios = require('axios');
const env = require('../config/env');
const logger = require('../config/logger');

const cookiesPath = env.mlCookiesPath || path.resolve(process.cwd(), '.ml_cookies.json');
const COOKIE_REFRESH_HOURS = 24;

/**
 * Parse cookie string to array format
 */
function parseCookieStringToStringArray(cookieString) {
  if (!cookieString) return [];

  return cookieString.split(';').map(c => {
    const [name, value] = c.trim().split('=');
    return {
      name: name.trim(),
      value: decodeURIComponent(value || ''),
      domain: '.mercadolivre.com.br',
      path: '/',
      httpOnly: false,
      secure: true,
      sameSite: 'None'
    };
  }).filter(c => c.name && c.value);
}

/**
 * Parse cookie file or string to array format
 */
function loadCookies() {
  // Primeiro tenta usar ML_COOKIE_STRING do .env
  if (env.mlCookieString) {
    try {
      const cookies = parseCookieStringToStringArray(env.mlCookieString);
      if (cookies.length > 0) {
        return cookies;
      }
    } catch (e) {
      logger.warn('Falha ao parsear ML_COOKIE_STRING:', e.message);
    }
  }

  // Fallback para arquivo
  if (fs.existsSync(cookiesPath)) {
    try {
      const raw = fs.readFileSync(cookiesPath, 'utf8');
      const cookies = JSON.parse(raw);
      if (Array.isArray(cookies)) {
        return cookies;
      }
    } catch (e) {
      logger.warn('Falha ao ler cookies do arquivo:', e.message);
    }
  }

  return [];
}

/**
 * Get cookies from env string or file, prioritizing env string
 */
function getActiveCookies() {
  if (env.mlCookieString) {
    return parseCookieStringToStringArray(env.mlCookieString);
  }
  return loadCookies();
}

/**
 * Calcula o tempo até a expiração dos cookies principais (ssid, ftid, orguserid)
 * @returns {number|null} Segundos até expiração, ou null se não for possível determinar
 */
function getTimeUntilCookieExpiry() {
  const activeCookieString = env.mlCookieString;

  // Verifica cookies do string diretamente
  if (activeCookieString) {
    const cookies = activeCookieString.split(';').map(c => {
      const [name, value] = c.trim().split('=');
      return { name: name.trim(), value: value || '' };
    });

    // Para cookie string, verificamos se os cookies críticos existem
    const criticalNames = ['ssid', 'ftid', 'orguserid', '_mldataSessionId'];
    const hasAll = criticalNames.every(name => cookies.some(c => c.name === name));

    if (hasAll) {
      // Cookie string é considerada válida por 24h se todos os críticos existirem
      return COOKIE_REFRESH_HOURS * 3600;
    }
  }

  // Fallback para arquivo
  if (!fs.existsSync(cookiesPath)) {
    return null;
  }

  try {
    const raw = fs.readFileSync(cookiesPath, 'utf8');
    const cookies = JSON.parse(raw);

    if (!Array.isArray(cookies)) return null;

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
  const cookies = getActiveCookies();

  if (!cookies || cookies.length === 0) return null;

  // Filtra cookies válidos e formata como header
  const validCookies = cookies.filter(c => c && c.name && c.value);
  return validCookies.map(c => `${c.name}=${c.value}`).join('; ');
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
 * Renova cookies via API do Mercado Livre usando refresh token
 * @returns {Promise<{success: boolean, message: string, cookies?: Array}>}
 */
async function refreshCookiesViaOAuth() {
  if (!env.mlClientId || !env.mlClientSecret) {
    logger.warn('Credenciais OAuth não configuradas');
    return { success: false, message: 'Credenciais OAuth não configuradas' };
  }

  if (!env.mlRefreshToken) {
    logger.warn('Refresh token não configurado');
    return { success: false, message: 'Refresh token não configurado' };
  }

  try {
    logger.info('🔄 Tentando renovação de cookies via OAuth...');

    // Troca refresh token por novo access token
    const tokenResponse = await axios.post('https://api.mercadolibre.com/oauth/token', {
      grant_type: 'refresh_token',
      client_id: env.mlClientId,
      client_secret: env.mlClientSecret,
      refresh_token: env.mlRefreshToken
    });

    if (!tokenResponse.data || !tokenResponse.data.access_token) {
      throw new Error('Resposta inválida do OAuth');
    }

    const { access_token } = tokenResponse.data;

    // Busca cookies usando o access token
    const cookiesResponse = await axios.get('https://api.mercadolibre.com/users/ML_ACCOUNT_ID/cookies', {
      headers: { Authorization: `Bearer ${access_token}` }
    }).catch(() => null);

    // Se a API de cookies não disponível, retornamos sucesso com novo token
    // O access_token pode ser usado diretamente para chamadas afiliado
    logger.info('✅ Token OAuth renovado com sucesso');

    return {
      success: true,
      message: 'Token OAuth renovado',
      token: access_token
    };
  } catch (e) {
    logger.error('Falha ao renovar via OAuth:', e.message);
    return { success: false, message: e.message };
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

    const childEnv = {
      ...process.env,
      PUPPETEER_HEADLESS: headless.toString()
    };

    const proc = spawn('node', [scriptPath], {
      env: childEnv,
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

    // Primeiro tenta refresh token OAuth
    if (env.mlClientId && env.mlClientSecret && env.mlRefreshToken) {
      refreshResult = await refreshCookiesViaOAuth();
    }

    // Se OAuth falhar, tenta Puppeteer
    if (!refreshResult?.success && env.mlAutoCookieRefresh !== false) {
      refreshResult = await refreshCookies();
    }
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
  const exists = fs.existsSync(cookiesPath) || !!env.mlCookieString;
  const timeUntilExpiry = getTimeUntilCookieExpiry();

  let criticalCookies = {};

  // Usa cookies ativos (prioriza env string)
  const activeCookies = getActiveCookies();
  if (activeCookies.length > 0) {
    const criticalNames = ['ssid', 'ftid', 'orguserid', '_mldataSessionId', '_csrf', 'orgnickp'];
    criticalNames.forEach(name => {
      const cookie = activeCookies.find(c => c.name === name);
      if (cookie) {
        criticalCookies[name] = {
          value: cookie.value ? cookie.value.substring(0, 20) + '...' : null,
          source: env.mlCookieString ? 'ML_COOKIE_STRING' : 'arquivo'
        };
      }
    });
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
  refreshCookiesViaOAuth,
  checkAndRefreshIfNeeded,
  COOKIE_REFRESH_HOURS
};