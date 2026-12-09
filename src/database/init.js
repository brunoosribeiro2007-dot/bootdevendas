const fs = require('fs');
const os = require('os');
const path = require('path');
const env = require('../config/env');
const logger = require('../config/logger');

// ============================================================
// MODO AUTOMÁTICO: Supabase (PostgreSQL) quando DATABASE_URL existe
//                  SQLite local quando não existe ou em fallback
// ============================================================

let USE_POSTGRES = !!env.databaseUrl;
let pool = null;
let sqliteDb = null;
let sqliteDdlExecuted = false;
let dbInitPromise = null;
let dbInitialized = false;

const isWritableSqliteTarget = (filePath) => {
    if (filePath === ':memory:') return true;
    try {
        const resolved = path.resolve(filePath);
        const dir = path.dirname(resolved);
        fs.mkdirSync(dir, { recursive: true });
        if (fs.existsSync(resolved)) {
            const fd = fs.openSync(resolved, 'r+');
            fs.closeSync(fd);
            return true;
        }
        const probe = path.join(dir, `.write_probe_${process.pid}_${Date.now()}`);
        fs.writeFileSync(probe, '');
        fs.unlinkSync(probe);
        return true;
    } catch (e) {
        return false;
    }
};

const resolveWritableDbPath = (configuredPath) => {
    const target = configuredPath || './database.sqlite';
    if (target === ':memory:') return target;

    const resolvedTarget = path.resolve(target);
    if (isWritableSqliteTarget(resolvedTarget)) {
        return resolvedTarget;
    }

    const baseName = path.basename(resolvedTarget) || 'database.sqlite';
    const dataFallback = path.join(process.cwd(), 'data', baseName);
    if (dataFallback !== resolvedTarget && isWritableSqliteTarget(dataFallback)) {
        logger.warn(`⚠️ Caminho SQLite "${resolvedTarget}" sem permissão de escrita; usando "${dataFallback}".`);
        return dataFallback;
    }

    const tmpFallback = path.join(os.tmpdir(), baseName);
    logger.warn(`⚠️ Caminho SQLite "${resolvedTarget}" sem permissão de escrita; usando diretório temporário "${tmpFallback}".`);
    return tmpFallback;
};

const initSqlite = () => {
    if (!sqliteDb) {
        const Database = require('better-sqlite3');
        const writablePath = resolveWritableDbPath(env.dbPath);
        sqliteDb = new Database(writablePath, { timeout: 10000 });
        sqliteDb.pragma('journal_mode = WAL');
        logger.info(`🗃️  Modo: SQLite local (${writablePath}, busy_timeout de 10s)`);
    }
    return sqliteDb;
};

const getSqliteDb = () => {
    if (!sqliteDb) {
        initSqlite();
    }
    return sqliteDb;
};

if (USE_POSTGRES) {
    const { Pool } = require('pg');
    pool = new Pool({
        connectionString: env.databaseUrl,
        ssl: { rejectUnauthorized: false },
        max: 5,
        idleTimeoutMillis: 30000,
        connectionTimeoutMillis: 8000
    });
    // Trata erros de conexão assíncronos no pool para não encerrar o processo
    pool.on('error', (err) => {
        logger.warn(`⚠️ Erro no Pool Postgres (${err.message}). Chaveando para SQLite local.`);
        USE_POSTGRES = false;
        initSqlite();
    });
    logger.info('🐘 Modo: PostgreSQL (Supabase)');
} else {
    logger.warn('⚠️  DATABASE_URL não encontrada. Usando SQLite local para desenvolvimento.');
    initSqlite();
}

const isTransientPgError = (pgErr) => {
    const code = pgErr?.code || '';
    const msg = pgErr?.message || '';
    return code === 'XX000' ||
        code === 'ECONNREFUSED' ||
        code === 'ETIMEDOUT' ||
        code === 'ECONNRESET' ||
        msg.includes('ENOTFOUND') ||
        msg.includes('not found') ||
        msg.includes('timeout');
};

