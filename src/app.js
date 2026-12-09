/**
 * ==============================================================================
 * APP.JS - CONFIGURAÇÃO DO SERVIDOR EXPRESS E ROTAS PRINCIPAIS
 * ==============================================================================
 */

const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const QRCode = require('qrcode');
const routes = require('./routes');
const env = require('./config/env');
const logger = require('./config/logger');
const dbInit = require('./database/init');
const repository = require('./database/repository');
const { startCookieRefreshJob } = require('./jobs/cookieRefresh.job');

const ensureDbReady = async () => {
  if (typeof dbInit.waitUntilReady === 'function') {
    await dbInit.waitUntilReady();
  }
};

const app = express();

// ──────────────────────────────────────────────────────────────────────────────
// BLOCO 1: MIDDLEWARES BÁSICOS & CABEÇALHOS DE SEGURANÇA
// ──────────────────────────────────────────────────────────────────────────────

app.disable('x-powered-by');
app.set('trust proxy', 1);
app.set('env', env);

const isAllowedOrigin = (origin) => {
  if (!origin) return true;
  try {
    const parsed = new URL(origin);
    const host = parsed.hostname.toLowerCase();
    if (host === 'localhost' || host === '127.0.0.1' || host.endsWith('.onrender.com')) {
      return true;
    }
    if (env.renderExternalUrl) {
      const configuredHost = env.renderExternalUrl.replace(/^https?:\/\//i, '').split('/')[0].toLowerCase();
      if (host === configuredHost) return true;
    }
    return false;
  } catch (e) {
    return false;
  }
};

app.use(cors({
  origin: (origin, callback) => callback(null, isAllowedOrigin(origin)),
  credentials: true
}));

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  next();
});

app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true, limit: '1mb' }));

// ──────────────────────────────────────────────────────────────────────────────
// BLOCO 2: HEALTHCHECK (PÚBLICO PARA O RENDER / DOCKER)
// ──────────────────────────────────────────────────────────────────────────────

app.get('/health', (req, res) => {
  res.status(200).json({ status: 'OK', timestamp: new Date().toISOString() });
});

// ──────────────────────────────────────────────────────────────────────────────
// BLOCO 3: AUTENTICAÇÃO, HASH COM SALT ALEATÓRIO & SESSÃO HMAC-SHA256
// ──────────────────────────────────────────────────────────────────────────────

const LEGACY_STATIC_SALT = 'ml_affiliate_salt_2026';
const SESSION_COOKIE_NAME = 'auth_session';
const SESSION_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

function timingSafeEqualStr(a, b) {
  const hashA = crypto.createHash('sha256').update(String(a || '')).digest();
  const hashB = crypto.createHash('sha256').update(String(b || '')).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

function verifyPassword(password, storedHash) {
  if (!password || !storedHash || typeof storedHash !== 'string') return false;
  try {
    let salt = LEGACY_STATIC_SALT;
    let expectedHex = storedHash;
    if (storedHash.includes(':')) {
      const parts = storedHash.split(':');
      if (parts.length !== 2 || !parts[0] || !parts[1]) return false;
      [salt, expectedHex] = parts;
    }
    const derived = crypto.scryptSync(password, salt, 64).toString('hex');
    const a = Buffer.from(derived, 'hex');
    const b = Buffer.from(expectedHex, 'hex');
    return a.length > 0 && a.length === b.length && crypto.timingSafeEqual(a, b);
  } catch (e) {
    return false;
  }
}

function getSessionSecret() {
  return process.env.SESSION_SECRET || env.sessionSecret;
}

function createSessionToken(username) {
  const expiresAt = Date.now() + SESSION_MAX_AGE_MS;
  const payload = `${username}:${expiresAt}`;
  const signature = crypto.createHmac('sha256', getSessionSecret()).update(payload).digest('hex');
  return `${Buffer.from(payload).toString('base64url')}.${signature}`;
}

function verifySessionToken(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [b64Payload, signature] = parts;
  try {
    const payload = Buffer.from(b64Payload, 'base64url').toString('utf8');
    const expectedSignature = crypto.createHmac('sha256', getSessionSecret()).update(payload).digest('hex');
    const sigBuf = Buffer.from(signature, 'utf8');
    const expBuf = Buffer.from(expectedSignature, 'utf8');
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
      return null;
    }

    const sepIdx = payload.lastIndexOf(':');
    if (sepIdx <= 0) return null;
    const username = payload.slice(0, sepIdx);
    const expiresAt = parseInt(payload.slice(sepIdx + 1), 10);
    if (!username || Number.isNaN(expiresAt) || Date.now() > expiresAt) {
      return null;
    }
    return { username, expiresAt };
  } catch (e) {
    return null;
  }
}

