const couponFetcher = require('../src/services/couponFetcher.service');
const repository = require('../src/database/repository');

describe('CouponFetcher Service & Daily Expiration', () => {
  afterEach(async () => {
    await couponFetcher.setActiveDailyCoupon(null);
    jest.restoreAllMocks();
  });

  test('deve definir e recuperar o cupom ativo para o dia de hoje', async () => {
    await couponFetcher.setActiveDailyCoupon('CUPOMHOJE10');
    const active = await couponFetcher.getActiveDailyCoupon();
    expect(active).toBe('CUPOMHOJE10');
  });

  test('deve rejeitar cupons bloqueados como TUDOPARACASA', async () => {
    const success = await couponFetcher.setActiveDailyCoupon('TUDOPARACASA');
    expect(success).toBe(false);
    const active = await couponFetcher.getActiveDailyCoupon();
    expect(active).toBeNull();
  });

  test('resolveCouponForProduct deve priorizar cupom manual ativo do dia', async () => {
    await couponFetcher.setActiveDailyCoupon('CUPOMTOP20');
    const mockProduct = {
      title: 'Fritadeira Air Fryer',
      price: 299,
      coupon: 'MELI10'
    };

    const resolved = await couponFetcher.resolveCouponForProduct(mockProduct);
    expect(resolved?.code || resolved).toBe('CUPOMTOP20');
  });

  test('resolveCouponForProduct deve retornar null se não houver cupom manual e produto não tiver cupom', async () => {
    await couponFetcher.setActiveDailyCoupon(null);
    jest.spyOn(repository, 'getActiveCoupons').mockResolvedValue([]);

    const mockProduct = {
      title: 'Fritadeira Air Fryer',
      price: 299
    };

    const resolved = await couponFetcher.resolveCouponForProduct(mockProduct);
    expect(resolved).toBeNull();
  });

  test('resolveCouponForProduct deve ignorar se produto tiver TUDOPARACASA', async () => {
    await couponFetcher.setActiveDailyCoupon(null);
    jest.spyOn(repository, 'getActiveCoupons').mockResolvedValue([]);

    const mockProduct = {
      title: 'Fritadeira Air Fryer',
      price: 299,
      coupon: 'TUDOPARACASA'
    };

    const resolved = await couponFetcher.resolveCouponForProduct(mockProduct);
    expect(resolved).toBeNull();
  });

  test('deve permitir desativar o cupom manual', async () => {
    await couponFetcher.setActiveDailyCoupon('TESTE123');
    let active = await couponFetcher.getActiveDailyCoupon();
    expect(active).toBe('TESTE123');

    await couponFetcher.setActiveDailyCoupon(null);
    active = await couponFetcher.getActiveDailyCoupon();
    expect(active).toBeNull();
  });

  test('extractCouponCode deve extrair cupons de strings complexas e rejeitar preposições e falsos positivos', () => {
    expect(couponFetcher.extractCouponCode('Cupom OBA10')).toBe('OBA10');
    expect(couponFetcher.extractCouponCode('código: FESTA20')).toBe('FESTA20');
    expect(couponFetcher.extractCouponCode('PROMO50')).toBe('PROMO50');
    expect(couponFetcher.extractCouponCode('TUDOPARACASA')).toBeNull();
    expect(couponFetcher.extractCouponCode('R$ 20 OFF')).toBeNull();

    // Casos do bug do usuário (Cupom diário: COM)
    expect(couponFetcher.extractCouponCode('Cupom com 15% OFF')).toBeNull();
    expect(couponFetcher.extractCouponCode('Cupom com desconto')).toBeNull();
    expect(couponFetcher.extractCouponCode('Com cupom R$ 20 OFF')).toBeNull();
    expect(couponFetcher.extractCouponCode('COM')).toBeNull();
    expect(couponFetcher.extractCouponCode('SEM')).toBeNull();
    expect(couponFetcher.extractCouponCode('PRA')).toBeNull();
    expect(couponFetcher.extractCouponCode('POR')).toBeNull();

    // Deve extrair quando houver código real após preposição
    expect(couponFetcher.extractCouponCode('Cupom com código CASA15')).toBe('CASA15');
    expect(couponFetcher.extractCouponCode('Use o cupom CASA15')).toBe('CASA15');
    expect(couponFetcher.extractCouponCode('Cupom de 15% OFF: CASA15')).toBe('CASA15');
  });

  test('isValidRealCouponCode deve rejeitar palavras comuns de 3 letras e stopwords', () => {
    expect(couponFetcher.isValidRealCouponCode('COM')).toBe(false);
    expect(couponFetcher.isValidRealCouponCode('SEM')).toBe(false);
    expect(couponFetcher.isValidRealCouponCode('PRA')).toBe(false);
    expect(couponFetcher.isValidRealCouponCode('POR')).toBe(false);
    expect(couponFetcher.isValidRealCouponCode('DE')).toBe(false);
    expect(couponFetcher.isValidRealCouponCode('OFF')).toBe(false);
    expect(couponFetcher.isValidRealCouponCode('DESCONTO')).toBe(false);
    expect(couponFetcher.isValidRealCouponCode('CASA')).toBe(false);
    expect(couponFetcher.isValidRealCouponCode('LAR')).toBe(false);

    expect(couponFetcher.isValidRealCouponCode('CASA15')).toBe(true);
    expect(couponFetcher.isValidRealCouponCode('TECH10')).toBe(true);
    expect(couponFetcher.isValidRealCouponCode('VEMPROAPP')).toBe(true);
  });

  test('parsePromobitNextData deve extrair cupons aprovados e vigentes do Mercado Livre', () => {
    const futureDate = new Date(Date.now() + 86400000).toISOString();
    const pastDate = new Date(Date.now() - 86400000).toISOString();
    const nextData = {
      props: {
        pageProps: {
          coupons: [
            {
              couponId: 1,
              couponCode: 'MELI12',
              couponDiscount: '12% OFF',
              couponTitle: '12% OFF em Casa e Cozinha',
              couponInstructions: 'Válido acima de R$ 99.',
              couponStatusName: 'APPROVED',
              storeSlug: 'mercado-livre',
              couponUntil: futureDate
            },
            {
              couponId: 2,
              couponCode: 'EXPIRADO10',
              couponDiscount: '10% OFF',
              couponStatusName: 'APPROVED',
              storeSlug: 'mercado-livre',
              couponUntil: pastDate
            },
            {
              couponId: 3,
              couponCode: 'OUTRALOJA15',
              couponDiscount: '15% OFF',
              couponStatusName: 'APPROVED',
              storeSlug: 'amazon',
              couponUntil: futureDate
            }
          ]
        }
      }
    };
    const html = `<html><body><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(nextData)}</script></body></html>`;
    const parsed = couponFetcher.parsePromobitNextData(html);
    expect(parsed).toHaveLength(1);
    expect(parsed[0].code).toBe('MELI12');
    expect(parsed[0].discountValue).toBe(12);
    expect(parsed[0].discountType).toBe('percentage');
    expect(parsed[0].minAmount).toBe(99);
    expect(parsed[0].category).toBe('casa');
    expect(parsed[0].source).toBe('promobit_ml');
  });

  test('resolveCouponForProduct não deve chutar cupom de agregador em produto sem cupom próprio', async () => {
    await couponFetcher.setActiveDailyCoupon(null);
    const resWithoutCoupon = await couponFetcher.resolveCouponForProduct({
      title: 'Fritadeira Air Fryer Electrolux 5L',
      price: 399
    });
    expect(resWithoutCoupon).toBeNull();

    const resWithListingCoupon = await couponFetcher.resolveCouponForProduct({
      title: 'Fritadeira Air Fryer Electrolux 5L',
      price: 399,
      coupon: 'MELI15'
    });
    expect(resWithListingCoupon).not.toBeNull();
    expect(resWithListingCoupon.code).toBe('MELI15');
    expect(resWithListingCoupon.source).toBe('product_announcement');
  });
});