const sanitizeSqliteParams = (params = []) => {
    if (!Array.isArray(params)) return params;
    return params.map((val) => {
        if (val === undefined || val === null) return null;
        if (typeof val === 'boolean') return val ? 1 : 0;
        if (typeof val === 'number') return Number.isFinite(val) ? val : null;
        if (typeof val === 'string' || typeof val === 'bigint' || Buffer.isBuffer(val)) return val;
        if (val instanceof Date) return val.toISOString();
        if (typeof val === 'object') {
            if (typeof val.code === 'string') return val.code;
            try {
                return JSON.stringify(val);
            } catch (_) {
                return String(val);
            }
        }
        return String(val);
    });
};

// Adaptador unificado — mesma interface para Postgres e SQLite
const db = {
    run: async (query, params = []) => {
        try {
            if (USE_POSTGRES) {
                try {
                    let index = 1;
                    const pgQuery = query.replace(/\?/g, () => `$${index++}`);
                    const res = await pool.query(pgQuery, params);
                    return { rowCount: res.rowCount };
                } catch (pgErr) {
                    if (isTransientPgError(pgErr)) {
                        logger.warn(`⚠️ Supabase indisponível (${pgErr.message}). Chaveando permanentemente para SQLite local.`);
                        USE_POSTGRES = false;
                        initSqlite();
                        runSqliteDDL();
                        const stmt = getSqliteDb().prepare(query);
                        const result = stmt.run(sanitizeSqliteParams(params));
                        return { rowCount: result.changes };
                    }
                    throw pgErr;
                }
            } else {
                ensureSqliteDDL();
                const stmt = getSqliteDb().prepare(query);
                const result = stmt.run(sanitizeSqliteParams(params));
                return { rowCount: result.changes };
            }
        } catch (err) {
            logger.error(`❌ Erro no Banco (${USE_POSTGRES ? 'Supabase' : 'SQLite'}): ${err.message}`, { query });
            throw err;
        }
    },
    get: async (query, params = []) => {
        try {
            if (USE_POSTGRES) {
                try {
                    let index = 1;
                    const pgQuery = query.replace(/\?/g, () => `$${index++}`);
                    const res = await pool.query(pgQuery, params);
                    return res.rows[0];
                } catch (pgErr) {
                    if (isTransientPgError(pgErr)) {
                        logger.warn(`⚠️ Supabase indisponível (${pgErr.message}). Chaveando permanentemente para SQLite local.`);
                        USE_POSTGRES = false;
                        initSqlite();
                        runSqliteDDL();
                        const stmt = getSqliteDb().prepare(query);
                        return stmt.get(sanitizeSqliteParams(params));
                    }
                    throw pgErr;
                }
            } else {
                ensureSqliteDDL();
                const stmt = getSqliteDb().prepare(query);
                return stmt.get(sanitizeSqliteParams(params));
            }
        } catch (err) {
            logger.error(`❌ Erro no Banco (GET): ${err.message}`, { query, params });
            throw err;
        }
    },
    all: async (query, params = []) => {
        try {
            if (USE_POSTGRES) {
                try {
                    let index = 1;
                    const pgQuery = query.replace(/\?/g, () => `$${index++}`);
                    const res = await pool.query(pgQuery, params);
                    return res.rows;
                } catch (pgErr) {
                    if (isTransientPgError(pgErr)) {
                        logger.warn(`⚠️ Supabase indisponível (${pgErr.message}). Chaveando permanentemente para SQLite local.`);
                        USE_POSTGRES = false;
                        initSqlite();
                        runSqliteDDL();
                        const stmt = getSqliteDb().prepare(query);
                        return stmt.all(sanitizeSqliteParams(params));
                    }
                    throw pgErr;
                }
            } else {
                ensureSqliteDDL();
                const stmt = getSqliteDb().prepare(query);
                return stmt.all(sanitizeSqliteParams(params));
            }
        } catch (err) {
            logger.error(`❌ Erro no Banco (ALL): ${err.message}`, { query, params });
            throw err;
        }
    }
};