function parseCookies(cookieHeader) {
  const cookies = {};
  if (!cookieHeader) return cookies;
  for (const item of cookieHeader.split(';')) {
    const idx = item.indexOf('=');
    if (idx !== -1) {
      const key = item.substring(0, idx).trim();
      const val = item.substring(idx + 1).trim();
      try {
        cookies[key] = decodeURIComponent(val);
      } catch (e) {
        cookies[key] = val;
      }
    }
  }
  return cookies;
}

function setSessionCookie(req, res, token) {
  const forwardedProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  const isHttps = req.secure || forwardedProto === 'https';
  const maxAgeSec = Math.floor(SESSION_MAX_AGE_MS / 1000);
  const flags = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    `Max-Age=${maxAgeSec}`,
    'HttpOnly',
    'SameSite=Lax'
  ];
  if (isHttps) {
    flags.push('Secure');
  }
  res.setHeader('Set-Cookie', flags.join('; '));
}

function clearSessionCookie(res) {
  res.setHeader('Set-Cookie', `${SESSION_COOKIE_NAME}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax`);
}

function getEnvAdminCredentials() {
  const user = (process.env.ADMIN_EMAIL || process.env.ADMIN_USER || env.adminEmail || env.adminUser || '').trim().toLowerCase();
  const pass = process.env.ADMIN_PASS || process.env.DASHBOARD_PASSWORD || env.adminPass || '';
  return { user, pass };
}

const PUBLIC_PATHS = new Set([
  '/health',
  '/login',
  '/register',
  '/api/auth/status',
  '/auth/login',
  '/auth/callback',
  '/auth/status'
]);

const authMiddleware = async (req, res, next) => {
  if (PUBLIC_PATHS.has(req.path) || req.path === '/webhook' || req.path.startsWith('/webhook/')) {
    return next();
  }

  const cookies = parseCookies(req.headers.cookie);
  const session = verifySessionToken(cookies[SESSION_COOKIE_NAME]);
  if (session) {
    req.user = session.username;
    return next();
  }

  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Basic ')) {
    try {
      const decoded = Buffer.from(authHeader.split(' ')[1] || '', 'base64').toString();
      const sepIdx = decoded.indexOf(':');
      if (sepIdx > 0) {
        const u = decoded.slice(0, sepIdx).trim().toLowerCase();
        const p = decoded.slice(sepIdx + 1);

        const user = await repository.getUserByEmail(u);
        if (user && user.passwordHash && verifyPassword(p, user.passwordHash)) {
          req.user = user.email;
          return next();
        }

        const envAdmin = getEnvAdminCredentials();
        if (envAdmin.user && envAdmin.pass && timingSafeEqualStr(u, envAdmin.user) && timingSafeEqualStr(p, envAdmin.pass)) {
          req.user = envAdmin.user;
          return next();
        }
      }
    } catch (e) {
      // Ignora cabeçalho Basic Auth malformado
    }
  }

  const isApi = req.path.startsWith('/api') ||
    (req.headers.accept && req.headers.accept.includes('application/json')) ||
    req.headers['x-requested-with'] === 'XMLHttpRequest';

  if (isApi) {
    return res.status(401).json({ error: 'Acesso não autorizado. Por favor, inicie sessão.' });
  }

  return res.redirect('/login');
};

