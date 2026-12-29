'use strict';

const path = require('node:path');
const express = require('express');
const { actorMiddleware, VALID_ROLES, ROLE_LABELS, isResearcher } = require('./rbac.js');
const wf = require('./workflow_service.js');
const ls = require('./lineage_storage_service.js');
const labelsSvc = require('./labels_service.js');
const qcSvc = require('./qc_service.js');
const seqSvc = require('./sequencing_service.js');
const impSvc = require('./import_service.js');
const sopSvc = require('./sop_service.js');
const invSvc = require('./inventory_service.js');
const analyticsSvc = require('./analytics_service.js');
const authSvc = require('./auth_service.js');
const compSvc = require('./compliance_service.js');
const { parseCookies, securityHeadersMiddleware, createRateLimiter } = require('./security_middleware.js');
const { recordAudit } = require('./audit.js');

function asyncHandler(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

function createApp(pool, options = {}) {
  const app = express();
  const repoRoot = path.resolve(__dirname, '..');

  app.disable('x-powered-by');
  app.use(securityHeadersMiddleware);
  app.use(express.json({ limit: '2mb' }));

  const authLimiter = createRateLimiter({
    windowMs: options.authRateWindowMs || 60000,
    max: options.authRateLimit || 30,
    keyPrefix: 'auth'
  });
  const apiLimiter = createRateLimiter({
    windowMs: options.apiRateWindowMs || 60000,
    max: options.apiRateLimit || 600,
    keyPrefix: 'api'
  });

  app.get('/api/v1/health', asyncHandler(async (_req, res) => {
    await pool.query('SELECT 1');
    res.json({ ok: true, service: 'lims-target', phase: 10, roles: VALID_ROLES, role_labels: ROLE_LABELS });
  }));

  // Public auth endpoints (login/logout) with stricter rate limiting
  app.post('/api/v1/auth/login', authLimiter, asyncHandler(async (req, res) => {
    const result = await authSvc.login(pool, {
      username: req.body && req.body.username,
      password: req.body && req.body.password,
      totp_code: req.body && req.body.totp_code,
      ip_address: req.ip || '',
      user_agent: req.headers['user-agent'] || ''
    });
    if (result.mfa_required) {
      return res.status(200).json(result);
    }
    const secureFlag = process.env.NODE_ENV === 'production' ? '; Secure' : '';
    res.setHeader(
      'Set-Cookie',
      `${authSvc.SESSION_COOKIE_NAME}=${encodeURIComponent(result.token)}; HttpOnly; SameSite=Lax; Path=/${secureFlag}`
    );
    return res.json(result);
  }));

  app.post('/api/v1/auth/logout', asyncHandler(async (req, res) => {
    const cookies = parseCookies(req);
    const bearer = (req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
    const rawToken = cookies[authSvc.SESSION_COOKIE_NAME] || bearer;
    await authSvc.logout(pool, rawToken);
    res.setHeader('Set-Cookie', `${authSvc.SESSION_COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`);
    res.json({ ok: true });
  }));

  // API v1 router with session-first + dev-header fallback actor extraction
  const api = express.Router();
  api.use(apiLimiter);
  api.use(asyncHandler(async (req, res, next) => {
    const cookies = parseCookies(req);
    const bearer = (req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
    const rawToken = cookies[authSvc.SESSION_COOKIE_NAME] || bearer;
    if (rawToken) {
      const sess = await authSvc.resolveSession(pool, rawToken);
      if (sess) {
        req.actor = {
          id: sess.username,
          username: sess.username,
          user_id: sess.user_id,
          display_name: sess.display_name,
          role: sess.role,
          mfa_enabled: sess.mfa_enabled,
          auth_mode: 'session'
        };
        return next();
      }
      if (!req.headers['x-lims-role']) {
        return res.status(401).json({ error: 'Sesi tidak valid atau telah kedaluwarsa. Silakan login kembali.' });
      }
    }

    const allowHeader =
      options.allowHeaderAuth !== undefined
        ? Boolean(options.allowHeaderAuth)
        : process.env.NODE_ENV !== 'production' && process.env.ALLOW_HEADER_AUTH !== 'false';
    if (!allowHeader) {
      return res.status(401).json({ error: 'Autentikasi sesi diperlukan.' });
    }
    return actorMiddleware(req, res, next);
  }));

  api.get('/auth/me', (req, res) => {
    res.json({ actor: req.actor });
  });

  api.post('/auth/users', asyncHandler(async (req, res) => {
    const user = await authSvc.createUser(pool, req.actor, req.body || {});
    res.status(201).json({ user });
  }));

  api.post('/auth/mfa/setup', asyncHandler(async (req, res) => {
    const data = await authSvc.setupMfa(pool, req.actor);
    res.json(data);
  }));

  api.post('/auth/mfa/verify', asyncHandler(async (req, res) => {
    const data = await authSvc.verifyAndEnableMfa(pool, req.actor, req.body && req.body.totp_code);
    res.json(data);
  }));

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
    if (timeline && timeline.sample && timeline.sample.patient) {
      await compSvc.logPiiRead(pool, req.actor, {
        endpoint: 'GET /api/v1/samples/:sampleId/timeline',
        entityId: String(timeline.sample.patient.patient_uuid || req.params.sampleId),
        count: 1,
        details: { sample_id: timeline.sample.sample_id }
      });
    }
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

  // ---- Phase 3: Configurable Storage Hierarchy ----
  api.get('/storage/hierarchy', asyncHandler(async (_req, res) => {
    const hierarchy = await ls.getStorageHierarchy(pool);
    res.json(hierarchy);
  }));

  api.post('/storage/freezers', asyncHandler(async (req, res) => {
    const freezer = await ls.createFreezer(pool, req.actor, req.body || {});
    res.status(201).json({ freezer });
  }));

  api.post('/storage/shelves', asyncHandler(async (req, res) => {
    const shelf = await ls.createShelf(pool, req.actor, req.body || {});
    res.status(201).json({ shelf });
  }));

  api.post('/storage/boxes', asyncHandler(async (req, res) => {
    const box = await ls.createBox(pool, req.actor, req.body || {});
    res.status(201).json({ box });
  }));

  api.get('/storage/boxes/:boxRef/map', asyncHandler(async (req, res) => {
    const map = await ls.getBoxMap(pool, req.actor, req.params.boxRef);
    res.json(map);
  }));

  // ---- Phase 3: Parent-Child Lineage & Physical Item Operations ----
  api.get('/samples/:sampleId/lineage', asyncHandler(async (req, res) => {
    const lineage = await ls.getSampleLineage(pool, req.actor, req.params.sampleId);
    res.json(lineage);
  }));

  api.get('/items/scan/:code', asyncHandler(async (req, res) => {
    const result = await ls.scanCode(pool, req.actor, req.params.code);
    res.json(result);
  }));

  api.get('/items/:itemRef/lineage', asyncHandler(async (req, res) => {
    const lineage = await ls.getItemLineage(pool, req.actor, req.params.itemRef);
    res.json(lineage);
  }));

  api.post('/items', asyncHandler(async (req, res) => {
    const item = await ls.createItem(pool, req.actor, req.body || {});
    res.status(201).json({ item });
  }));

  api.post('/items/:itemRef/split-abc', asyncHandler(async (req, res) => {
    const resSplit = await ls.splitDecontaminationABC(pool, req.actor, req.params.itemRef, req.body || {});
    res.status(201).json(resSplit);
  }));

  api.post('/items/:itemRef/checkout', asyncHandler(async (req, res) => {
    const item = await ls.checkoutItem(pool, req.actor, req.params.itemRef, req.body || {});
    res.json({ item });
  }));

  api.post('/items/:itemRef/return', asyncHandler(async (req, res) => {
    const item = await ls.returnItem(pool, req.actor, req.params.itemRef, req.body || {});
    res.json({ item });
  }));

  api.post('/items/:itemRef/move', asyncHandler(async (req, res) => {
    const item = await ls.placeOrMoveItem(pool, req.actor, req.params.itemRef, req.body || {});
    res.json({ item });
  }));

  // ---- Phase 3: Printable Pseudonymous QR PDF Labels ----
  api.get('/labels/presets', (_req, res) => {
    res.json({ presets: Object.values(labelsSvc.LABEL_PRESETS) });
  });

  api.post('/labels/pdf', asyncHandler(async (req, res) => {
    const { preset = 'cryotube_38x19', item_codes = [], box_codes = [] } = req.body || {};
    const labels = [];

    for (const code of (Array.isArray(item_codes) ? item_codes : [])) {
      const scan = await ls.scanCode(pool, req.actor, code);
      if (scan.kind === 'item') {
        const it = scan.item;
        labels.push({
          code: it.item_code,
          subtitle: it.item_type_label,
          location: it.box_code ? `${it.box_code} · ${it.grid_position || ''}`.trim() : 'Unassigned'
        });
      }
    }

    for (const bcode of (Array.isArray(box_codes) ? box_codes : [])) {
      const bm = await ls.getBoxMap(pool, req.actor, bcode);
      labels.push({
        code: bm.box.box_code,
        subtitle: bm.box.label,
        location: `${bm.box.freezer_code} / ${bm.box.shelf_code} (${bm.box.rows_count}x${bm.box.cols_count})`
      });
    }

    if (labels.length === 0) {
      throw new wf.ServiceError(400, 'Pilih minimal satu item_codes atau box_codes untuk mencetak label PDF.');
    }

    const pdfBuffer = await labelsSvc.generateLabelsPdfBuffer({ preset, labels });

    // Audit label print (pseudonymous codes only)
    const client = await pool.connect();
    try {
      await recordAudit(client, {
        actorId: req.actor.id,
        actorRole: req.actor.role,
        action: 'LABEL_PRINT_PDF',
        entityType: 'label_batch',
        entityId: labels.map((l) => l.code).slice(0, 5).join(','),
        after: { preset, count: labels.length, masked: isResearcher(req.actor.role) }
      });
    } finally {
      client.release();
    }

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="lims_labels_${preset}.pdf"`);
    res.send(pdfBuffer);
  }));

  // ---- Phase 4: Configurable QC Rules, Evaluations & Control Samples ----
  api.get('/qc/rules', asyncHandler(async (req, res) => {
    const rules = await qcSvc.listRules(pool, {
      procedureKey: req.query.procedure_key || undefined,
      includeInactive: req.query.include_inactive === 'true'
    });
    res.json({ rules });
  }));

  api.post('/qc/rules', asyncHandler(async (req, res) => {
    const rule = await qcSvc.createRule(pool, req.actor, req.body || {});
    res.status(201).json({ rule });
  }));

  api.patch('/qc/rules/:ruleId', asyncHandler(async (req, res) => {
    const rule = await qcSvc.updateRule(pool, req.actor, req.params.ruleId, req.body || {});
    res.json({ rule });
  }));

  api.post('/qc/preview', asyncHandler(async (req, res) => {
    const { procedure_key, metrics } = req.body || {};
    const result = await qcSvc.previewEvaluation(pool, procedure_key, metrics || {});
    res.json(result);
  }));

  api.get('/qc/evaluations', asyncHandler(async (req, res) => {
    const evaluations = await qcSvc.listEvaluations(pool, req.actor, {
      sampleId: req.query.sample_id || undefined,
      procedureKey: req.query.procedure_key || undefined,
      limit: req.query.limit
    });
    res.json({ evaluations });
  }));

  api.post('/qc/evaluations', asyncHandler(async (req, res) => {
    const result = await qcSvc.recordEvaluation(pool, req.actor, req.body || {});
    res.status(201).json(result);
  }));

  api.get('/qc/batches', asyncHandler(async (req, res) => {
    const batches = await qcSvc.listBatches(pool, {
      procedureKey: req.query.procedure_key || undefined
    });
    res.json({ batches });
  }));

  api.post('/qc/batches', asyncHandler(async (req, res) => {
    const batch = await qcSvc.createBatch(pool, req.actor, req.body || {});
    res.status(201).json({ batch });
  }));

  api.get('/qc/batches/:batchRef', asyncHandler(async (req, res) => {
    const detail = await qcSvc.getBatchDetail(pool, req.actor, req.params.batchRef);
    res.json(detail);
  }));

  api.post('/qc/batches/:batchRef/controls', asyncHandler(async (req, res) => {
    const result = await qcSvc.recordControlSample(pool, req.actor, req.params.batchRef, req.body || {});
    res.status(201).json(result);
  }));

  // ---- Phase 5: Sequencing Platforms, Batches, Samplesheet Export & Runs ----
  api.get('/platforms', asyncHandler(async (req, res) => {
    const platforms = await seqSvc.listPlatforms(pool, { includeInactive: req.query.include_inactive === 'true' });
    res.json({ platforms });
  }));

  api.post('/platforms', asyncHandler(async (req, res) => {
    const platform = await seqSvc.createPlatform(pool, req.actor, req.body || {});
    res.status(201).json({ platform });
  }));

  api.patch('/platforms/:platformKey', asyncHandler(async (req, res) => {
    const platform = await seqSvc.updatePlatform(pool, req.actor, req.params.platformKey, req.body || {});
    res.json({ platform });
  }));

  api.get('/batches', asyncHandler(async (_req, res) => {
    const batches = await seqSvc.listBatches(pool);
    res.json({ batches });
  }));

  api.post('/batches', asyncHandler(async (req, res) => {
    const batch = await seqSvc.createBatch(pool, req.actor, req.body || {});
    res.status(201).json({ batch });
  }));

  api.get('/batches/:batchId', asyncHandler(async (req, res) => {
    const detail = await seqSvc.getBatchDetail(pool, req.actor, req.params.batchId);
    res.json(detail);
  }));

  api.post('/batches/:batchId/items', asyncHandler(async (req, res) => {
    const item = await seqSvc.addBatchItem(pool, req.actor, req.params.batchId, req.body || {});
    res.status(201).json({ item });
  }));

  api.delete('/batches/:batchId/items/:batchItemId', asyncHandler(async (req, res) => {
    const result = await seqSvc.removeBatchItem(pool, req.actor, req.params.batchId, req.params.batchItemId);
    res.json(result);
  }));

  api.get('/batches/:batchId/samplesheet', asyncHandler(async (req, res) => {
    const mode = req.query.mode === 'platform' ? 'platform' : 'pipeline';
    const exported = await seqSvc.exportBatchSamplesheet(pool, req.actor, req.params.batchId, mode);
    if (req.query.format === 'json') {
      return res.json(exported);
    }
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${exported.filename}"`);
    return res.send(exported.csv);
  }));

  api.get('/runs', asyncHandler(async (_req, res) => {
    const runs = await seqSvc.listRuns(pool);
    res.json({ runs });
  }));

  api.post('/runs', asyncHandler(async (req, res) => {
    const run = await seqSvc.createRun(pool, req.actor, req.body || {});
    res.status(201).json({ run });
  }));

  // ---- Phase 6: Result Import (Preview, Idempotent Commit, Quarantine, Sample Results) ----
  api.post('/imports/preview', asyncHandler(async (req, res) => {
    const preview = await impSvc.previewImport(pool, req.actor, req.body || {});
    res.json(preview);
  }));

  api.post('/imports/commit', asyncHandler(async (req, res) => {
    const result = await impSvc.commitImport(pool, req.actor, req.body || {});
    res.status(result.status === 'duplicate_skipped' ? 200 : 201).json(result);
  }));

  api.get('/imports/jobs', asyncHandler(async (req, res) => {
    const data = await impSvc.listImportJobs(pool, req.actor, { limit: req.query.limit });
    res.json(data);
  }));

  api.get('/samples/:sampleId/results', asyncHandler(async (req, res) => {
    const data = await impSvc.getSampleResults(pool, req.actor, req.params.sampleId);
    res.json(data);
  }));

  // ---- Phase 7: Generic SOPs, Immutable Versions & Execution Checklists ----
  api.get('/sops', asyncHandler(async (req, res) => {
    const sops = await sopSvc.listSops(pool, { stageKey: req.query.stage_key || undefined });
    res.json({ sops });
  }));

  api.post('/sops', asyncHandler(async (req, res) => {
    const created = await sopSvc.createSop(pool, req.actor, req.body || {});
    res.status(201).json(created);
  }));

  api.get('/sops/:sopRef', asyncHandler(async (req, res) => {
    const detail = await sopSvc.getSopDetail(pool, req.params.sopRef);
    res.json(detail);
  }));

  api.post('/sops/:sopRef/versions', asyncHandler(async (req, res) => {
    const published = await sopSvc.publishNewVersion(pool, req.actor, req.params.sopRef, req.body || {});
    res.status(201).json(published);
  }));

  api.get('/sop-executions', asyncHandler(async (req, res) => {
    const executions = await sopSvc.listExecutions(pool, req.actor, {
      sopId: req.query.sop_id || undefined,
      limit: req.query.limit
    });
    res.json({ executions });
  }));

  api.post('/sop-executions', asyncHandler(async (req, res) => {
    const execution = await sopSvc.startExecution(pool, req.actor, req.body || {});
    res.status(201).json({ execution });
  }));

  api.get('/sop-executions/:execId', asyncHandler(async (req, res) => {
    const execution = await sopSvc.getExecutionDetail(pool, req.actor, req.params.execId);
    res.json({ execution });
  }));

  api.patch('/sop-executions/:execId', asyncHandler(async (req, res) => {
    const execution = await sopSvc.updateExecution(pool, req.actor, req.params.execId, req.body || {});
    res.json({ execution });
  }));

  // ---- Phase 8: Inventory (Reagents & Consumables) and Equipment Registry ----
  api.get('/inventory/warnings', asyncHandler(async (_req, res) => {
    const data = await invSvc.getInventoryWarnings(pool);
    res.json(data);
  }));

  api.get('/inventory/reagents', asyncHandler(async (req, res) => {
    const reagents = await invSvc.listReagents(pool, {
      category: req.query.category || undefined,
      status: req.query.status || undefined
    });
    res.json({ reagents });
  }));

  api.post('/inventory/reagents', asyncHandler(async (req, res) => {
    const reagent = await invSvc.createReagent(pool, req.actor, req.body || {});
    res.status(201).json({ reagent });
  }));

  api.get('/inventory/reagents/:reagentRef', asyncHandler(async (req, res) => {
    const detail = await invSvc.getReagentDetail(pool, req.params.reagentRef);
    res.json(detail);
  }));

  api.patch('/inventory/reagents/:reagentRef', asyncHandler(async (req, res) => {
    const reagent = await invSvc.updateReagent(pool, req.actor, req.params.reagentRef, req.body || {});
    res.json({ reagent });
  }));

  api.post('/inventory/reagents/:reagentRef/use', asyncHandler(async (req, res) => {
    const result = await invSvc.recordReagentUsage(pool, req.actor, req.params.reagentRef, req.body || {});
    res.status(201).json(result);
  }));

  api.get('/equipment', asyncHandler(async (req, res) => {
    const equipment = await invSvc.listEquipment(pool, {
      status: req.query.status || undefined,
      equipmentType: req.query.equipment_type || undefined
    });
    res.json({ equipment });
  }));

  api.post('/equipment', asyncHandler(async (req, res) => {
    const equipment = await invSvc.createEquipment(pool, req.actor, req.body || {});
    res.status(201).json({ equipment });
  }));

  api.get('/equipment/:equipmentRef', asyncHandler(async (req, res) => {
    const detail = await invSvc.getEquipmentDetail(pool, req.params.equipmentRef);
    res.json(detail);
  }));

  api.patch('/equipment/:equipmentRef', asyncHandler(async (req, res) => {
    const equipment = await invSvc.updateEquipment(pool, req.actor, req.params.equipmentRef, req.body || {});
    res.json({ equipment });
  }));

  api.post('/equipment/:equipmentRef/log', asyncHandler(async (req, res) => {
    const result = await invSvc.logEquipmentEvent(pool, req.actor, req.params.equipmentRef, req.body || {});
    res.status(201).json(result);
  }));

  // ---- Phase 9: Operational Dashboard, In-App Notifications, Master Search & Role-Masked Export ----
  api.get('/dashboard/summary', asyncHandler(async (req, res) => {
    const summary = await analyticsSvc.getDashboardSummary(pool, req.actor);
    res.json(summary);
  }));

  api.get('/notifications', asyncHandler(async (req, res) => {
    const includeAcknowledged = req.query.include_acknowledged === 'true';
    const data = await analyticsSvc.listNotifications(pool, req.actor, { includeAcknowledged });
    res.json(data);
  }));

  api.post('/notifications/ack', asyncHandler(async (req, res) => {
    const result = await analyticsSvc.acknowledgeNotification(pool, req.actor, req.body && req.body.notif_key);
    res.json(result);
  }));

  api.get('/master/samples', asyncHandler(async (req, res) => {
    const data = await analyticsSvc.searchMasterSamples(pool, req.actor, req.query || {});
    if (data.rows && data.rows.length > 0 && data.rows[0].patient_name !== undefined) {
      await compSvc.logPiiRead(pool, req.actor, {
        endpoint: 'GET /api/v1/master/samples',
        entityId: 'patients_pii:master_search',
        count: data.rows.length
      });
    }
    res.json(data);
  }));

  api.get('/master/export', asyncHandler(async (req, res) => {
    const exp = await analyticsSvc.exportMasterSamples(pool, req.actor, req.query || {});
    res.setHeader('Content-Type', exp.contentType);
    res.setHeader('Content-Disposition', `attachment; filename="${exp.filename}"`);
    res.setHeader('X-Lims-Export-Rows', String(exp.row_count));
    res.send(exp.content);
  }));

  api.get('/master/views', asyncHandler(async (req, res) => {
    const views = await analyticsSvc.listSavedViews(pool, req.actor);
    res.json({ views });
  }));

  api.post('/master/views', asyncHandler(async (req, res) => {
    const view = await analyticsSvc.createSavedView(pool, req.actor, req.body || {});
    res.status(201).json({ view });
  }));

  api.delete('/master/views/:viewId', asyncHandler(async (req, res) => {
    const result = await analyticsSvc.deleteSavedView(pool, req.actor, req.params.viewId);
    res.json(result);
  }));

  // ---- Phase 10: UU PDP Compliance, Consent/Retention, Two-Person Anonymization & Access Review ----
  api.get('/compliance/patients', asyncHandler(async (req, res) => {
    const patients = await compSvc.listPatientsCompliance(pool, req.actor, { limit: req.query.limit });
    res.json({ patients });
  }));

  api.patch('/compliance/patients/:patientUuid/consent', asyncHandler(async (req, res) => {
    const updated = await compSvc.updatePatientConsent(pool, req.actor, req.params.patientUuid, req.body || {});
    res.json({ patient: updated });
  }));

  api.get('/compliance/deletion-requests', asyncHandler(async (req, res) => {
    const requests = await compSvc.listDeletionRequests(pool, req.actor);
    res.json({ requests });
  }));

  api.post('/compliance/deletion-requests', asyncHandler(async (req, res) => {
    const request = await compSvc.createDeletionRequest(pool, req.actor, req.body || {});
    res.status(201).json({ request });
  }));

  api.post('/compliance/deletion-requests/:requestId/decide', asyncHandler(async (req, res) => {
    const request = await compSvc.decideDeletionRequest(pool, req.actor, req.params.requestId, req.body || {});
    res.json({ request });
  }));

  api.get('/compliance/access-review', asyncHandler(async (req, res) => {
    const report = await compSvc.getAccessReviewReport(pool, req.actor);
    res.json(report);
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