// DDL compatível com ambos os bancos
const DDL = {
    products: `
        CREATE TABLE IF NOT EXISTS products (
            id TEXT PRIMARY KEY,
            title TEXT NOT NULL,
            price REAL NOT NULL,
            link TEXT NOT NULL,
            original_link TEXT,
            image_url TEXT,
            description TEXT,
            coupon TEXT,
            old_price REAL,
            discount_percent INTEGER,
            rating REAL,
            reviews_count INTEGER,
            quality_score REAL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )`,
    queue: `CREATE TABLE IF NOT EXISTS queue (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                product_id TEXT NOT NULL UNIQUE,
                raw_message TEXT NOT NULL,
                formatted_message TEXT NOT NULL,
                status TEXT NOT NULL,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE
           )`,
    queuePostgres: `CREATE TABLE IF NOT EXISTS queue (
                id SERIAL PRIMARY KEY,
                product_id TEXT NOT NULL UNIQUE,
                raw_message TEXT NOT NULL,
                formatted_message TEXT NOT NULL,
                status TEXT NOT NULL,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                CONSTRAINT fk_product FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE
           )`,
    sessions: `
        CREATE TABLE IF NOT EXISTS sessions (
            id TEXT PRIMARY KEY,
            data BLOB NOT NULL,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )`,
    sessionsPostgres: `
        CREATE TABLE IF NOT EXISTS sessions (
            id TEXT PRIMARY KEY,
            data BYTEA NOT NULL,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )`,
    settings: `
        CREATE TABLE IF NOT EXISTS settings (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )`,
    coupons: `
        CREATE TABLE IF NOT EXISTS coupons (
            code TEXT PRIMARY KEY,
            description TEXT,
            rule TEXT,
            category TEXT,
            min_amount REAL DEFAULT 0,
            discount_value REAL,
            discount_type TEXT,
            is_active INTEGER DEFAULT 1,
            source TEXT,
            captured_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )`,
    users: `
        CREATE TABLE IF NOT EXISTS users (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            email TEXT UNIQUE NOT NULL,
            password_hash TEXT NOT NULL,
            role TEXT DEFAULT 'admin',
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )`,
    usersPostgres: `
        CREATE TABLE IF NOT EXISTS users (
            id SERIAL PRIMARY KEY,
            email TEXT UNIQUE NOT NULL,
            password_hash TEXT NOT NULL,
            role TEXT DEFAULT 'admin',
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )`,
    oauthTokens: `
        CREATE TABLE IF NOT EXISTS oauth_tokens (
            id TEXT PRIMARY KEY,
            access_token TEXT NOT NULL,
            refresh_token TEXT NOT NULL,
            token_type TEXT DEFAULT 'bearer',
            expires_at BIGINT NOT NULL,
            user_id TEXT,
            scope TEXT,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )`
};

const runSqliteDDL = () => {
    const sDb = getSqliteDb();
    sDb.exec(DDL.products);
    try {
        sDb.exec('ALTER TABLE products ADD COLUMN original_link TEXT');
        logger.info('🗃️ SQLite: Coluna "original_link" adicionada à tabela products.');
    } catch (e) {}
    try {
        sDb.exec('ALTER TABLE products ADD COLUMN coupon TEXT');
        logger.info('🗃️ SQLite: Coluna "coupon" adicionada à tabela products.');
    } catch (e) {}
    try {
        sDb.exec('ALTER TABLE products ADD COLUMN old_price REAL');
        logger.info('🗃️ SQLite: Coluna "old_price" adicionada à tabela products.');
    } catch (e) {}
    try {
        sDb.exec('ALTER TABLE products ADD COLUMN discount_percent INTEGER');
        logger.info('🗃️ SQLite: Coluna "discount_percent" adicionada à tabela products.');
    } catch (e) {}
    try {
        sDb.exec('ALTER TABLE products ADD COLUMN rating REAL');
        logger.info('🗃️ SQLite: Coluna "rating" adicionada à tabela products.');
    } catch (e) {}
    try {
        sDb.exec('ALTER TABLE products ADD COLUMN reviews_count INTEGER');
        logger.info('🗃️ SQLite: Coluna "reviews_count" adicionada à tabela products.');
    } catch (e) {}
    try {
        sDb.exec('ALTER TABLE products ADD COLUMN quality_score REAL');
        logger.info('🗃️ SQLite: Coluna "quality_score" adicionada à tabela products.');
    } catch (e) {}
    sDb.exec(DDL.queue);
    try {
        const schema = sDb.prepare("SELECT sql FROM sqlite_master WHERE name = 'queue'").get();
        if (schema && schema.sql && schema.sql.includes('CHECK')) {
            logger.info('🗃️ SQLite: Detectada restrição CHECK antiga na tabela "queue". Iniciando migração...');
            sDb.exec('ALTER TABLE queue RENAME TO queue_old');
            sDb.exec(DDL.queue);
            sDb.exec(`
                INSERT INTO queue (id, product_id, raw_message, formatted_message, status, created_at, updated_at)
                SELECT id, product_id, raw_message, formatted_message, status, created_at, updated_at FROM queue_old
            `);
            sDb.exec('DROP TABLE queue_old');
            logger.info('🗃️ SQLite: Migração da tabela "queue" concluída com sucesso (restrição CHECK removida).');
        }
    } catch (migErr) {
        logger.error('🗃️ SQLite: Erro ao migrar tabela "queue": ' + migErr.message);
    }
    sDb.exec(DDL.sessions);
    sDb.exec(DDL.settings);
    sDb.exec(DDL.coupons);
    sDb.exec(DDL.users);
    sDb.exec(DDL.oauthTokens);
    try {
        sDb.exec('CREATE INDEX IF NOT EXISTS idx_coupons_active ON coupons(is_active)');
    } catch (e) {}
    try {
        sDb.exec('CREATE INDEX IF NOT EXISTS idx_users_email ON users(email)');
    } catch (e) {}
};