// ──────────────────────────────────────────────────────────────────────────────
// ROTAS DE LOGIN, PRIMEIRO CADASTRO, CREDENCIAIS E LOGOUT
// ──────────────────────────────────────────────────────────────────────────────

app.get('/api/auth/status', async (req, res) => {
  try {
    await ensureDbReady();
    const totalUsers = await repository.countUsers();
    res.json({ hasUsers: totalUsers > 0, count: totalUsers });
  } catch (err) {
    res.json({ hasUsers: false, count: 0 });
  }
});

app.get('/login', (req, res) => {
  const cookies = parseCookies(req.headers.cookie);
  const session = verifySessionToken(cookies[SESSION_COOKIE_NAME]);
  if (session) {
    return res.redirect('/qr');
  }
  try {
    const html = fs.readFileSync(path.join(__dirname, 'views/login.html'), 'utf8');
    res.send(html);
  } catch (e) {
    logger.error('Erro ao renderizar tela de login:', e);
    res.status(500).send('Erro ao carregar página de login.');
  }
});

app.post('/login', async (req, res) => {
  const { username, email, password } = req.body || {};
  const isJsonRequest = req.is('json') || (req.headers.accept && req.headers.accept.includes('application/json'));

  const identifier = String(username || email || '').trim().toLowerCase();
  const inputPass = String(password || '');

  if (!identifier || !inputPass) {
    const error = 'Por favor, informe seu usuário/e-mail e sua senha.';
    if (isJsonRequest) return res.status(400).json({ success: false, error });
    return res.redirect('/login?error=1');
  }

  let isAuthenticated = false;
  let loggedUser = identifier;
  let dbUserFound = null;

  try {
    await ensureDbReady();
    dbUserFound = await repository.getUserByEmail(identifier);
    if (dbUserFound && dbUserFound.passwordHash && verifyPassword(inputPass, dbUserFound.passwordHash)) {
      isAuthenticated = true;
      loggedUser = dbUserFound.email;
    }
  } catch (err) {
    logger.warn('Erro ao consultar usuário no banco durante login:', err.message);
  }

  if (!isAuthenticated && !dbUserFound) {
    const envAdmin = getEnvAdminCredentials();
    if (envAdmin.user && envAdmin.pass && timingSafeEqualStr(identifier, envAdmin.user) && timingSafeEqualStr(inputPass, envAdmin.pass)) {
      isAuthenticated = true;
      loggedUser = envAdmin.user;
      try {
        await repository.saveOrUpdateUser(loggedUser, hashPassword(inputPass));
      } catch (e) {
        logger.warn('Aviso ao sincronizar usuário admin de ambiente no banco:', e.message);
      }
    }
  }

  if (isAuthenticated) {
    const token = createSessionToken(loggedUser);
    setSessionCookie(req, res, token);
    logger.info(`🔐 Login realizado com sucesso para o utilizador: "${loggedUser}"`);

    if (isJsonRequest) {
      return res.json({ success: true, redirect: '/qr', user: loggedUser });
    }
    return res.redirect('/qr');
  }

  logger.warn(`⚠️ Falha de login para o utilizador: "${identifier}"`);

  if (isJsonRequest) {
    return res.status(401).json({
      success: false,
      error: 'Credenciais incorretas.'
    });
  }

  return res.redirect('/login?error=1');
});

