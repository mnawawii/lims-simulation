/*
 * TB Genomics Portfolio — Shared v1 Data Contracts Validator & CSV/JSON Helpers
 * Research use only — not a validated clinical diagnostic tool.
 *
 * Mirrors canonical v1 contracts in:
 *   tb-drug-resistance-pipeline/docs/contracts/
 *     - samplesheet.v1.schema.json
 *     - results_manifest.sample.v1.schema.json
 *     - results_manifest.batch.v1.schema.json
 *     - drug_variant_vocabulary.v1.json
 *
 * Zero external dependencies. Works in browser (<script>) and Node.js (require).
 */
(function (root, factory) {
  const exportsObj = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = exportsObj;
  }
  root.LimsContracts = exportsObj;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const SCHEMA_VERSION = '1.0.0';

  const DRUG_VOCABULARY = Object.freeze({
    RIF: Object.freeze({ code: 'RIF', name: 'rifampicin', display_name: 'Rifampicin', who_group: 'First-line' }),
    INH: Object.freeze({ code: 'INH', name: 'isoniazid', display_name: 'Isoniazid', who_group: 'First-line' }),
    EMB: Object.freeze({ code: 'EMB', name: 'ethambutol', display_name: 'Ethambutol', who_group: 'First-line' }),
    PZA: Object.freeze({ code: 'PZA', name: 'pyrazinamide', display_name: 'Pyrazinamide', who_group: 'First-line' }),
    LEV: Object.freeze({ code: 'LEV', name: 'levofloxacin', display_name: 'Levofloxacin', who_group: 'Group A' }),
    MXF: Object.freeze({ code: 'MXF', name: 'moxifloxacin', display_name: 'Moxifloxacin', who_group: 'Group A' }),
    BDQ: Object.freeze({ code: 'BDQ', name: 'bedaquiline', display_name: 'Bedaquiline', who_group: 'Group A' }),
    LZD: Object.freeze({ code: 'LZD', name: 'linezolid', display_name: 'Linezolid', who_group: 'Group A' }),
    CFZ: Object.freeze({ code: 'CFZ', name: 'clofazimine', display_name: 'Clofazimine', who_group: 'Group B' }),
    CYC: Object.freeze({ code: 'CYC', name: 'cycloserine', display_name: 'Cycloserine', who_group: 'Group B' }),
    DLM: Object.freeze({ code: 'DLM', name: 'delamanid', display_name: 'Delamanid', who_group: 'Group C' }),
    PMD: Object.freeze({ code: 'PMD', name: 'pretomanid', display_name: 'Pretomanid', who_group: 'Group C' }),
    AMI: Object.freeze({ code: 'AMI', name: 'amikacin', display_name: 'Amikacin', who_group: 'Group C' }),
    STM: Object.freeze({ code: 'STM', name: 'streptomycin', display_name: 'Streptomycin', who_group: 'Group C' }),
    ETH: Object.freeze({ code: 'ETH', name: 'ethionamide', display_name: 'Ethionamide', who_group: 'Group C' }),
    KAN: Object.freeze({ code: 'KAN', name: 'kanamycin', display_name: 'Kanamycin', who_group: 'Other' }),
    CAP: Object.freeze({ code: 'CAP', name: 'capreomycin', display_name: 'Capreomycin', who_group: 'Other' }),
    RFB: Object.freeze({ code: 'RFB', name: 'rifabutin', display_name: 'Rifabutin', who_group: 'Other' }),
    PAS: Object.freeze({ code: 'PAS', name: 'para-aminosalicylic_acid', display_name: 'Para-aminosalicylic acid', who_group: 'Group C' })
  });

  const WHO_CONFIDENCE_GRADES = Object.freeze([
    'Assoc w R',
    'Assoc w R - Interim',
    'Uncertain significance',
    'Not assoc w R - Interim',
    'Not assoc w R',
    'Uncatalogued'
  ]);

  const DR_TYPES = Object.freeze([
    'Susceptible',
    'HR-TB',
    'RR-TB',
    'MDR-TB',
    'Pre-XDR-TB',
    'XDR-TB',
    'Other',
    'Not_Evaluated'
  ]);

  const QC_STATUSES = Object.freeze(['PASS', 'WARN', 'FAIL']);
  const PLATFORMS = Object.freeze(['illumina', 'nanopore']);
  const ASSAYS = Object.freeze(['wgs', 'tngs_amplicon']);
  const CALL_VALUES = Object.freeze(['S', 'R', 'U']);
  const HET_SOURCES = Object.freeze(['qc_fail_variants', 'low_freq_caller', 'amplicon_minority_call']);

  const SAMPLESHEET_COLUMNS = Object.freeze([
    'sample_id',
    'fastq_1',
    'fastq_2',
    'platform',
    'assay',
    'batch_id',
    'collection_date',
    'pdst_file'
  ]);

  const SAMPLESHEET_REQUIRED_HEADERS = Object.freeze([
    'sample_id',
    'fastq_1',
    'fastq_2',
    'platform',
    'assay',
    'batch_id'
  ]);

  const SAMPLESHEET_ALLOWED_HEADERS = Object.freeze([
    'sample_id',
    'fastq_1',
    'fastq_2',
    'platform',
    'assay',
    'batch_id',
    'collection_date',
    'pdst_file',
    'fastq_1_md5',
    'fastq_2_md5'
  ]);

  const FLATTENED_CSV_REQUIRED_COLUMNS = Object.freeze([
    'sample_id',
    'batch_id',
    'qc_status',
    'qc_reasons',
    'dr_type',
    'resistant_drugs',
    'het_flag_count',
    'main_lineage',
    'sub_lineage',
    'cluster_id',
    'nearest_neighbour_snp_distance',
    'report_path'
  ]);

  const RE_SAMPLE_ID = /^[A-Za-z][A-Za-z0-9_-]{2,63}$/;
  const RE_DOB_YYYYMMDD = /(19|20)[0-9]{2}(0[1-9]|1[0-2])(0[1-9]|[12][0-9]|3[01])/;
  const RE_BATCH_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{1,63}$/;
  const RE_FASTQ = /^(https?:\/\/|ftp:\/\/|[^\s]+).+\.(fastq|fq)(\.gz)?$/;
  const RE_COLLECTION_DATE = /^([0-9]{4}-(0[1-9]|1[0-2])(-(0[1-9]|[12][0-9]|3[01]))?)$/;
  const RE_PDST_FILE = /^[^\s]+\.(csv|tsv)$/;
  const RE_MD5 = /^[a-f0-9]{32}$/;
  const RE_SHA256 = /^[a-f0-9]{64}$/;
  const RE_SEMVER = /^[0-9]+\.[0-9]+\.[0-9]+([+-][A-Za-z0-9.-]+)?$/;
  const RE_DATETIME = /^[0-9]{4}-[0-9]{2}-[0-9]{2}[T ][0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?(Z|[+-][0-9]{2}:[0-9]{2})$/;
  const RE_DATE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;
  const RE_QC_REASON = /^[A-Z][A-Z0-9_]+$/;

  const HGVS_PATTERNS = Object.freeze([
    /^p\.[A-Z][a-z]{2}[0-9]+([A-Z][a-z]{2}|\*|fs|del|ins[A-Za-z]+|dup|ext\*[0-9]+|_[A-Z][a-z]{2}[0-9]+(del|ins[A-Za-z]+|dup|delins[A-Za-z]+))$/,
    /^c\.-?[0-9]+([+-][0-9]+)?(_-?[0-9]+([+-][0-9]+)?)?([ACGT]+>[ACGT]+|del[ACGT0-9]*|ins[ACGT]+|dup[ACGT]*|delins[ACGT]+)$/,
    /^n\.-?[0-9]+(_-?[0-9]+)?([ACGT]+>[ACGT]+|del[ACGT0-9]*|ins[ACGT]+|dup[ACGT]*|delins[ACGT]+)$/,
    /^g\.[0-9]+(_[0-9]+)?([ACGT]+>[ACGT]+|del[ACGT0-9]*|ins[ACGT]+|dup[ACGT]*|delins[ACGT]+)$/,
    /^large_deletion$/
  ]);

  function isPlainObject(v) {
    return v !== null && typeof v === 'object' && !Array.isArray(v);
  }

  function isFiniteNumber(v) {
    return typeof v === 'number' && Number.isFinite(v);
  }

  function isNonNegInt(v) {
    return typeof v === 'number' && Number.isInteger(v) && v >= 0;
  }

  function isValidCalendarDate(str) {
    if (typeof str !== 'string' || !RE_DATE.test(str)) return false;
    const parts = str.split('-').map(Number);
    const d = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2]));
    return (
      d.getUTCFullYear() === parts[0] &&
      d.getUTCMonth() === parts[1] - 1 &&
      d.getUTCDate() === parts[2]
    );
  }

  function isValidDateTime(str) {
    if (typeof str !== 'string' || !RE_DATETIME.test(str)) return false;
    const datePart = str.slice(0, 10);
    if (!isValidCalendarDate(datePart)) return false;
    const t = Date.parse(str);
    return !Number.isNaN(t);
  }

  function isValidHgvs(hgvs) {
    return typeof hgvs === 'string' && HGVS_PATTERNS.some(function (rx) { return rx.test(hgvs); });
  }

  function validateSampleId(id, path) {
    const p = path || 'sample_id';
    const errs = [];
    if (typeof id !== 'string' || id.length < 3 || id.length > 64) {
      errs.push(p + ': sample_id must be a string of length 3–64');
      return errs;
    }
    if (!RE_SAMPLE_ID.test(id)) {
      errs.push(p + ': sample_id "' + id + '" must start with a letter and contain only [A-Za-z0-9_-]');
    }
    if (RE_DOB_YYYYMMDD.test(id)) {
      errs.push(p + ': sample_id "' + id + '" must not contain a YYYYMMDD date-of-birth pattern');
    }
    return errs;
  }

  function validateBatchId(id, path) {
    const p = path || 'batch_id';
    if (typeof id !== 'string' || id.length < 2 || id.length > 64 || !RE_BATCH_ID.test(id)) {
      return [p + ': batch_id "' + String(id) + '" must be 2–64 chars matching ^[A-Za-z0-9][A-Za-z0-9._-]{1,63}$'];
    }
    return [];
  }

  function parseCsv(text) {
    const raw = String(text || '').replace(/^\uFEFF/, '');
    const rows = [];
    let row = [];
    let field = '';
    let inQuotes = false;

    for (let i = 0; i < raw.length; i++) {
      const ch = raw[i];
      if (inQuotes) {
        if (ch === '"') {
          if (raw[i + 1] === '"') {
            field += '"';
            i++;
          } else {
            inQuotes = false;
          }
        } else {
          field += ch;
        }
      } else if (ch === '"') {
        inQuotes = true;
      } else if (ch === ',') {
        row.push(field);
        field = '';
      } else if (ch === '\r') {
        if (raw[i + 1] === '\n') i++;
        row.push(field);
        rows.push(row);
        row = [];
        field = '';
      } else if (ch === '\n') {
        row.push(field);
        rows.push(row);
        row = [];
        field = '';
      } else {
        field += ch;
      }
    }
    if (inQuotes) {
      return { ok: false, error: 'CSV syntax error: unclosed double-quoted field', headers: [], records: [] };
    }
    if (field.length > 0 || row.length > 0) {
      row.push(field);
      rows.push(row);
    }

    // Drop trailing completely empty rows
    const nonEmpty = rows.filter(function (r) {
      return r.some(function (cell) { return cell.trim() !== ''; });
    });
    if (nonEmpty.length === 0) {
      return { ok: false, error: 'CSV file is empty or missing header row', headers: [], records: [] };
    }

    const headers = nonEmpty[0].map(function (h) { return h.trim(); });
    const records = [];
    const rowErrors = [];
    for (let rIdx = 1; rIdx < nonEmpty.length; rIdx++) {
      const vals = nonEmpty[rIdx];
      if (vals.length !== headers.length) {
        rowErrors.push('Row ' + (rIdx + 1) + ': expected ' + headers.length + ' column(s), got ' + vals.length);
        continue;
      }
      const obj = {};
      for (let c = 0; c < headers.length; c++) {
        obj[headers[c]] = vals[c].trim();
      }
      records.push(obj);
    }
    if (rowErrors.length > 0) {
      return { ok: false, error: rowErrors.join('; '), headers: headers, records: records };
    }
    return { ok: true, error: null, headers: headers, records: records };
  }

  function escapeCsvCell(val) {
    const s = val === null || val === undefined ? '' : String(val);
    if (/[",\r\n]/.test(s)) {
      return '"' + s.replace(/"/g, '""') + '"';
    }
    return s;
  }

  function formatCsv(headers, rows) {
    const lines = [headers.map(escapeCsvCell).join(',')];
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      lines.push(headers.map(function (h) { return escapeCsvCell(r[h]); }).join(','));
    }
    return lines.join('\n') + '\n';
  }

  function validateSamplesheetRows(rows) {
    const errors = [];
    if (!Array.isArray(rows) || rows.length === 0) {
      return ['Samplesheet must contain at least 1 sample row'];
    }

    const seenIds = new Set();
    rows.forEach(function (row, idx) {
      const label = 'row[' + idx + '] (sample_id="' + (row && row.sample_id ? row.sample_id : '') + '")';
      if (!isPlainObject(row)) {
        errors.push(label + ': row must be an object');
        return;
      }
      Object.keys(row).forEach(function (k) {
        if (SAMPLESHEET_ALLOWED_HEADERS.indexOf(k) === -1) {
          errors.push(label + ': unexpected column "' + k + '"');
        }
      });

      const sid = String(row.sample_id || '').trim();
      errors.push.apply(errors, validateSampleId(sid, label + '.sample_id'));
      if (sid) {
        if (seenIds.has(sid)) {
          errors.push(label + ': duplicate sample_id "' + sid + '"');
        }
        seenIds.add(sid);
      }

      const fq1 = String(row.fastq_1 || '').trim();
      const fq2 = String(row.fastq_2 || '').trim();
      if (!fq1 || !RE_FASTQ.test(fq1)) {
        errors.push(label + '.fastq_1: must be a valid .fastq/.fq(.gz) path or URL');
      }
      if (fq2 && !RE_FASTQ.test(fq2)) {
        errors.push(label + '.fastq_2: must be empty or a valid .fastq/.fq(.gz) path or URL');
      }

      const platform = String(row.platform || '').trim();
      if (PLATFORMS.indexOf(platform) === -1) {
        errors.push(label + '.platform: must be one of ' + PLATFORMS.join(', '));
      } else {
        if (platform === 'illumina' && !fq2) {
          errors.push(label + ': platform="illumina" requires non-empty fastq_2');
        }
        if (platform === 'nanopore' && fq2) {
          errors.push(label + ': platform="nanopore" expects empty fastq_2');
        }
      }
      if (fq1 && fq2 && fq1 === fq2) {
        errors.push(label + ': fastq_1 and fastq_2 must not be identical');
      }

      const assay = String(row.assay || '').trim();
      if (ASSAYS.indexOf(assay) === -1) {
        errors.push(label + '.assay: must be one of ' + ASSAYS.join(', '));
      }

      const batchId = String(row.batch_id || '').trim();
      errors.push.apply(errors, validateBatchId(batchId, label + '.batch_id'));

      const cdate = String(row.collection_date || '').trim();
      if (cdate) {
        if (!RE_COLLECTION_DATE.test(cdate)) {
          errors.push(label + '.collection_date: must be YYYY-MM or YYYY-MM-DD');
        } else if (cdate.length === 10 && !isValidCalendarDate(cdate)) {
          errors.push(label + '.collection_date: invalid calendar date "' + cdate + '"');
        }
      }

      const pdst = String(row.pdst_file || '').trim();
      if (pdst && !RE_PDST_FILE.test(pdst)) {
        errors.push(label + '.pdst_file: must end with .csv or .tsv and contain no whitespace');
      }

      const md5_1 = String(row.fastq_1_md5 || '').trim();
      if (md5_1 && !RE_MD5.test(md5_1)) {
        errors.push(label + '.fastq_1_md5: must be a 32-character lowercase hex MD5');
      }
      const md5_2 = String(row.fastq_2_md5 || '').trim();
      if (md5_2 && !RE_MD5.test(md5_2)) {
        errors.push(label + '.fastq_2_md5: must be a 32-character lowercase hex MD5');
      }
    });

    return errors;
  }

  function validateSamplesheetCsvText(csvText) {
    const parsed = parseCsv(csvText);
    if (!parsed.ok) {
      return { ok: false, errors: [parsed.error], rows: [] };
    }
    const errors = [];
    SAMPLESHEET_REQUIRED_HEADERS.forEach(function (h) {
      if (parsed.headers.indexOf(h) === -1) {
        errors.push('Missing required CSV header column: "' + h + '"');
      }
    });
    parsed.headers.forEach(function (h) {
      if (SAMPLESHEET_ALLOWED_HEADERS.indexOf(h) === -1) {
        errors.push('Unexpected CSV header column: "' + h + '"');
      }
    });
    if (errors.length > 0) {
      return { ok: false, errors: errors, rows: [] };
    }
    const rowErrors = validateSamplesheetRows(parsed.records);
    return { ok: rowErrors.length === 0, errors: rowErrors, rows: parsed.records };
  }

  function serializeSamplesheetCsv(rows) {
    const normalized = (rows || []).map(function (r) {
      return {
        sample_id: String(r.sample_id || '').trim(),
        fastq_1: String(r.fastq_1 || '').trim(),
        fastq_2: String(r.fastq_2 || '').trim(),
        platform: String(r.platform || '').trim(),
        assay: String(r.assay || '').trim(),
        batch_id: String(r.batch_id || '').trim(),
        collection_date: String(r.collection_date || '').trim(),
        pdst_file: String(r.pdst_file || '').trim()
      };
    });
    const errors = validateSamplesheetRows(normalized);
    if (errors.length > 0) {
      return { ok: false, errors: errors, csv: null };
    }
    return { ok: true, errors: [], csv: formatCsv(SAMPLESHEET_COLUMNS, normalized) };
  }

  function checkAllowedKeys(obj, allowed, required, path, errors) {
    required.forEach(function (k) {
      if (!Object.prototype.hasOwnProperty.call(obj, k)) {
        errors.push(path + ': missing required property "' + k + '"');
      }
    });
    Object.keys(obj).forEach(function (k) {
      if (allowed.indexOf(k) === -1) {
        errors.push(path + ': unexpected additional property "' + k + '"');
      }
    });
  }

  function validateReference(ref, path, errors) {
    if (!isPlainObject(ref)) {
      errors.push(path + ': must be an object');
      return;
    }
    checkAllowedKeys(ref, ['name', 'accession', 'length_bp', 'sha256'], ['name', 'accession', 'length_bp'], path, errors);
    if (typeof ref.name !== 'string' || !ref.name) errors.push(path + '.name: must be a non-empty string');
    if (typeof ref.accession !== 'string' || !ref.accession) errors.push(path + '.accession: must be a non-empty string');
    if (!isNonNegInt(ref.length_bp) || ref.length_bp < 1) errors.push(path + '.length_bp: must be integer >= 1');
    if (ref.sha256 !== undefined && ref.sha256 !== null && (typeof ref.sha256 !== 'string' || !RE_SHA256.test(ref.sha256))) {
      errors.push(path + '.sha256: must be null or 64-char lowercase hex SHA-256');
    }
  }

  function validateCatalogue(cat, path, errors) {
    if (!isPlainObject(cat)) {
      errors.push(path + ': must be an object');
      return;
    }
    checkAllowedKeys(cat, ['name', 'version', 'commit', 'release_date'], ['name', 'version', 'commit'], path, errors);
    if (typeof cat.name !== 'string' || !cat.name) errors.push(path + '.name: must be a non-empty string');
    if (typeof cat.version !== 'string' || !cat.version) errors.push(path + '.version: must be a non-empty string');
    if (typeof cat.commit !== 'string' || !cat.commit) errors.push(path + '.commit: must be a non-empty string');
    if (cat.release_date !== undefined && cat.release_date !== null && !isValidCalendarDate(cat.release_date)) {
      errors.push(path + '.release_date: must be null or YYYY-MM-DD');
    }
  }

  function validateToolVersions(tv, path, errors) {
    if (!isPlainObject(tv) || Object.keys(tv).length === 0) {
      errors.push(path + ': must be a non-empty object');
      return;
    }
    Object.keys(tv).forEach(function (k) {
      if (typeof tv[k] !== 'string' || !tv[k]) {
        errors.push(path + '.' + k + ': tool version must be a non-empty string');
      }
    });
  }

  function validateSampleManifest(data, prefix) {
    const p = prefix || '$';
    const errors = [];
    if (!isPlainObject(data)) {
      return [p + ': sample manifest must be a JSON object'];
    }

    const required = [
      'schema_version', 'disclaimer', 'sample_id', 'batch_id', 'platform', 'assay',
      'generated_at_utc', 'pipeline_name', 'pipeline_version', 'tool_versions',
      'reference', 'catalogue', 'qc', 'lineage', 'resistance',
      'heteroresistance_flags', 'cluster', 'artifacts'
    ];
    const allowed = required.concat(['dr_type']);
    checkAllowedKeys(data, allowed, required, p, errors);

    if (data.schema_version !== SCHEMA_VERSION) {
      errors.push(p + '.schema_version: expected "' + SCHEMA_VERSION + '", got ' + JSON.stringify(data.schema_version));
    }

    const disc = typeof data.disclaimer === 'string' ? data.disclaimer : '';
    if (disc.length < 20) {
      errors.push(p + '.disclaimer: must be a string of length >= 20');
    }
    const discLower = disc.toLowerCase();
    if (discLower.indexOf('not') === -1 || discLower.indexOf('diagnostic') === -1) {
      errors.push(p + '.disclaimer: must explicitly state this is not a clinical diagnostic tool');
    }

    errors.push.apply(errors, validateSampleId(data.sample_id, p + '.sample_id'));
    errors.push.apply(errors, validateBatchId(data.batch_id, p + '.batch_id'));

    if (PLATFORMS.indexOf(data.platform) === -1) {
      errors.push(p + '.platform: must be one of ' + PLATFORMS.join(', '));
    }
    if (ASSAYS.indexOf(data.assay) === -1) {
      errors.push(p + '.assay: must be one of ' + ASSAYS.join(', '));
    }
    if (!isValidDateTime(data.generated_at_utc)) {
      errors.push(p + '.generated_at_utc: must be a valid RFC 3339 date-time with timezone');
    }
    if (typeof data.pipeline_name !== 'string' || !data.pipeline_name) {
      errors.push(p + '.pipeline_name: must be a non-empty string');
    }
    if (typeof data.pipeline_version !== 'string' || !RE_SEMVER.test(data.pipeline_version)) {
      errors.push(p + '.pipeline_version: must match semver');
    }
    validateToolVersions(data.tool_versions, p + '.tool_versions', errors);
    validateReference(data.reference, p + '.reference', errors);
    validateCatalogue(data.catalogue, p + '.catalogue', errors);

    // QC
    const qc = data.qc;
    if (!isPlainObject(qc)) {
      errors.push(p + '.qc: must be an object');
    } else {
      checkAllowedKeys(qc, ['status', 'reasons', 'metrics'], ['status', 'reasons', 'metrics'], p + '.qc', errors);
      if (QC_STATUSES.indexOf(qc.status) === -1) {
        errors.push(p + '.qc.status: must be PASS, WARN, or FAIL');
      }
      if (!Array.isArray(qc.reasons)) {
        errors.push(p + '.qc.reasons: must be an array');
      } else {
        qc.reasons.forEach(function (r, idx) {
          if (typeof r !== 'string' || !RE_QC_REASON.test(r)) {
            errors.push(p + '.qc.reasons[' + idx + ']: must match ^[A-Z][A-Z0-9_]+$');
          }
        });
        if ((qc.status === 'WARN' || qc.status === 'FAIL') && qc.reasons.length === 0) {
          errors.push(p + '.qc.reasons: must be non-empty when qc.status is "' + qc.status + '"');
        }
        if (qc.status === 'PASS' && qc.reasons.length > 0) {
          errors.push(p + '.qc.reasons: must be empty when qc.status is "PASS"');
        }
      }
      if (!isPlainObject(qc.metrics)) {
        errors.push(p + '.qc.metrics: must be an object');
      } else {
        const mReq = ['mean_depth', 'breadth_10x_pct', 'pct_mapped', 'contamination_estimate_pct'];
        const mAll = mReq.concat(['median_depth', 'contamination_method', 'q30_rate_pct', 'gc_content_pct']);
        checkAllowedKeys(qc.metrics, mAll, mReq, p + '.qc.metrics', errors);
        ['mean_depth', 'median_depth'].forEach(function (k) {
          const val = qc.metrics[k];
          if (val !== undefined && val !== null && (!isFiniteNumber(val) || val < 0)) {
            errors.push(p + '.qc.metrics.' + k + ': must be null or number >= 0');
          }
        });
        ['breadth_10x_pct', 'pct_mapped', 'contamination_estimate_pct', 'q30_rate_pct', 'gc_content_pct'].forEach(function (k) {
          const val = qc.metrics[k];
          if (val !== undefined && val !== null && (!isFiniteNumber(val) || val < 0 || val > 100)) {
            errors.push(p + '.qc.metrics.' + k + ': must be null or number in [0, 100]');
          }
        });
      }
    }

    // Lineage
    if (data.lineage !== null) {
      if (!isPlainObject(data.lineage)) {
        errors.push(p + '.lineage: must be an object or null');
      } else {
        checkAllowedKeys(
          data.lineage,
          ['main_lineage', 'sub_lineage', 'mixed_infection', 'supporting_lineages'],
          ['main_lineage', 'sub_lineage', 'mixed_infection'],
          p + '.lineage',
          errors
        );
        if (typeof data.lineage.mixed_infection !== 'boolean') {
          errors.push(p + '.lineage.mixed_infection: must be boolean');
        }
      }
    }

    // dr_type
    if (data.dr_type !== undefined && data.dr_type !== null && DR_TYPES.indexOf(data.dr_type) === -1) {
      errors.push(p + '.dr_type: invalid value "' + String(data.dr_type) + '"');
    }

    // Resistance
    if (!Array.isArray(data.resistance)) {
      errors.push(p + '.resistance: must be an array');
    } else {
      if (qc && qc.status === 'FAIL' && data.resistance.length > 0) {
        errors.push(p + '.resistance: QC-FAIL samples must not emit drug-resistance interpretation calls');
      }
      const seenDrugs = new Set();
      data.resistance.forEach(function (entry, idx) {
        const ep = p + '.resistance[' + idx + ']';
        if (!isPlainObject(entry)) {
          errors.push(ep + ': must be an object');
          return;
        }
        checkAllowedKeys(
          entry,
          ['drug_code', 'drug_name', 'call', 'supporting_variants', 'interpretation_note'],
          ['drug_code', 'drug_name', 'call', 'supporting_variants'],
          ep,
          errors
        );
        const vocabDrug = DRUG_VOCABULARY[entry.drug_code];
        if (!vocabDrug) {
          errors.push(ep + '.drug_code: unknown drug code "' + String(entry.drug_code) + '"');
        } else {
          if (seenDrugs.has(entry.drug_code)) {
            errors.push(ep + '.drug_code: duplicate drug code "' + entry.drug_code + '"');
          }
          seenDrugs.add(entry.drug_code);
          if (entry.drug_name !== vocabDrug.name) {
            errors.push(ep + '.drug_name: expected "' + vocabDrug.name + '" for "' + entry.drug_code + '", got "' + String(entry.drug_name) + '"');
          }
        }
        if (CALL_VALUES.indexOf(entry.call) === -1) {
          errors.push(ep + '.call: must be S, R, or U');
        }
        if (!Array.isArray(entry.supporting_variants)) {
          errors.push(ep + '.supporting_variants: must be an array');
        } else {
          entry.supporting_variants.forEach(function (v, vIdx) {
            const vp = ep + '.supporting_variants[' + vIdx + ']';
            if (!isPlainObject(v)) {
              errors.push(vp + ': must be an object');
              return;
            }
            checkAllowedKeys(
              v,
              ['gene', 'locus_tag', 'hgvs', 'nucleotide_change', 'variant_type', 'allele_frequency', 'depth', 'who_confidence_grade', 'filter'],
              ['gene', 'hgvs', 'allele_frequency', 'depth', 'who_confidence_grade'],
              vp,
              errors
            );
            if (typeof v.gene !== 'string' || !v.gene) errors.push(vp + '.gene: must be non-empty string');
            if (!isValidHgvs(v.hgvs)) errors.push(vp + '.hgvs: "' + String(v.hgvs) + '" is not canonical HGVS');
            if (!isFiniteNumber(v.allele_frequency) || v.allele_frequency < 0 || v.allele_frequency > 1) {
              errors.push(vp + '.allele_frequency: must be number in [0, 1]');
            }
            if (!isNonNegInt(v.depth)) errors.push(vp + '.depth: must be integer >= 0');
            if (WHO_CONFIDENCE_GRADES.indexOf(v.who_confidence_grade) === -1) {
              errors.push(vp + '.who_confidence_grade: invalid WHO confidence grade "' + String(v.who_confidence_grade) + '"');
            }
          });
        }
      });
    }

    // Heteroresistance flags
    if (!Array.isArray(data.heteroresistance_flags)) {
      errors.push(p + '.heteroresistance_flags: must be an array');
    } else {
      data.heteroresistance_flags.forEach(function (flag, idx) {
        const fp = p + '.heteroresistance_flags[' + idx + ']';
        if (!isPlainObject(flag)) {
          errors.push(fp + ': must be an object');
          return;
        }
        checkAllowedKeys(
          flag,
          ['drug_code', 'gene', 'hgvs', 'allele_frequency', 'depth', 'who_confidence_grade', 'source', 'note'],
          ['drug_code', 'gene', 'hgvs', 'allele_frequency', 'depth', 'who_confidence_grade', 'source'],
          fp,
          errors
        );
        if (!DRUG_VOCABULARY[flag.drug_code]) {
          errors.push(fp + '.drug_code: unknown drug code "' + String(flag.drug_code) + '"');
        }
        if (typeof flag.gene !== 'string' || !flag.gene) errors.push(fp + '.gene: must be non-empty string');
        if (!isValidHgvs(flag.hgvs)) errors.push(fp + '.hgvs: "' + String(flag.hgvs) + '" is not canonical HGVS');
        if (!isFiniteNumber(flag.allele_frequency) || flag.allele_frequency < 0 || flag.allele_frequency > 1) {
          errors.push(fp + '.allele_frequency: must be number in [0, 1]');
        }
        if (!isNonNegInt(flag.depth)) errors.push(fp + '.depth: must be integer >= 0');
        if (WHO_CONFIDENCE_GRADES.indexOf(flag.who_confidence_grade) === -1) {
          errors.push(fp + '.who_confidence_grade: invalid WHO confidence grade');
        }
        if (HET_SOURCES.indexOf(flag.source) === -1) {
          errors.push(fp + '.source: must be one of ' + HET_SOURCES.join(', '));
        }
      });
    }

    // Cluster
    if (data.cluster !== null) {
      if (!isPlainObject(data.cluster)) {
        errors.push(p + '.cluster: must be an object or null');
      } else {
        checkAllowedKeys(
          data.cluster,
          ['cluster_id', 'nearest_neighbour_id', 'nearest_neighbour_snp_distance', 'snp_threshold', 'cluster_size', 'method'],
          ['cluster_id', 'nearest_neighbour_id', 'nearest_neighbour_snp_distance', 'snp_threshold'],
          p + '.cluster',
          errors
        );
        if (data.cluster.nearest_neighbour_snp_distance !== null && !isNonNegInt(data.cluster.nearest_neighbour_snp_distance)) {
          errors.push(p + '.cluster.nearest_neighbour_snp_distance: must be null or integer >= 0');
        }
        if (!isNonNegInt(data.cluster.snp_threshold)) {
          errors.push(p + '.cluster.snp_threshold: must be integer >= 0');
        }
      }
    }

    // Artifacts
    if (!isPlainObject(data.artifacts)) {
      errors.push(p + '.artifacts: must be an object');
    } else {
      checkAllowedKeys(
        data.artifacts,
        ['multiqc_report', 'vcf', 'vcf_index', 'bam', 'bam_index', 'tbprofiler_json', 'report'],
        ['multiqc_report', 'vcf', 'bam_index', 'report'],
        p + '.artifacts',
        errors
      );
    }

    return errors;
  }

  function validateBatchManifest(data) {
    const errors = [];
    if (!isPlainObject(data)) {
      return ['$: batch manifest must be a JSON object'];
    }

    const required = [
      'schema_version', 'disclaimer', 'batch_id', 'generated_at_utc',
      'pipeline_name', 'pipeline_version', 'tool_versions', 'reference',
      'catalogue', 'summary', 'samples', 'artifacts'
    ];
    checkAllowedKeys(data, required, required, '$', errors);

    if (data.schema_version !== SCHEMA_VERSION) {
      errors.push('$.schema_version: expected "' + SCHEMA_VERSION + '", got ' + JSON.stringify(data.schema_version));
    }

    const disc = typeof data.disclaimer === 'string' ? data.disclaimer : '';
    if (disc.length < 20 || disc.toLowerCase().indexOf('not') === -1 || disc.toLowerCase().indexOf('diagnostic') === -1) {
      errors.push('$.disclaimer: must explicitly state this is not a clinical diagnostic tool (>= 20 chars)');
    }

    errors.push.apply(errors, validateBatchId(data.batch_id, '$.batch_id'));
    if (!isValidDateTime(data.generated_at_utc)) {
      errors.push('$.generated_at_utc: must be a valid RFC 3339 date-time with timezone');
    }
    if (typeof data.pipeline_name !== 'string' || !data.pipeline_name) {
      errors.push('$.pipeline_name: must be a non-empty string');
    }
    if (typeof data.pipeline_version !== 'string' || !RE_SEMVER.test(data.pipeline_version)) {
      errors.push('$.pipeline_version: must match semver');
    }
    validateToolVersions(data.tool_versions, '$.tool_versions', errors);
    validateReference(data.reference, '$.reference', errors);
    validateCatalogue(data.catalogue, '$.catalogue', errors);

    if (!isPlainObject(data.artifacts)) {
      errors.push('$.artifacts: must be an object');
    } else {
      checkAllowedKeys(
        data.artifacts,
        ['multiqc_report', 'batch_report', 'collated_summary', 'validation_summary', 'phylogeny_tree', 'snp_distance_matrix'],
        ['multiqc_report', 'batch_report'],
        '$.artifacts',
        errors
      );
    }

    const samples = Array.isArray(data.samples) ? data.samples : null;
    if (!samples || samples.length === 0) {
      errors.push('$.samples: must be a non-empty array');
    }

    const summary = isPlainObject(data.summary) ? data.summary : null;
    if (!summary) {
      errors.push('$.summary: must be an object');
    } else {
      checkAllowedKeys(
        summary,
        ['total_samples', 'qc_pass', 'qc_warn', 'qc_fail', 'flagged_heteroresistance_samples', 'cluster_count', 'lineage_counts', 'resistance_counts_by_drug'],
        ['total_samples', 'qc_pass', 'qc_warn', 'qc_fail', 'flagged_heteroresistance_samples', 'lineage_counts', 'resistance_counts_by_drug'],
        '$.summary',
        errors
      );
      if (isPlainObject(summary.resistance_counts_by_drug)) {
        Object.keys(summary.resistance_counts_by_drug).forEach(function (dc) {
          if (!DRUG_VOCABULARY[dc]) {
            errors.push('$.summary.resistance_counts_by_drug: unknown drug code "' + dc + '"');
          }
        });
      }
    }

    if (samples && samples.length > 0) {
      const qcCounts = { PASS: 0, WARN: 0, FAIL: 0 };
      let hetFlagged = 0;
      const seenSampleIds = new Set();

      samples.forEach(function (sample, idx) {
        const sp = '$.samples[' + idx + ']';
        errors.push.apply(errors, validateSampleManifest(sample, sp));
        if (!isPlainObject(sample)) return;
        if (sample.sample_id) {
          if (seenSampleIds.has(sample.sample_id)) {
            errors.push(sp + '.sample_id: duplicate sample_id "' + sample.sample_id + '" in batch');
          }
          seenSampleIds.add(sample.sample_id);
        }
        if (sample.batch_id !== data.batch_id) {
          errors.push(sp + '.batch_id ("' + String(sample.batch_id) + '") != batch.batch_id ("' + String(data.batch_id) + '")');
        }
        if (sample.qc && Object.prototype.hasOwnProperty.call(qcCounts, sample.qc.status)) {
          qcCounts[sample.qc.status]++;
        }
        if (Array.isArray(sample.heteroresistance_flags) && sample.heteroresistance_flags.length > 0) {
          hetFlagged++;
        }
      });

      if (summary) {
        if (summary.total_samples !== samples.length) {
          errors.push('$.summary.total_samples (' + summary.total_samples + ') != samples.length (' + samples.length + ')');
        }
        if (summary.qc_pass !== qcCounts.PASS) {
          errors.push('$.summary.qc_pass (' + summary.qc_pass + ') != observed (' + qcCounts.PASS + ')');
        }
        if (summary.qc_warn !== qcCounts.WARN) {
          errors.push('$.summary.qc_warn (' + summary.qc_warn + ') != observed (' + qcCounts.WARN + ')');
        }
        if (summary.qc_fail !== qcCounts.FAIL) {
          errors.push('$.summary.qc_fail (' + summary.qc_fail + ') != observed (' + qcCounts.FAIL + ')');
        }
        if (summary.flagged_heteroresistance_samples !== hetFlagged) {
          errors.push('$.summary.flagged_heteroresistance_samples (' + summary.flagged_heteroresistance_samples + ') != observed (' + hetFlagged + ')');
        }
      }
    }

    return errors;
  }

  function normalizeSampleManifestToRecord(sample, batchMeta) {
    const resistant = [];
    const uncertain = [];
    (sample.resistance || []).forEach(function (entry) {
      if (entry.call === 'R') resistant.push(entry.drug_code);
      if (entry.call === 'U') uncertain.push(entry.drug_code);
    });
    return {
      sample_id: sample.sample_id,
      batch_id: sample.batch_id,
      platform: sample.platform,
      assay: sample.assay,
      pipeline_name: sample.pipeline_name || (batchMeta && batchMeta.pipeline_name) || '',
      pipeline_version: sample.pipeline_version || (batchMeta && batchMeta.pipeline_version) || '',
      catalogue: sample.catalogue || (batchMeta && batchMeta.catalogue) || null,
      reference: sample.reference || (batchMeta && batchMeta.reference) || null,
      generated_at_utc: sample.generated_at_utc || (batchMeta && batchMeta.generated_at_utc) || null,
      qc_status: sample.qc.status,
      qc_reasons: sample.qc.reasons.slice(),
      qc_metrics: Object.assign({}, sample.qc.metrics),
      dr_type: sample.dr_type || null,
      resistant_drugs: resistant,
      uncertain_drugs: uncertain,
      resistance: (sample.resistance || []).map(function (r) {
        return {
          drug_code: r.drug_code,
          drug_name: r.drug_name,
          call: r.call,
          supporting_variants: (r.supporting_variants || []).slice()
        };
      }),
      heteroresistance_flags: (sample.heteroresistance_flags || []).slice(),
      het_flag_count: (sample.heteroresistance_flags || []).length,
      lineage: sample.lineage ? Object.assign({}, sample.lineage) : null,
      cluster: sample.cluster ? Object.assign({}, sample.cluster) : null,
      report_path: (sample.artifacts && sample.artifacts.report) || null,
      batch_report_path: (batchMeta && batchMeta.batch_report) || null
    };
  }

  function splitListToken(str) {
    const s = String(str || '').trim();
    if (!s || s === '-' || s === '—' || s.toUpperCase() === 'NONE') return [];
    return s.split(/[;|]/).map(function (x) { return x.trim(); }).filter(Boolean);
  }

  function parseAndValidateFlattenedManifestCsv(csvText) {
    const parsed = parseCsv(csvText);
    if (!parsed.ok) {
      return { ok: false, format: 'csv', errors: [parsed.error], batchMeta: null, records: [] };
    }

    const errors = [];
    FLATTENED_CSV_REQUIRED_COLUMNS.forEach(function (col) {
      if (parsed.headers.indexOf(col) === -1) {
        errors.push('Missing required flattened manifest CSV column: "' + col + '"');
      }
    });
    if (errors.length > 0) {
      return { ok: false, format: 'csv', errors: errors, batchMeta: null, records: [] };
    }
    if (parsed.records.length === 0) {
      return { ok: false, format: 'csv', errors: ['Flattened manifest CSV contains no data rows'], batchMeta: null, records: [] };
    }

    const seenIds = new Set();
    const batchIds = new Set();
    const records = [];

    parsed.records.forEach(function (row, idx) {
      const label = 'row[' + idx + '] (sample_id="' + (row.sample_id || '') + '")';
      errors.push.apply(errors, validateSampleId(row.sample_id, label + '.sample_id'));
      if (row.sample_id) {
        if (seenIds.has(row.sample_id)) {
          errors.push(label + ': duplicate sample_id "' + row.sample_id + '"');
        }
        seenIds.add(row.sample_id);
      }
      errors.push.apply(errors, validateBatchId(row.batch_id, label + '.batch_id'));
      if (row.batch_id) batchIds.add(row.batch_id);

      const qcStatus = row.qc_status;
      if (QC_STATUSES.indexOf(qcStatus) === -1) {
        errors.push(label + '.qc_status: must be PASS, WARN, or FAIL (got "' + qcStatus + '")');
      }

      const qcReasons = splitListToken(row.qc_reasons);
      qcReasons.forEach(function (r) {
        if (!RE_QC_REASON.test(r)) {
          errors.push(label + '.qc_reasons: reason "' + r + '" must match ^[A-Z][A-Z0-9_]+$');
        }
      });
      if ((qcStatus === 'WARN' || qcStatus === 'FAIL') && qcReasons.length === 0) {
        errors.push(label + '.qc_reasons: must be non-empty when qc_status is "' + qcStatus + '"');
      }
      if (qcStatus === 'PASS' && qcReasons.length > 0) {
        errors.push(label + '.qc_reasons: must be empty when qc_status is "PASS"');
      }

      const drType = row.dr_type || null;
      if (drType !== null && DR_TYPES.indexOf(drType) === -1) {
        errors.push(label + '.dr_type: invalid value "' + drType + '"');
      }

      const resistantDrugs = splitListToken(row.resistant_drugs);
      resistantDrugs.forEach(function (dc) {
        if (!DRUG_VOCABULARY[dc]) {
          errors.push(label + '.resistant_drugs: unknown canonical drug code "' + dc + '"');
        }
      });
      if (qcStatus === 'FAIL' && resistantDrugs.length > 0) {
        errors.push(label + '.resistant_drugs: QC-FAIL sample must not list resistant drugs');
      }

      const hetRaw = row.het_flag_count === '' ? '0' : row.het_flag_count;
      if (!/^[0-9]+$/.test(hetRaw)) {
        errors.push(label + '.het_flag_count: must be a non-negative integer');
      }
      const hetCount = parseInt(hetRaw, 10) || 0;

      let nnDist = null;
      if (row.nearest_neighbour_snp_distance !== '') {
        if (!/^[0-9]+$/.test(row.nearest_neighbour_snp_distance)) {
          errors.push(label + '.nearest_neighbour_snp_distance: must be empty or non-negative integer');
        } else {
          nnDist = parseInt(row.nearest_neighbour_snp_distance, 10);
        }
      }

      const nnId = row.nearest_neighbour_id ? row.nearest_neighbour_id.trim() : null;
      if (nnId) {
        errors.push.apply(errors, validateSampleId(nnId, label + '.nearest_neighbour_id'));
      }

      const platform = row.platform && PLATFORMS.indexOf(row.platform) !== -1 ? row.platform : 'illumina';
      const assay = row.assay && ASSAYS.indexOf(row.assay) !== -1 ? row.assay : 'wgs';

      records.push({
        sample_id: row.sample_id,
        batch_id: row.batch_id,
        platform: platform,
        assay: assay,
        pipeline_name: row.pipeline_name || 'tb-drug-resistance-pipeline',
        pipeline_version: row.pipeline_version || '1.7.0',
        catalogue: row.catalogue_version ? { name: 'WHO', version: row.catalogue_version, commit: 'flattened-csv' } : null,
        reference: null,
        generated_at_utc: null,
        qc_status: qcStatus,
        qc_reasons: qcReasons,
        qc_metrics: {
          mean_depth: row.mean_depth ? Number(row.mean_depth) : null,
          breadth_10x_pct: row.breadth_10x_pct ? Number(row.breadth_10x_pct) : null,
          pct_mapped: row.pct_mapped ? Number(row.pct_mapped) : null,
          contamination_estimate_pct: row.contamination_estimate_pct ? Number(row.contamination_estimate_pct) : null
        },
        dr_type: drType,
        resistant_drugs: resistantDrugs,
        uncertain_drugs: splitListToken(row.uncertain_drugs || ''),
        resistance: resistantDrugs.map(function (dc) {
          return {
            drug_code: dc,
            drug_name: DRUG_VOCABULARY[dc] ? DRUG_VOCABULARY[dc].name : dc,
            call: 'R',
            supporting_variants: []
          };
        }),
        heteroresistance_flags: [],
        het_flag_count: hetCount,
        lineage: (row.main_lineage || row.sub_lineage)
          ? { main_lineage: row.main_lineage || null, sub_lineage: row.sub_lineage || null, mixed_infection: false }
          : null,
        cluster: (row.cluster_id || nnDist !== null || nnId)
          ? {
              cluster_id: row.cluster_id || null,
              nearest_neighbour_id: nnId,
              nearest_neighbour_snp_distance: nnDist,
              snp_threshold: row.snp_threshold && /^[0-9]+$/.test(row.snp_threshold) ? parseInt(row.snp_threshold, 10) : 12
            }
          : null,
        report_path: row.report_path || null,
        batch_report_path: null
      });
    });

    if (batchIds.size > 1) {
      errors.push('Flattened manifest CSV contains multiple batch_id values: ' + Array.from(batchIds).join(', '));
    }

    if (errors.length > 0) {
      return { ok: false, format: 'csv', errors: errors, batchMeta: null, records: [] };
    }

    const batchId = Array.from(batchIds)[0];
    return {
      ok: true,
      format: 'csv',
      errors: [],
      batchMeta: {
        batch_id: batchId,
        pipeline_name: records[0].pipeline_name,
        pipeline_version: records[0].pipeline_version,
        catalogue: records[0].catalogue,
        generated_at_utc: null,
        batch_report: null
      },
      records: records
    };
  }

  function parseAndValidateManifestImport(rawText, filenameHint) {
    const trimmed = String(rawText || '').trim();
    if (!trimmed) {
      return { ok: false, format: 'unknown', errors: ['Input file or text is empty'], batchMeta: null, records: [] };
    }

    const hint = String(filenameHint || '').toLowerCase();
    const looksJson = trimmed[0] === '{' || trimmed[0] === '[' || hint.endsWith('.json');

    if (looksJson) {
      let parsed;
      try {
        parsed = JSON.parse(trimmed);
      } catch (err) {
        return {
          ok: false,
          format: 'json',
          errors: ['Invalid JSON syntax: ' + err.message],
          batchMeta: null,
          records: []
        };
      }

      // Accept either Batch Results Manifest v1 (preferred) or single Sample Results Manifest v1
      if (isPlainObject(parsed) && Object.prototype.hasOwnProperty.call(parsed, 'samples')) {
        const errors = validateBatchManifest(parsed);
        if (errors.length > 0) {
          return { ok: false, format: 'json', errors: errors, batchMeta: null, records: [] };
        }
        const batchMeta = {
          batch_id: parsed.batch_id,
          pipeline_name: parsed.pipeline_name,
          pipeline_version: parsed.pipeline_version,
          catalogue: parsed.catalogue,
          reference: parsed.reference,
          generated_at_utc: parsed.generated_at_utc,
          batch_report: (parsed.artifacts && parsed.artifacts.batch_report) || null
        };
        const records = parsed.samples.map(function (s) {
          return normalizeSampleManifestToRecord(s, batchMeta);
        });
        return { ok: true, format: 'json', errors: [], batchMeta: batchMeta, records: records };
      }

      if (isPlainObject(parsed) && Object.prototype.hasOwnProperty.call(parsed, 'sample_id')) {
        const errors = validateSampleManifest(parsed, '$');
        if (errors.length > 0) {
          return { ok: false, format: 'json', errors: errors, batchMeta: null, records: [] };
        }
        const batchMeta = {
          batch_id: parsed.batch_id,
          pipeline_name: parsed.pipeline_name,
          pipeline_version: parsed.pipeline_version,
          catalogue: parsed.catalogue,
          reference: parsed.reference,
          generated_at_utc: parsed.generated_at_utc,
          batch_report: null
        };
        return {
          ok: true,
          format: 'json',
          errors: [],
          batchMeta: batchMeta,
          records: [normalizeSampleManifestToRecord(parsed, batchMeta)]
        };
      }

      return {
        ok: false,
        format: 'json',
        errors: ['JSON payload is neither a Batch Results Manifest v1 (missing "samples") nor a Per-Sample Results Manifest v1 (missing "sample_id")'],
        batchMeta: null,
        records: []
      };
    }

    return parseAndValidateFlattenedManifestCsv(trimmed);
  }

  return {
    SCHEMA_VERSION: SCHEMA_VERSION,
    DRUG_VOCABULARY: DRUG_VOCABULARY,
    WHO_CONFIDENCE_GRADES: WHO_CONFIDENCE_GRADES,
    DR_TYPES: DR_TYPES,
    QC_STATUSES: QC_STATUSES,
    PLATFORMS: PLATFORMS,
    ASSAYS: ASSAYS,
    SAMPLESHEET_COLUMNS: SAMPLESHEET_COLUMNS,
    FLATTENED_CSV_REQUIRED_COLUMNS: FLATTENED_CSV_REQUIRED_COLUMNS,
    parseCsv: parseCsv,
    formatCsv: formatCsv,
    isValidHgvs: isValidHgvs,
    validateSampleId: validateSampleId,
    validateBatchId: validateBatchId,
    validateSamplesheetRows: validateSamplesheetRows,
    validateSamplesheetCsvText: validateSamplesheetCsvText,
    serializeSamplesheetCsv: serializeSamplesheetCsv,
    validateSampleManifest: validateSampleManifest,
    validateBatchManifest: validateBatchManifest,
    parseAndValidateFlattenedManifestCsv: parseAndValidateFlattenedManifestCsv,
    parseAndValidateManifestImport: parseAndValidateManifestImport
  };
});
