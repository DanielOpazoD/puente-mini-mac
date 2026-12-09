const express = require('express');
const { createHash, timingSafeEqual } = require('node:crypto');
const config = require('../config/env');
const { ExalabError } = require('../services/exalabHtml');
const { ExalabExtensionService } = require('../services/exalabExtensionService');

let service;
const getExalabExtensionService = () => (service ||= new ExalabExtensionService());
const digest = value => createHash('sha256').update(value).digest();

const createExalabExtensionRoutes = (getService = getExalabExtensionService) => {
  const router = express.Router({ caseSensitive: true, strict: true });
  const register = (method, path, operation, middleware = []) => {
    router[method.toLowerCase()](path, async (req, res, next) => {
      if (req.method !== method) return next('route');
      const token = await config.readExalabExtensionToken();
      const authorization = req.get('authorization') || '';
      if (token.length < 32 || !timingSafeEqual(digest('Bearer ' + token), digest(authorization))) {
        return res.status(401).json({ ok: false, code: 'EXALAB_AUTH_ERROR', error: 'Autenticación de Exalab requerida.' });
      }
      next();
    }, ...middleware, async (req, res) => {
      try {
        await operation(getService(), req, res);
      } catch (error) {
        const known = error instanceof ExalabError;
        const code = known ? (error.code.startsWith('EXALAB_') ? error.code : 'EXALAB_' + error.code) : 'EXALAB_UNAVAILABLE';
        const fields = (path.endsWith('/health') || path.endsWith('/session/sync')) && (known && error.status === 503 || !known)
          ? { connected: code === 'EXALAB_SESSION_EXPIRED', sessionActive: false } : {};
        res.status(known ? error.status : 503).json({ ok: false, ...fields, code,
          error: known ? error.message : 'No se pudo completar la consulta de Exalab.' });
      }
    });
  };

  register('GET', '/api/exalab/health', async (svc, _req, res) => res.json(await svc.health()));
  register('POST', '/api/exalab/session/sync', async (svc, req, res) =>
    res.json(await svc.syncSession(req.body)), [express.json({ limit: '16kb' })]);
  register('GET', '/api/exalab/exams', async (svc, req, res) => res.json(await svc.exams(req.query.rut)));
  register('POST', '/api/exalab/pdf', async (svc, req, res) => {
    const pdf = await svc.pdf(req.body);
    res.set('X-Content-Type-Options', 'nosniff').type('application/pdf').send(pdf);
  }, [express.json({ limit: '8kb' })]);

  router.use((error, _req, res, _next) => {
    res.status(error.status === 413 ? 413 : 400).json({ ok: false, code: 'EXALAB_INVALID_REQUEST',
      error: 'El cuerpo de la solicitud de Exalab no es válido.' });
  });
  return router;
};

module.exports = { createExalabExtensionRoutes, getExalabExtensionService };