app.post('/register', async (req, res) => {
  const { username, email, password, confirmPassword } = req.body || {};
  const isJsonRequest = req.is('json') ||
    (req.headers.accept && req.headers.accept.includes('application/json')) ||
    req.headers['x-requested-with'] === 'XMLHttpRequest';

  try {
    await ensureDbReady();
    const totalUsers = await repository.countUsers();
    if (totalUsers > 0) {
      const error = 'Cadastro desabilitado: já existe um administrador configurado.';
      if (isJsonRequest) return res.status(403).json({ success: false, error });
      return res.redirect('/login?error_register=' + encodeURIComponent(error));
    }
  } catch (countErr) {
    logger.error('Erro ao verificar contagem de usuários:', countErr.message);
    if (isJsonRequest) return res.status(500).json({ success: false, error: 'Erro interno.' });
    return res.redirect('/login?error=1');
  }

  const identifier = String(username || email || '').trim().toLowerCase();

  if (!identifier || identifier.length < 3) {
    const error = 'O nome de usuário ou e-mail deve ter no mínimo 3 caracteres.';
    if (isJsonRequest) return res.status(400).json({ success: false, error });
    return res.redirect('/login?error_register=' + encodeURIComponent(error));
  }

  if (!password || String(password).length < 6) {
    const error = 'A senha deve conter no mínimo 6 caracteres.';
    if (isJsonRequest) return res.status(400).json({ success: false, error });
    return res.redirect('/login?error_register=' + encodeURIComponent(error));
  }

  if (confirmPassword && password !== confirmPassword) {
    const error = 'As senhas informadas não coincidem.';
    if (isJsonRequest) return res.status(400).json({ success: false, error });
    return res.redirect('/login?error_register=' + encodeURIComponent(error));
  }

  try {
    const existing = await repository.getUserByEmail(identifier);
    if (existing) {
      const error = 'Este usuário/e-mail já está cadastrado. Por favor, faça login.';
      if (isJsonRequest) return res.status(409).json({ success: false, error });
      return res.redirect('/login?error_register=' + encodeURIComponent(error));
    }

    const hashed = hashPassword(password);
    await repository.saveOrUpdateUser(identifier, hashed, 'admin');
    logger.info(`✨ Administrador inicial cadastrado com sucesso: "${identifier}"`);

    const token = createSessionToken(identifier);
    setSessionCookie(req, res, token);

    if (isJsonRequest) {
      return res.json({ success: true, redirect: '/qr', user: identifier });
    }
    return res.redirect('/qr');
  } catch (err) {
    logger.error('Erro ao cadastrar novo usuário:', err);
    const error = 'Erro ao cadastrar usuário. Tente novamente.';
    if (isJsonRequest) return res.status(500).json({ success: false, error });
    return res.redirect('/login?error_register=' + encodeURIComponent(error));
  }
});

app.get('/logout', (req, res) => {
  clearSessionCookie(res);
  logger.info('👋 Sessão do utilizador encerrada.');
  res.redirect('/login');
});

app.use(authMiddleware);

// ──────────────────────────────────────────────────────────────────────────────
// BLOCO 4: ROTAS PROTEGIDAS DO DASHBOARD E WHATSAPP
// ──────────────────────────────────────────────────────────────────────────────

app.get('/', (req, res) => res.redirect('/qr'));

app.get('/qr', async (req, res) => {
  try {
    const html = fs.readFileSync(path.join(__dirname, 'views/dashboard.html'), 'utf8');
    res.send(html);
  } catch (e) {
    logger.error('Erro ao carregar o dashboard:', e);
    res.status(500).send('Erro ao carregar o dashboard.');
  }
});

app.post('/qr', async (req, res) => {
  const { phone } = req.body || {};
  const whatsappPublisher = require('./publishers/whatsapp.publisher');

  logger.info(`🔍 Recebido pedido de pareamento para o telefone: ${phone || 'não informado'}`);

  if (phone) {
    await whatsappPublisher.triggerPairing(phone);
  } else {
    logger.warn('⚠️ Telefone não recebido no formulário de pareamento.');
  }
  if (req.headers.accept && req.headers.accept.includes('application/json')) {
    return res.json({ success: Boolean(phone) });
  }
  res.redirect('/qr');
});

app.post('/whatsapp/reset', async (req, res) => {
  const whatsappPublisher = require('./publishers/whatsapp.publisher');

  try {
    await whatsappPublisher.disconnectAndResetSession();
    return res.json({
      success: true,
      message: 'Sessão do WhatsApp reiniciada com sucesso. Um novo QR Code está sendo gerado.'
    });
  } catch (e) {
    logger.error('Erro ao limpar sessão do WhatsApp:', e);
    return res.status(500).json({ error: 'Erro ao limpar sessão do WhatsApp.' });
  }
});

app.get('/api/auth/me', (req, res) => {
  res.json({ email: req.user || null });
});

