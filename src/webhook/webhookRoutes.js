'use strict';
const crypto = require('crypto');
const express = require('express');
const router = express.Router();
const env = require('../config/env');
const logger = require('../config/logger');
const questionService = require('../questions/questionService');

const timingSafeMatch = (a, b) => {
  if (!a || !b) return false;
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
};

/**
 * ==============================================================================
 * ROTA DE WEBHOOKS EM TEMPO REAL DO MERCADO LIVRE
 * ==============================================================================
 * Requisito: Responder HTTP 200 IMEDIATAMENTE ao Mercado Livre para evitar
 * bloqueios ou reenvios em loop. O processamento ocorre de forma assíncrona.
 * ==============================================================================
 */
router.post('/', (req, res) => {
  if (env.webhookSecret) {
    const provided = req.headers['x-webhook-secret'] || req.query.secret || '';
    if (!timingSafeMatch(provided, env.webhookSecret)) {
      return res.status(401).json({ error: 'Webhook não autorizado.' });
    }
  }

  res.status(200).send('OK');

  const notification = req.body;
  if (!notification || !notification.topic) return;

  logger.info(`[Webhook] Notificação recebida do Mercado Livre: Tópico "${notification.topic}" | Recurso: "${notification.resource}"`);

  setImmediate(async () => {
    try {
      if (notification.topic === 'questions') {
        await questionService.processQuestion(notification.resource);
      }
    } catch (err) {
      logger.error(`[Webhook] Erro no processamento assíncrono: ${err.message}`);
    }
  });
});

module.exports = router;
