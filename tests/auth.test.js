const os = require('os');
const path = require('path');
const fs = require('fs');
const request = require('supertest');

const testDbPath = path.join(os.tmpdir(), `ml_auth_test_${Date.now()}_${Math.random().toString(36).slice(2)}.sqlite`);

process.env.NODE_ENV = 'test';
process.env.DATABASE_URL = '';
process.env.DB_PATH = testDbPath;
process.env.ADMIN_USER = 'admin-sec@test.local';
process.env.ADMIN_PASS = 'SecTestPass!987';
process.env.SESSION_SECRET = 'test_session_secret_0123456789abcdef';
process.env.WEBHOOK_SECRET = 'wh_test_secret_123456';

const { initializeDB } = require('../src/database/init');
const whatsappPublisher = require('../src/publishers/whatsapp.publisher');
const app = require('../src/app');

describe('Segurança, Autenticação e Contratos HTTP do Dashboard', () => {
  beforeAll(async () => {
    await initializeDB();
    jest.spyOn(whatsappPublisher, 'disconnectAndResetSession').mockResolvedValue(true);
    jest.spyOn(whatsappPublisher, 'getDestinationInfo').mockResolvedValue({
      id: '123@g.us',
      name: 'Grupo Teste',
      type: 'group',
      destinations: [{ id: '123@g.us', name: 'Grupo Teste', type: 'group' }],
      count: 1
    });
  });

  afterAll(() => {
    jest.restoreAllMocks();
    try {
      if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath);
    } catch (e) {}
  });

  test('GET /health responde 200 sem exigir autenticação', async () => {
    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('OK');
  });

  test('GET /api/queue bloqueia acesso anônimo com HTTP 401', async () => {
    const res = await request(app).get('/api/queue').set('Accept', 'application/json');
    expect(res.status).toBe(401);
  });

  test('GET /auth/refresh exige autenticação (não fica exposto em PUBLIC_PATHS)', async () => {
    const res = await request(app).get('/auth/refresh').set('Accept', 'application/json');
    expect(res.status).toBe(401);
  });

  test('GET /qr redireciona visitante sem sessão para /login', async () => {
    const res = await request(app).get('/qr');
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/login');
  });

  test('POST /register cria administrador inicial e bloqueia segundo cadastro com HTTP 403', async () => {
    const firstRes = await request(app)
      .post('/register')
      .set('Accept', 'application/json')
      .send({ username: 'owner@test.local', password: 'StrongPassword!123', confirmPassword: 'StrongPassword!123' });

    expect(firstRes.status).toBe(200);
    expect(firstRes.body.success).toBe(true);
    expect(firstRes.headers['set-cookie']).toBeDefined();

    const secondRes = await request(app)
      .post('/register')
      .set('Accept', 'application/json')
      .send({ username: 'attacker@test.local', password: 'StrongPassword!123', confirmPassword: 'StrongPassword!123' });

    expect(secondRes.status).toBe(403);
    expect(secondRes.body.success).toBe(false);

    const statusRes = await request(app).get('/api/auth/status');
    expect(statusRes.status).toBe(200);
    expect(statusRes.body.hasUsers).toBe(true);
    expect(statusRes.body.count).toBe(1);

    const loginRes = await request(app)
      .post('/login')
      .set('Accept', 'application/json')
      .send({ username: 'owner@test.local', password: 'StrongPassword!123' });

    expect(loginRes.status).toBe(200);
    expect(loginRes.body.success).toBe(true);
    expect(loginRes.headers['set-cookie']).toBeDefined();

    const sessionCookie = loginRes.headers['set-cookie'][0].split(';')[0];
    const qrWithCookie = await request(app)
      .get('/qr')
      .set('Cookie', sessionCookie);
    expect(qrWithCookie.status).toBe(200);
  });

  test('Basic Auth acessa /api/auth/me e renderiza HTML em GET /qr', async () => {
    const meRes = await request(app)
      .get('/api/auth/me')
      .auth('admin-sec@test.local', 'SecTestPass!987');

    expect(meRes.status).toBe(200);
    expect(meRes.body.email).toBe('admin-sec@test.local');

    const dashRes = await request(app)
      .get('/qr')
      .auth('admin-sec@test.local', 'SecTestPass!987');

    expect(dashRes.status).toBe(200);
    expect(dashRes.headers['content-type']).toContain('text/html');
    expect(dashRes.text).toContain('btn-ml-auth');
    expect(dashRes.text).toContain('credentials-modal');
    expect(dashRes.text).toContain('confirm-modal');
  });

  test('GET /api/database/clear não existe mais e POST /api/database/clear exige auth e funciona', async () => {
    const getRes = await request(app)
      .get('/api/database/clear')
      .auth('admin-sec@test.local', 'SecTestPass!987');
    expect(getRes.status).toBe(404);

    const postRes = await request(app)
      .post('/api/database/clear')
      .auth('admin-sec@test.local', 'SecTestPass!987')
      .send({});
    expect(postRes.status).toBe(200);
    expect(postRes.body.success).toBe(true);
  });

  test('POST /whatsapp/reset exige método POST autenticado', async () => {
    const unauth = await request(app).post('/whatsapp/reset').set('Accept', 'application/json');
    expect(unauth.status).toBe(401);

    const authRes = await request(app)
      .post('/whatsapp/reset')
      .auth('admin-sec@test.local', 'SecTestPass!987')
      .send({});
    expect(authRes.status).toBe(200);
    expect(authRes.body.success).toBe(true);
    expect(whatsappPublisher.disconnectAndResetSession).toHaveBeenCalled();
  });

  test('POST /api/auth/change-credentials valida tamanho de senha, renomeia usuário e permite login com novas credenciais', async () => {
    const shortRes = await request(app)
      .post('/api/auth/change-credentials')
      .auth('owner@test.local', 'StrongPassword!123')
      .send({ newEmail: 'owner@test.local', newPassword: '123' });
    expect(shortRes.status).toBe(400);

    const okRes = await request(app)
      .post('/api/auth/change-credentials')
      .auth('owner@test.local', 'StrongPassword!123')
      .send({ newEmail: 'owner-updated@test.local', newPassword: 'NewStrongPassword!2026' });
    expect(okRes.status).toBe(200);
    expect(okRes.body.success).toBe(true);
    expect(okRes.body.email).toBe('owner-updated@test.local');

    const newLoginRes = await request(app)
      .post('/login')
      .set('Accept', 'application/json')
      .send({ username: 'owner-updated@test.local', password: 'NewStrongPassword!2026' });
    expect(newLoginRes.status).toBe(200);
    expect(newLoginRes.body.success).toBe(true);

    const oldLoginRes = await request(app)
      .post('/login')
      .set('Accept', 'application/json')
      .send({ username: 'owner@test.local', password: 'StrongPassword!123' });
    expect(oldLoginRes.status).toBe(401);

    const emailOnlyEnvRes = await request(app)
      .post('/api/auth/change-credentials')
      .auth('admin-sec@test.local', 'SecTestPass!987')
      .send({ newEmail: 'env-persisted@test.local' });
    expect(emailOnlyEnvRes.status).toBe(200);
    expect(emailOnlyEnvRes.body.email).toBe('env-persisted@test.local');

    const envPersistedLogin = await request(app)
      .post('/login')
      .set('Accept', 'application/json')
      .send({ username: 'env-persisted@test.local', password: 'SecTestPass!987' });
    expect(envPersistedLogin.status).toBe(200);
    expect(envPersistedLogin.body.success).toBe(true);
  });

  test('POST /webhook valida WEBHOOK_SECRET e /auth/callback escapa XSS', async () => {
    const noSecret = await request(app).post('/webhook').send({ topic: 'questions' });
    expect(noSecret.status).toBe(401);

    const withSecret = await request(app)
      .post('/webhook')
      .set('x-webhook-secret', 'wh_test_secret_123456')
      .send({ topic: 'orders' });
    expect(withSecret.status).toBe(200);

    const xssRes = await request(app).get('/auth/callback?error=%3Cscript%3Ealert(1)%3C%2Fscript%3E');
    expect(xssRes.status).toBe(400);
    expect(xssRes.text).not.toContain('<script>alert(1)</script>');
    expect(xssRes.text).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
  });
});
