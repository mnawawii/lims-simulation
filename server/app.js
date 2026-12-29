'use strict';

const path = require('node:path');
const express = require('express');
const { actorMiddleware, VALID_ROLES, ROLE_LABELS } = require('./rbac.js');
const wf = require('./workflow_service.js');

function asyncHandler(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

function createApp(pool) {
  const app = express();
  const repoRoot = path.resolve(__dirname, '..');

  app.use(express.json({ limit: '2mb' }));

  app.get('/api/v1/health', asyncHandler(async (_req, res) => {
    await pool.query('SELECT 1');
    res.json({ ok: true, service: 'lims-target', phase: 2, roles: VALID_ROLES, role_labels: ROLE_LABELS });
  }));

  // API v1 router with RBAC actor extraction
  const api = express.Router();
  api.use(actorMiddleware);

  // Configurable workflow stages
  api.get('/stages', asyncHandler(async (req, res) => {
    const includeInactive = req.query.include_inactive === 'true';
    const stages = await wf.listStages(pool, { includeInactive });
    res.json({ stages });
  }));

  api.post('/stages', asyncHandler(async (req, res) => {
    const stage = await wf.createStage(pool, req.actor, req.body || {});
    res.status(201).json({ stage });
  }));

  api.patch('/stages/:stageKey', asyncHandler(async (req, res) => {
    const stage = await wf.updateStage(pool, req.actor, req.params.stageKey, req.body || {});
    res.json({ stage });
  }));

  // Samples & Status Board
  api.get('/board', asyncHandler(async (req, res) => {
    const board = await wf.getStatusBoard(pool, req.actor);
    res.json(board);
  }));

  api.post('/samples', asyncHandler(async (req, res) => {
    const created = await wf.createSample(pool, req.actor, req.body || {});
    res.status(201).json(created);
  }));

  api.get('/samples/:sampleId/timeline', asyncHandler(async (req, res) => {
    const timeline = await wf.getSampleTimeline(pool, req.actor, req.params.sampleId);
    res.json(timeline);
  }));

  api.post('/samples/:sampleId/outcome', asyncHandler(async (req, res) => {
    const result = await wf.recordStageOutcome(pool, req.actor, req.params.sampleId, req.body || {});
    res.json(result);
  }));

  api.post('/samples/:sampleId/decisions', asyncHandler(async (req, res) => {
    const result = await wf.recordDecision(pool, req.actor, req.params.sampleId, req.body || {});
    res.status(201).json(result);
  }));

  // Needs-Decision Queue
  api.get('/decisions/queue', asyncHandler(async (req, res) => {
    const queue = await wf.getDecisionQueue(pool, req.actor);
    res.json({ count: queue.length, items: queue });
  }));

  // TAT & Stuck Summary
  api.get('/tat/summary', asyncHandler(async (req, res) => {
    const summary = await wf.getTatSummary(pool, req.actor);
    res.json(summary);
  }));

  // Audit Trail (append-only)
  api.get('/audit', asyncHandler(async (req, res) => {
    const events = await wf.listAuditEvents(pool, req.actor, { limit: req.query.limit });
    res.json({ events });
  }));

  app.use('/api/v1', api);

  // Serve existing static assets (index.html, js/, examples/)
  app.use('/js', express.static(path.join(repoRoot, 'js')));
  app.use('/examples', express.static(path.join(repoRoot, 'examples')));
  app.get('/', (_req, res) => {
    res.sendFile(path.join(repoRoot, 'index.html'));
  });

  // Structured error handler
  app.use((err, _req, res, _next) => {
    if (err instanceof wf.ServiceError) {
      return res.status(err.status).json({ error: err.message, details: err.details });
    }
    console.error('[LIMS-Target Error]', err);
    return res.status(500).json({ error: 'Internal server error' });
  });

  return app;
}

module.exports = { createApp };