const ensureSqliteDDL = () => {
    if (!sqliteDdlExecuted) {
        sqliteDdlExecuted = true;
        runSqliteDDL();
    }
};

const runInitializeDB = async () => {
    try {
        if (USE_POSTGRES) {
            try {
                logger.info('Conectando ao Supabase (PostgreSQL)...');
                await pool.query('SELECT 1');
                
                await pool.query(DDL.products);
                try {
                    await pool.query('ALTER TABLE products ADD COLUMN original_link TEXT');
                    logger.info('🐘 Postgres: Coluna "original_link" adicionada à tabela products.');
                } catch (e) {}
                try {
                    await pool.query('ALTER TABLE products ADD COLUMN coupon TEXT');
                    logger.info('🐘 Postgres: Coluna "coupon" adicionada à tabela products.');
                } catch (e) {}
                try {
                    await pool.query('ALTER TABLE products ADD COLUMN old_price REAL');
                    logger.info('🐘 Postgres: Coluna "old_price" adicionada à tabela products.');
                } catch (e) {}
                try {
                    await pool.query('ALTER TABLE products ADD COLUMN discount_percent INTEGER');
                    logger.info('🐘 Postgres: Coluna "discount_percent" adicionada à tabela products.');
                } catch (e) {}
                try {
                    await pool.query('ALTER TABLE products ADD COLUMN rating REAL');
                    logger.info('🐘 Postgres: Coluna "rating" adicionada à tabela products.');
                } catch (e) {}
                try {
                    await pool.query('ALTER TABLE products ADD COLUMN reviews_count INTEGER');
                    logger.info('🐘 Postgres: Coluna "reviews_count" adicionada à tabela products.');
                } catch (e) {}
                try {
                    await pool.query('ALTER TABLE products ADD COLUMN quality_score REAL');
                    logger.info('🐘 Postgres: Coluna "quality_score" adicionada à tabela products.');
                } catch (e) {}
                await pool.query(DDL.queuePostgres);
                await pool.query(DDL.sessionsPostgres);
                await pool.query(DDL.settings);
                await pool.query(DDL.coupons);
                await pool.query(DDL.usersPostgres);
                await pool.query(DDL.oauthTokens);
                try {
                    await pool.query('CREATE INDEX IF NOT EXISTS idx_coupons_active ON coupons(is_active)');
                } catch (e) {}
                try {
                    await pool.query('CREATE INDEX IF NOT EXISTS idx_users_email ON users(email)');
                } catch (e) {}
            } catch (pgErr) {
                logger.error(`❌ Erro ao conectar/inicializar Postgres (${pgErr.message}). Fazendo fallback para SQLite local...`);
                USE_POSTGRES = false;
                initSqlite();
                runSqliteDDL();
            }
        } else {
            runSqliteDDL();
        }

        try {
            const cleanupCouponsQuery = `
                DELETE FROM coupons 
                WHERE code IN ('COM', 'SEM', 'PARA', 'PRA', 'POR', 'DE', 'DO', 'DA', 'DOS', 'DAS', 'OFF', 'DESCONTO', 'CUPOM', 'FRETE', 'REAIS', 'GRATIS', 'PRODUTO', 'OFERTA', 'CASA15', 'VALE20', 'ELETRO50', 'TECH10', 'UPGRADE20', 'APP10', 'VEMPROAPP') 
                   OR LENGTH(code) < 3;
            `;
            const cleanupProductsQuery = `
                UPDATE products 
                SET coupon = '' 
                WHERE coupon IN ('COM', 'SEM', 'PARA', 'PRA', 'POR', 'DE', 'DO', 'DA', 'DOS', 'DAS', 'OFF', 'DESCONTO', 'CUPOM', 'FRETE', 'REAIS', 'GRATIS', 'PRODUTO', 'OFERTA', 'CASA15', 'VALE20', 'ELETRO50', 'TECH10', 'UPGRADE20', 'APP10', 'VEMPROAPP') 
                   OR LENGTH(coupon) < 3;
            `;
            const cleanupSeedQueueQuery = `
                DELETE FROM queue WHERE product_id IN (
                    'MLB52595849', 'MLB3735233072', 'MLB500', 'MLB3455211591', 'MLB5188426815', '3', 'MLB46220740', 'MLB5333799729'
                ) OR product_id IN (
                    SELECT id FROM products WHERE original_link LIKE '%meli.la/2CQRTt7%' 
                       OR original_link LIKE '%meli.la/2drHMKg%' 
                       OR original_link LIKE '%meli.la/1nUFnSV%' 
                       OR original_link LIKE '%meli.la/2jKmC4s%'
                       OR original_link LIKE '%meli.la/2chC1oF%'
                       OR original_link LIKE '%meli.la/1EG8t5F%'
                );
            `;
            const cleanupSeedProductsQuery = `
                DELETE FROM products WHERE id IN (
                    'MLB52595849', 'MLB3735233072', 'MLB500', 'MLB3455211591', 'MLB5188426815', '3', 'MLB46220740', 'MLB5333799729'
                ) OR original_link LIKE '%meli.la/2CQRTt7%' 
                   OR original_link LIKE '%meli.la/2drHMKg%' 
                   OR original_link LIKE '%meli.la/1nUFnSV%' 
                   OR original_link LIKE '%meli.la/2jKmC4s%'
                   OR original_link LIKE '%meli.la/2chC1oF%'
                   OR original_link LIKE '%meli.la/1EG8t5F%';
            `;
            const cleanupAccessoriesQuery = `
                DELETE FROM queue WHERE product_id IN (
                    SELECT id FROM products WHERE 
                       (LOWER(title) LIKE '%suporte%' AND (LOWER(title) LIKE '%controle%' OR LOWER(title) LIKE '%ps5%' OR LOWER(title) LIKE '%ps4%' OR LOWER(title) LIKE '%dualsense%'))
                    OR (LOWER(title) LIKE '%porta base%')
                    OR (LOWER(title) LIKE '%capa%' AND (LOWER(title) LIKE '%controle%' OR LOWER(title) LIKE '%iphone%' OR LOWER(title) LIKE '%galaxy%'))
                    OR (LOWER(title) LIKE '%pelicula%' OR LOWER(title) LIKE '%película%')
                    OR (LOWER(title) LIKE '%skin%' AND (LOWER(title) LIKE '%ps5%' OR LOWER(title) LIKE '%playstation%'))
                    OR (LOWER(title) LIKE '%dissipador%' AND (LOWER(title) LIKE '%ram%' OR LOWER(title) LIKE '%ddr%' OR LOWER(title) LIKE '%ssd%' OR LOWER(title) LIKE '%nvme%'))
                    OR (LOWER(title) LIKE '%thermal pad%')
                    OR (LOWER(title) LIKE '%assoalho%' OR LOWER(title) LIKE '%pampa%' OR LOWER(title) LIKE '%carpete assoalho%')
                    OR (LOWER(title) LIKE '%tapete%' AND (LOWER(title) LIKE '%carro%' OR LOWER(title) LIKE '%ford%' OR LOWER(title) LIKE '%fiat%' OR LOWER(title) LIKE '%gol%' OR LOWER(title) LIKE '%palio%'))
                    OR (LOWER(title) LIKE '%mini caixinha%' OR LOWER(title) LIKE '%caixinha de som%3w%' OR LOWER(title) LIKE '%caixa de som%3w%')
                    OR (LOWER(title) LIKE '%jornalismo%' OR LOWER(title) LIKE '%reportagem%' OR LOWER(title) LIKE '%repórter%' OR LOWER(title) LIKE '%reporter%' OR LOWER(title) LIKE '%entrevista%')
                );
            `;
            const cleanupObsoleteHardwareQuery = `
                DELETE FROM queue WHERE product_id IN (
                    SELECT id FROM products WHERE 
                       LOWER(title) LIKE '%rx 580%'
                    OR LOWER(title) LIKE '%rx 570%'
                    OR LOWER(title) LIKE '%rx 560%'
                    OR LOWER(title) LIKE '%rx 550%'
                    OR LOWER(title) LIKE '%rx 480%'
                    OR LOWER(title) LIKE '%rx 470%'
                    OR LOWER(title) LIKE '%h61%'
                    OR LOWER(title) LIKE '%h81%'
                    OR LOWER(title) LIKE '%b75%'
                    OR LOWER(title) LIKE '%x79%'
                    OR LOWER(title) LIKE '%x99%'
                    OR LOWER(title) LIKE '%lga 775%'
                    OR LOWER(title) LIKE '%lga 1155%'
                    OR LOWER(title) LIKE '%lga 1150%'
                    OR LOWER(title) LIKE '%lga 1156%'
                    OR LOWER(title) LIKE '%gt 710%'
                    OR LOWER(title) LIKE '%gt 730%'
                    OR LOWER(title) LIKE '%gtx 750%'
                    OR LOWER(title) LIKE '%ddr3%'
                    OR LOWER(title) LIKE '%ddr2%'
                    OR LOWER(title) LIKE '%core 2 duo%'
                    OR LOWER(title) LIKE '%core 2 quad%'
                    OR LOWER(title) LIKE '%i7 3770%'
                    OR LOWER(title) LIKE '%i7-3770%'
                    OR LOWER(title) LIKE '%i7 4770%'
                    OR LOWER(title) LIKE '%i3-7100%'
                    OR LOWER(title) LIKE '%i5 3470%'
                    OR LOWER(title) LIKE '%i5 2400%'
                    OR (LOWER(title) LIKE '%ssd%' AND (LOWER(title) LIKE '%120gb%' OR LOWER(title) LIKE '%128gb%' OR LOWER(title) LIKE '%120 gb%' OR LOWER(title) LIKE '%128 gb%'))
                );
            `;
            const cleanupNicheMismatchQuery = `
                DELETE FROM queue WHERE product_id IN (
                    SELECT id FROM products WHERE 
                       (description = 'casa' AND (
                           LOWER(title) LIKE '%placa mae%' OR LOWER(title) LIKE '%placa-mãe%' OR LOWER(title) LIKE '%placa mãe%'
                        OR LOWER(title) LIKE '%placa de video%' OR LOWER(title) LIKE '%placa de vídeo%'
                        OR LOWER(title) LIKE '%rtx %' OR LOWER(title) LIKE '%gtx %' OR LOWER(title) LIKE '%radeon%'
                        OR LOWER(title) LIKE '%ryzen%' OR LOWER(title) LIKE '%intel core%' OR LOWER(title) LIKE '%memoria ram%'
                        OR LOWER(title) LIKE '%water cooler%' OR LOWER(title) LIKE '%pc gamer%' OR LOWER(title) LIKE '%gabinete gamer%'
                       ))
                    OR (description = 'pc_gamer' AND (
                           LOWER(title) LIKE '%air fryer%' OR LOWER(title) LIKE '%fritadeira%'
                        OR LOWER(title) LIKE '%liquidificador%' OR LOWER(title) LIKE '%batedeira%'
                        OR LOWER(title) LIKE '%panela%' OR LOWER(title) LIKE '%cooktop%' OR LOWER(title) LIKE '%fogao%'
                        OR LOWER(title) LIKE '%micro-ondas%' OR LOWER(title) LIKE '%aspirador%'
                       ))
                );
            `;
            const expireCouponsQuery = `
                UPDATE coupons 
                SET is_active = 0 
                WHERE is_active = 1 AND updated_at < ${USE_POSTGRES ? "NOW() - INTERVAL '24 hours'" : "datetime('now', '-24 hours')"};
            `;
            if (USE_POSTGRES && pool) {
                await pool.query(cleanupCouponsQuery);
                await pool.query(cleanupProductsQuery);
                await pool.query(cleanupSeedQueueQuery);
                await pool.query(cleanupSeedProductsQuery);
                await pool.query(cleanupAccessoriesQuery);
                await pool.query(cleanupObsoleteHardwareQuery);
                await pool.query(cleanupNicheMismatchQuery);
                await pool.query(expireCouponsQuery);
            } else {
                const sDb = getSqliteDb();
                sDb.exec(cleanupCouponsQuery);
                sDb.exec(cleanupProductsQuery);
                sDb.exec(cleanupSeedQueueQuery);
                sDb.exec(cleanupSeedProductsQuery);
                sDb.exec(cleanupAccessoriesQuery);
                sDb.exec(cleanupObsoleteHardwareQuery);
                sDb.exec(cleanupNicheMismatchQuery);
                sDb.exec(expireCouponsQuery);
            }
        } catch (cleanErr) {}

        dbInitialized = true;
        logger.info('✅ Banco de dados inicializado com sucesso.');
    } catch (err) {
        logger.error('❌ Erro ao inicializar banco de dados:', err.message);
        throw err;
    }
};

