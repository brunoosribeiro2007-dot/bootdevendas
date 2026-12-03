const repository = require('../src/database/repository');
const publisher = require('../src/publishers/whatsapp.publisher');
const captureJob = require('../src/jobs/capture.job');
const env = require('../src/config/env');

// Mock dos módulos antes de carregar o publisher.job
jest.mock('../src/database/repository');
jest.mock('../src/publishers/whatsapp.publisher');
jest.mock('../src/jobs/capture.job');

const publisherJob = require('../src/jobs/publisher.job');

describe('Publisher Job - Consistency Enhancements', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        jest.useFakeTimers();
        
        // Garante que o horário do teste esteja sempre dentro da janela de publicação
        env.publishStartTime = '00:00';
        env.publishEndTime = '23:59';
    });

    afterEach(() => {
        jest.useRealTimers();
    });

    test('should schedule retry in 30 seconds if WhatsApp is not ready', async () => {
        // Mock WhatsApp as NOT ready
        publisher.isReady = false;

        // Trigger publishTask
        await publisherJob.publishTask();

        // Should NOT fetch approved item because it returned early
        expect(repository.getNextApprovedItemByNiche).not.toHaveBeenCalled();

        // Simula WhatsApp conectando nesse meio tempo
        publisher.isReady = true; 
        repository.getNextApprovedItemByNiche.mockResolvedValue(null); // Evita loop infinito

        // Avança o timer
        jest.advanceTimersByTime(30000);

        // Flusha as microtasks pendentes para permitir a execução da Promise do publishTask retentado
        await Promise.resolve();
        await Promise.resolve();

        // Verificamos se o publishTask executou a retentativa por nicho
        expect(repository.getNextApprovedItemByNiche).toHaveBeenCalled();
    });

    test('should trigger captureTask if queue is empty', async () => {
        // Mock WhatsApp as ready
        publisher.isReady = true;

        // Mock repository returning null (empty queue)
        repository.getNextApprovedItemByNiche.mockResolvedValue(null);

        // Trigger publishTask
        await publisherJob.publishTask();

        // Should call captureTask immediately in background
        expect(captureJob.captureTask).toHaveBeenCalled();
    });

    test('should reject legacy non-meli.la ML item from queue when meli.la conversion fails', async () => {
        const formatterService = require('../src/services/formatter.service');
        publisher.isReady = true;

        repository.getNextApprovedItemByNiche
            .mockResolvedValueOnce({
                id: 901,
                product_id: 'MLB901',
                title: 'Placa de Vídeo RTX 4060 Galax 8GB',
                price: 1899.9,
                link: 'https://produto.mercadolivre.com.br/MLB-901?matt_tool=123',
                original_link: 'https://produto.mercadolivre.com.br/MLB-901',
                description: 'Oferta teste'
            })
            .mockResolvedValue(null);

        const formatSpy = jest.spyOn(formatterService, 'formatLink').mockResolvedValue(null);

        await publisherJob.publishTask(true);

        formatSpy.mockRestore();
        expect(repository.deleteProductAndQueueItem).toHaveBeenCalledWith('MLB901', 'Oferta teste');
        expect(publisher.publish).not.toHaveBeenCalled();
    });
});
