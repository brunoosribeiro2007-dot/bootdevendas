const formatterService = require('../src/services/formatter.service');

describe('Formatter Service', () => {
  test('generateFormattedMessage should include correct clean message fields for Mercado Livre', async () => {
    const productWithPromo = {
      title: 'Smartphone Test',
      price: 1999.99,
      link: 'http://test.com',
      imageUrl: 'http://image.com',
      oldPrice: 2499.99,
      discountPercent: 20,
      coupon: 'CUPOM50'
    };
    
    const msg = await formatterService.generateFormattedMessage(productWithPromo);
    expect(msg).toContain(productWithPromo.title);
    expect(msg).toContain('R$ 1999,99');
    expect(msg).toContain('*CUPOM50*');
    expect(msg).toContain('🛒 Link:');
  });

  test('generateFormattedMessage should format integer prices and headlines like TRICO PRA FICAR NO ESTILO', async () => {
    const productIntegerPrice = {
      title: 'Camiseta Tricô Modal Canelada',
      price: 55,
      link: 'https://meli.la/2bsigWb',
      imageUrl: 'http://image.com/trico.jpg',
      coupon: 'MELHORCUPOM'
    };

    const msg = await formatterService.generateFormattedMessage(productIntegerPrice);
    expect(msg).toContain('Camiseta Tricô Modal Canelada');
    expect(msg).toContain('R$ 55');
    expect(msg).toContain('*MELHORCUPOM*');
    expect(msg).toContain('https://meli.la/2bsigWb');
  });

  test('generateHeadline should not misclassify "elétrico" as tricô', () => {
    const title = 'Bebedouro de mesa Cadence gela água refrigerado elétrico galão aguô BEB110 branco';
    const headline = formatterService.generateHeadline(title);
    expect(headline).not.toContain('TRICO');
    expect(headline).toBe('PURIFICADOR DE ÁGUA EM PROMOÇÃO');
  });

  test('generateFormattedMessage should extract and link coupon code from text like "Cupom DESCONTO10"', async () => {
    const productWithTextCoupon = {
      title: 'Bebedouro de mesa Cadence gela água refrigerado elétrico galão aguô BEB110 branco',
      price: 348.23,
      link: 'https://meli.la/2cvajqho',
      imageUrl: 'http://image.com/bebedouro.jpg',
      coupon: 'Cupom DESCONTO10'
    };

    const msg = await formatterService.generateFormattedMessage(productWithTextCoupon);
    expect(msg).not.toContain('TRICO');
    expect(msg).toContain('PURIFICADOR DE ÁGUA EM PROMOÇÃO');
    expect(msg).toContain('*DESCONTO10*');
  });

  test('cleanProductTitle and generateHeadline should simplify RAM title and headline', () => {
    const rawTitle = 'Memoria Mancer Lumina, Rgb, 8gb (1x8gb), Ddr4, 3200mhz, Cl19';
    const headline = formatterService.generateHeadline(rawTitle);
    const cleaned = formatterService.cleanProductTitle(rawTitle);

    expect(headline).toBe('MEMÓRIA RAM EM PROMOÇÃO');
    expect(cleaned).not.toContain('(1x8gb)');
    expect(cleaned).not.toContain(',');
    expect(cleaned).toBe('Memoria Mancer Lumina Rgb 8gb Ddr4 3200mhz Cl19');
  });

  test('generateHeadline should not call a controller stand "CONTROLE PS5"', () => {
    const standTitle = 'Suporte Duplo Para Controles De Ps5 Ps4 Porta Base Dualsense';
    const headline = formatterService.generateHeadline(standTitle);
    expect(headline).not.toContain('CONTROLE PS5');
    expect(headline).toBe('SUPORTE PARA CONTROLES');
  });

  test('generateHeadline should not call a RAM dissipator "MEMÓRIA RAM EM PROMOÇÃO"', () => {
    const dissipatorTitle = 'Dissipador De Memória Ram Ddr3/ddr4/ddr5 + Thermal Pad';
    const headline = formatterService.generateHeadline(dissipatorTitle);
    expect(headline).not.toBe('MEMÓRIA RAM EM PROMOÇÃO');
  });

  test('formatLink nunca deve retornar fallback ?matt_tool= para links Mercado Livre quando cookies estão ausentes', async () => {
    const mlUrl = 'https://www.mercadolivre.com.br/ssd-kingston-1tb/p/MLB987654';
    const cookieSpy = jest.spyOn(formatterService, 'getCookieSources').mockReturnValueOnce([]);

    const formatted = await formatterService.formatLink(mlUrl);

    cookieSpy.mockRestore();
    expect(formatted).toBeNull();
  });

  test('formatLink deve gerar link oficial meli.la quando API direta retorna short_url e bloquear ?matt_tool= em generateFormattedMessage', async () => {
    const axios = require('axios');
    const cookieSpy = jest.spyOn(formatterService, 'getCookieSources').mockReturnValueOnce([
      { label: 'test-cookie', header: 'cp=abc; _csrf=csrf_token_xyz' }
    ]);

    const postSpy = jest.spyOn(axios, 'post').mockResolvedValueOnce({
      data: { urls: [{ short_url: 'https://meli.la/2AbCdEf' }] }
    });

    const formatted = await formatterService.formatLink('https://www.mercadolivre.com.br/teclado-mecanico/p/MLB554433');
    postSpy.mockRestore();
    cookieSpy.mockRestore();

    expect(formatted).toBe('https://meli.la/2AbCdEf');
    await expect(
      formatterService.generateFormattedMessage(
        { id: 'MLB554433', title: 'Teclado Mecânico', price: 299.9, link: 'https://produto.mercadolivre.com.br/MLB-554433' },
        'https://produto.mercadolivre.com.br/MLB-554433?matt_tool=123456'
      )
    ).rejects.toThrow(/meli\.la/i);
  });

  test('captureJob.isAllowedAffiliateUrl deve aceitar meli.la e rejeitar links crus do Mercado Livre', () => {
    const { isAllowedAffiliateUrl } = require('../src/jobs/capture.job');
    expect(isAllowedAffiliateUrl('https://meli.la/2CQRTt7')).toBe(true);
    expect(isAllowedAffiliateUrl('https://meli.la/')).toBe(false);
    expect(isAllowedAffiliateUrl('https://www.mercadolivre.com.br/produto/p/MLB123?matt_tool=999')).toBe(false);
    expect(isAllowedAffiliateUrl('https://produto.mercadolivre.com.br/MLB-123')).toBe(false);
    expect(isAllowedAffiliateUrl('https://shope.ee/abc123')).toBe(true);
  });
});
