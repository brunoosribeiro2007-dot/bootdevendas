const crypto = require('crypto');
require('dotenv').config();
const { getNicheProfile, normalizeNicheId } = require('./niches');

const parseIntSafe = (val, fallback) => {
  if (val === undefined || val === null || val === '') return fallback;
  const parsed = parseInt(val, 10);
  return Number.isNaN(parsed) ? fallback : parsed;
};

const parseFloatSafe = (val, fallback) => {
  if (val === undefined || val === null || val === '') return fallback;
  const parsed = parseFloat(val);
  return Number.isNaN(parsed) ? fallback : parsed;
};

const parseBool = (val, fallback) => {
  if (val === undefined || val === null || val === '') return fallback;
  return String(val).trim().toLowerCase() === 'true';
};

// Evita segredo previsível em código-fonte quando SESSION_SECRET não for definido no ambiente
const ephemeralSessionSecret = crypto.randomBytes(32).toString('hex');

const activeNicheId = normalizeNicheId(process.env.NICHE || 'multi');
const nicheProfile = getNicheProfile(activeNicheId);

module.exports = {
  niche: activeNicheId,
  isMultiNiche: activeNicheId === 'multi' || Boolean(process.env.WHATSAPP_GROUP_CASA && process.env.WHATSAPP_GROUP_PC_GAMER),
  enableSeedProducts: parseBool(process.env.ENABLE_SEED_PRODUCTS, false),
  nicheProfile,
  port: process.env.PORT || 3000,
  nodeEnv: process.env.NODE_ENV || 'production',
  databaseUrl: process.env.DATABASE_URL || '',
  dbPath: process.env.DB_PATH || './database.sqlite',
  mlSearchKeyword: process.env.ML_SEARCH_KEYWORD || nicheProfile.searchKeywords.join(', '),
  mlCategory: process.env.ML_CATEGORY || '',
  cronCaptureSchedule: process.env.CRON_CAPTURE_SCHEDULE || '0 * * * *',
  cronPublishSchedule: process.env.CRON_PUBLISH_SCHEDULE || '*/3 * * * *',

  whatsappTargetNumber: process.env.WHATSAPP_TARGET_NUMBER || '',
  whatsappTargetGroup: process.env.WHATSAPP_TARGET_GROUP || '',
  whatsappTargetChannel: process.env.WHATSAPP_TARGET_CHANNEL || '',
  whatsappApiUrl: process.env.WHATSAPP_API_URL || '',

  // Destinos específicos por nicho (para instância única multi-grupos)
  whatsappGroupCasa: process.env.WHATSAPP_GROUP_CASA || '',
  whatsappChannelCasa: process.env.WHATSAPP_CHANNEL_CASA || '',
  whatsappGroupPcGamer: process.env.WHATSAPP_GROUP_PC_GAMER || '',
  whatsappChannelPcGamer: process.env.WHATSAPP_CHANNEL_PC_GAMER || '',

  // Links de convite para compartilhamento e crescimento dos grupos
  linkInviteCasa: process.env.LINK_INVITE_CASA || '',
  linkInvitePcGamer: process.env.LINK_INVITE_PC_GAMER || '',
  inviteScheduleHours: process.env.INVITE_SCHEDULE_HOURS || '10:00,13:00,16:30,20:00',
  enableInviteJob: parseBool(process.env.ENABLE_INVITE_JOB, true),
  requireMeliShortlink: parseBool(process.env.REQUIRE_MELI_SHORTLINK, true),

  mlAffiliateTag: process.env.ML_AFFILIATE_TAG || '',
  useMlAffiliateApi: parseBool(process.env.ML_USE_AFFILIATE_API, false),
  mlAffiliateApiUrl: process.env.ML_AFFILIATE_API_URL || 'https://www.mercadolivre.com.br/affiliate-program/api/v2/affiliates/createLink',
  useMlAffiliateUi: parseBool(process.env.ML_USE_MELI_UI, false),
  mlCookiesPath: process.env.ML_COOKIES_PATH || './.ml_cookies.json',
  mlCookieString: process.env.ML_COOKIE_STRING || '',
  initialCaptureDelay: parseIntSafe(process.env.INITIAL_CAPTURE_DELAY_MS, 60000),
  publishStartTime: process.env.PUBLISH_START_TIME || '08:00',
  publishEndTime: process.env.PUBLISH_END_TIME || '22:00',
  goodNightMessage: process.env.GOOD_NIGHT_MESSAGE ? process.env.GOOD_NIGHT_MESSAGE.replace(/\\n/g, '\n') : null,
  goodNightMessageCasa: process.env.GOOD_NIGHT_MESSAGE_CASA ? process.env.GOOD_NIGHT_MESSAGE_CASA.replace(/\\n/g, '\n') : null,
  goodNightMessagePcGamer: process.env.GOOD_NIGHT_MESSAGE_PC_GAMER ? process.env.GOOD_NIGHT_MESSAGE_PC_GAMER.replace(/\\n/g, '\n') : null,
  renderExternalUrl: process.env.RENDER_EXTERNAL_URL || process.env.RENDER_EXTERNAL_HOSTNAME || null,

  geminiApiKey: process.env.GEMINI_API_KEY || '',

  mlAccessToken: process.env.ML_ACCESS_TOKEN || '',
  mlMattTool: process.env.ML_MATT_TOOL || process.env.ML_AFFILIATE_TAG || '',
  mlMattWord: process.env.ML_MATT_WORD || '',
  amazonPartnerTag: process.env.AMAZON_PARTNER_TAG || process.env.AMAZON_TAG || '',

  watermarkPath: process.env.WATERMARK_PATH || '',
  defaultStoreName: process.env.DEFAULT_STORE_NAME || nicheProfile.defaultStoreName,

  shopeeAppId: process.env.SHOPEE_APP_ID || '',
  shopeeSecret: process.env.SHOPEE_SECRET || '',
  shopeeAffiliateTag: process.env.SHOPEE_AFFILIATE_TAG || '',
  useShopee: parseBool(process.env.USE_SHOPEE, false),
  historyPruneDays: parseIntSafe(process.env.HISTORY_PRUNE_DAYS, 3),

  // Credenciais de Acesso ao Painel Administrativo (sem senha hardcoded padrão)
  adminEmail: process.env.ADMIN_EMAIL || process.env.ADMIN_USER || '',
  adminUser: process.env.ADMIN_USER || process.env.ADMIN_EMAIL || process.env.DASHBOARD_USERNAME || '',
  adminPass: process.env.ADMIN_PASS || process.env.DASHBOARD_PASSWORD || '',
  sessionSecret: process.env.SESSION_SECRET || ephemeralSessionSecret,
  hasExplicitSessionSecret: Boolean(process.env.SESSION_SECRET),

  // Critérios de Qualidade e Reputação de Ofertas
  minReviews: parseIntSafe(process.env.MIN_REVIEWS ?? process.env.MIN_PRODUCT_REVIEWS, 100),
  minRating: parseFloatSafe(process.env.MIN_RATING ?? process.env.MIN_PRODUCT_RATING, 4.5),
  minDiscountPercent: parseFloatSafe(process.env.MIN_DISCOUNT_PERCENT, nicheProfile.minDiscountPercent),
  requireTrustedSeller: parseBool(process.env.REQUIRE_TRUSTED_SELLER, true),

  // Credenciais OAuth 2.0 Mercado Livre (configurar via variáveis de ambiente)
  mlClientId: process.env.ML_CLIENT_ID || '',
  mlClientSecret: process.env.ML_CLIENT_SECRET || '',
  mlRedirectUri: (() => {
    if (process.env.RENDER_EXTERNAL_HOSTNAME) {
      return `https://${process.env.RENDER_EXTERNAL_HOSTNAME}/auth/callback`;
    }
    if (process.env.RENDER_EXTERNAL_URL) {
      return `${process.env.RENDER_EXTERNAL_URL}/auth/callback`;
    }
    if (process.env.ML_REDIRECT_URI && !process.env.ML_REDIRECT_URI.includes('ml-afiliados-bot-f1w7')) {
      return process.env.ML_REDIRECT_URI;
    }
    return '';
  })(),
  mlRefreshToken: process.env.ML_REFRESH_TOKEN || null,
  webhookSecret: process.env.WEBHOOK_SECRET || null,

  // Cookie Refresh Automation Settings
  mlAutoCookieRefresh: parseBool(process.env.ML_AUTO_COOKIE_REFRESH, true),
  mlCookieRefreshIntervalHours: parseIntSafe(process.env.ML_COOKIE_REFRESH_INTERVAL_HOURS, 6),
  mlCookieRefreshTimeoutMs: parseIntSafe(process.env.ML_COOKIE_REFRESH_TIMEOUT_MS, 120000),
  mlCookieRefreshHeadless: parseBool(process.env.ML_COOKIE_REFRESH_HEADLESS, true),
  mlCookieRefreshAutomaticMode: parseBool(process.env.ML_COOKIE_REFRESH_AUTOMATIC_MODE, true),
};
