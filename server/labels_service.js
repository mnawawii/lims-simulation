'use strict';

const PDFDocument = require('pdfkit');
const QRCode = require('qrcode');

const MM_TO_PT = 72 / 25.4;

const LABEL_PRESETS = Object.freeze({
  cryotube_38x19: { key: 'cryotube_38x19', label: 'Cryo-tube 38×19 mm (Default)', widthMm: 38, heightMm: 19, sheet: false },
  cryotube_25x13: { key: 'cryotube_25x13', label: 'Cryo-tube Kecil 25×13 mm', widthMm: 25, heightMm: 13, sheet: false },
  cryobox_50x25: { key: 'cryobox_50x25', label: 'Cryobox 50×25 mm', widthMm: 50, heightMm: 25, sheet: false },
  a4_sheet: { key: 'a4_sheet', label: 'Lembar Stiker A4 (3×8 label)', widthMm: 210, heightMm: 297, sheet: true }
});

/**
 * Generates a printable PDF containing ONLY pseudonymous identifiers + QR codes.
 * Intentionally accepts only { code, subtitle, location } and NEVER patient PII.
 */
async function generateLabelsPdfBuffer({ preset = 'cryotube_38x19', labels = [] }) {
  const cfg = LABEL_PRESETS[preset] || LABEL_PRESETS.cryotube_38x19;
  if (!Array.isArray(labels) || labels.length === 0) {
    throw new Error('Minimal satu label diperlukan untuk membuat PDF.');
  }

  // Strictly sanitize to pseudonymous fields only
  const safeLabels = labels.map((l) => ({
    code: String(l.code || '').trim(),
    subtitle: String(l.subtitle || '').trim().slice(0, 40),
    location: String(l.location || '').trim().slice(0, 40)
  }));

  for (const l of safeLabels) {
    if (!l.code) throw new Error('Setiap label wajib memiliki kode pseudonim.');
  }

  // Pre-generate QR PNG buffers
  const qrBuffers = await Promise.all(
    safeLabels.map((l) => QRCode.toBuffer(l.code, { type: 'png', margin: 0, width: 120, errorCorrectionLevel: 'M' }))
  );

  return new Promise((resolve, reject) => {
    const chunks = [];
    const doc = new PDFDocument({
      autoFirstPage: false,
      compress: false, // keep text streams inspectable in automated PII-absence tests
      info: {
        Title: 'LIMS-Target Pseudonymous Labels',
        Author: 'LIMS-Target'
      }
    });

    doc.on('data', (chunk) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    if (!cfg.sheet) {
      const w = cfg.widthMm * MM_TO_PT;
      const h = cfg.heightMm * MM_TO_PT;
      const pad = 2.5 * MM_TO_PT;
      const qrSize = Math.min(h - pad * 2, w * 0.36);

      safeLabels.forEach((lbl, idx) => {
        doc.addPage({ size: [w, h], margin: 0 });
        doc.image(qrBuffers[idx], pad, (h - qrSize) / 2, { width: qrSize, height: qrSize });
        const textX = pad + qrSize + 2 * MM_TO_PT;
        const textW = w - textX - pad;
        const fontSize = cfg.heightMm <= 14 ? 6 : 7.5;
        doc.font('Helvetica-Bold').fontSize(fontSize).text(lbl.code, textX, pad, { width: textW, lineBreak: false });
        if (lbl.subtitle) {
          doc.font('Helvetica').fontSize(fontSize - 1.2).text(lbl.subtitle, textX, pad + fontSize + 1.5, { width: textW, lineBreak: false });
        }
        if (lbl.location) {
          doc.font('Helvetica').fontSize(fontSize - 1.5).text(lbl.location, textX, pad + (fontSize + 1.5) * 2, { width: textW, lineBreak: false });
        }
      });
    } else {
      // A4 3x8 sticker grid
      const pageW = 210 * MM_TO_PT;
      const pageH = 297 * MM_TO_PT;
      const marginX = 12 * MM_TO_PT;
      const marginY = 14 * MM_TO_PT;
      const cols = 3;
      const rows = 8;
      const cellW = (pageW - marginX * 2) / cols;
      const cellH = (pageH - marginY * 2) / rows;
      const qrSize = 20 * MM_TO_PT;

      safeLabels.forEach((lbl, idx) => {
        const posInPage = idx % (cols * rows);
        if (posInPage === 0) doc.addPage({ size: [pageW, pageH], margin: 0 });
        const r = Math.floor(posInPage / cols);
        const c = posInPage % cols;
        const x = marginX + c * cellW;
        const y = marginY + r * cellH;
        doc.rect(x + 2, y + 2, cellW - 4, cellH - 4).lineWidth(0.5).stroke('#cccccc');
        doc.image(qrBuffers[idx], x + 6, y + (cellH - qrSize) / 2, { width: qrSize, height: qrSize });
        const tx = x + qrSize + 10;
        const tw = cellW - qrSize - 14;
        doc.font('Helvetica-Bold').fontSize(8.5).text(lbl.code, tx, y + 8, { width: tw });
        if (lbl.subtitle) doc.font('Helvetica').fontSize(7.5).text(lbl.subtitle, tx, y + 22, { width: tw });
        if (lbl.location) doc.font('Helvetica').fontSize(7).text(lbl.location, tx, y + 34, { width: tw });
      });
    }

    doc.end();
  });
}

module.exports = {
  LABEL_PRESETS,
  generateLabelsPdfBuffer
};