const initializeDB = () => {
    dbInitPromise = runInitializeDB().catch((err) => {
        dbInitPromise = null;
        throw err;
    });
    return dbInitPromise;
};

const waitUntilReady = async (timeoutMs = 5000) => {
    if (dbInitialized) return true;
    if (!USE_POSTGRES) {
        ensureSqliteDDL();
        dbInitialized = true;
        return true;
    }
    if (!dbInitPromise) {
        initializeDB().catch(() => {});
    }
    if (dbInitPromise) {
        await Promise.race([
            dbInitPromise.catch(() => {}),
            new Promise((resolve) => setTimeout(resolve, timeoutMs))
        ]);
    }
    return dbInitialized;
};

const saveSessionFile = async (id, data) => {
    try {
        if (USE_POSTGRES) {
            const query = 'INSERT INTO sessions (id, data, updated_at) VALUES ($1, $2, CURRENT_TIMESTAMP) ON CONFLICT (id) DO UPDATE SET data = $2, updated_at = CURRENT_TIMESTAMP';
            await pool.query(query, [id, data]);
        } else {
            const stmt = getSqliteDb().prepare('INSERT OR REPLACE INTO sessions (id, data, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)');
            stmt.run(id, data);
        }
    } catch (err) {
        logger.warn(`Falha ao salvar sessão ${id}:`, err.message);
    }
};

const deleteSessionFile = async (id) => {
    try {
        if (USE_POSTGRES) {
            await pool.query('DELETE FROM sessions WHERE id = $1', [id]);
        } else {
            getSqliteDb().prepare('DELETE FROM sessions WHERE id = ?').run(id);
        }
    } catch (err) {
        logger.warn(`Falha ao deletar sessão ${id}:`, err.message);
    }
};

const getAllSessionFiles = async () => {
    try {
        if (USE_POSTGRES) {
            const res = await pool.query('SELECT id, data FROM sessions');
            return res.rows;
        } else {
            return getSqliteDb().prepare('SELECT id, data FROM sessions').all();
        }
    } catch (err) {
        logger.warn('Falha ao recuperar sessões:', err.message);
        return [];
    }
};

module.exports = { db, pool, initializeDB, waitUntilReady, saveSessionFile, deleteSessionFile, getAllSessionFiles, isPostgres: () => USE_POSTGRES };