app.post('/api/auth/change-credentials', async (req, res) => {
  const currentUser = req.user;
  const { newEmail, newPassword } = req.body || {};
  const cleanNewEmail = newEmail ? String(newEmail).trim().toLowerCase() : currentUser;

  if (!cleanNewEmail || cleanNewEmail.length < 3) {
    return res.status(400).json({ error: 'Informe um usuário ou e-mail válido (mínimo 3 caracteres).' });
  }

  if (newPassword && String(newPassword).length < 6) {
    return res.status(400).json({ error: 'A nova senha deve conter no mínimo 6 caracteres.' });
  }

  try {
    await ensureDbReady();
    if (newPassword) {
      if (cleanNewEmail !== currentUser && typeof repository.updateUserEmail === 'function') {
        await repository.updateUserEmail(currentUser, cleanNewEmail);
      }
      const hashed = hashPassword(newPassword);
      await repository.saveOrUpdateUser(cleanNewEmail, hashed, 'admin');
    } else if (cleanNewEmail !== currentUser) {
      let renamed = false;
      if (typeof repository.updateUserEmail === 'function') {
        renamed = await repository.updateUserEmail(currentUser, cleanNewEmail);
      }
      if (!renamed) {
        const envAdmin = getEnvAdminCredentials();
        if (envAdmin.pass) {
          await repository.saveOrUpdateUser(cleanNewEmail, hashPassword(envAdmin.pass), 'admin');
        } else {
          return res.status(400).json({ error: 'Informe também a nova senha para salvar seu acesso no banco.' });
        }
      }
    }

    const token = createSessionToken(cleanNewEmail);
    setSessionCookie(req, res, token);
    logger.info(`🔄 Credenciais atualizadas com sucesso para "${cleanNewEmail}".`);
    return res.json({ success: true, email: cleanNewEmail });
  } catch (err) {
    logger.error('Erro ao atualizar credenciais:', err);
    return res.status(500).json({ error: 'Erro interno ao salvar credenciais.' });
  }
});

app.get('/api/status', async (req, res) => {
  const whatsappPublisher = require('./publishers/whatsapp.publisher');

  let qrDataUrl = null;
  if (whatsappPublisher.latestQr) {
    try {
      qrDataUrl = await QRCode.toDataURL(whatsappPublisher.latestQr, { width: 400, margin: 2 });
    } catch (e) {}
  }

  let destination = null;
  try {
    destination = await whatsappPublisher.getDestinationInfo();
  } catch (e) {}

  let mlAuth = { authenticated: false };
  try {
    mlAuth = await repository.getSafeOAuthStatus();
  } catch (e) {}

  res.json({
    userEmail: req.user || null,
    isReady: whatsappPublisher.isReady,
    initStatus: whatsappPublisher.initStatus,
    logs: whatsappPublisher.logs || [],
    latestPairingCode: whatsappPublisher.latestPairingCode,
    qrDataUrl: qrDataUrl,
    publishStartTime: env.publishStartTime || '08:00',
    publishEndTime: env.publishEndTime || '22:00',
    mlAuth,
    destination: destination || {
      name: env.whatsappTargetChannel || env.whatsappTargetGroup || env.whatsappTargetNumber || 'Não definido',
      type: env.whatsappTargetChannel ? 'channel' : (env.whatsappTargetGroup ? 'group' : 'number')
    }
  });
});

// ──────────────────────────────────────────────────────────────────────────────
// BLOCO 5: ROTEADOR DE APIS E INTEGRAÇÃO MERCADO LIVRE (OAUTH & WEBHOOK)
// ──────────────────────────────────────────────────────────────────────────────

const authRoutes = require('./auth/authRoutes');
const webhookRoutes = require('./webhook/webhookRoutes');

app.use('/auth', authRoutes);
app.use('/webhook', webhookRoutes);
app.use('/api', routes);

// Inicializa o job de renovação automática de cookies ML
if (env.mlAutoCookieRefresh !== false) {
  startCookieRefreshJob();
}

module.exports = app;
