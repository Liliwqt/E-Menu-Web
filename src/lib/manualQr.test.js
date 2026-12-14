import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readManualQrFile, safeManualQrImage } from './manualQr.js';
import { can, CAP } from './permissions.js';

const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGP4DwQACfsD/fteaysAAAAASUVORK5CYII=';

test('manual QR management belongs to owners and managers, while billing stays owner-only', () => {
  assert.equal(can('owner', CAP.MANAGE_MANUAL_QR), true);
  assert.equal(can('manager', CAP.MANAGE_MANUAL_QR), true);
  assert.equal(can('staff', CAP.MANAGE_MANUAL_QR), false);
  assert.equal(can('manager', CAP.MANAGE_BILLING), false);
});

test('local raster files become embedded previews without a network image service', async () => {
  const bytes = Buffer.from(png.split(',')[1], 'base64');
  const file = new Blob([bytes], { type: 'image/png' });
  assert.equal(await readManualQrFile(file), png);
  assert.equal(safeManualQrImage(png), png);
});

test('uploaded active content, remote destinations, disguised files and oversized images are rejected', async () => {
  for (const input of ['https://example.test/qr.png', 'data:image/svg+xml;base64,PHN2Zy8+', 'data:image/png;base64,aHRtbA==', 'data:image/png;base64,!!!!']) {
    assert.equal(safeManualQrImage(input), null);
  }
  for (const file of [new Blob(['<svg/>'], { type: 'image/svg+xml' }), new Blob(['html'], { type: 'image/png' }),
    new Blob([new Uint8Array(512001)], { type: 'image/png' })]) await assert.rejects(() => readManualQrFile(file));
});
