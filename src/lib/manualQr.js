export const MAX_QR_BYTES = 512000;

/** Embedded raster only: a QR preview must never contact an image host. */
export function safeManualQrImage(value) {
  if (typeof value !== 'string' || value.length > 683000 || !/^data:image\/(png|jpeg);base64,[A-Za-z0-9+/]+={0,2}$/.test(value)) return null;
  try {
    const bytes = atob(value.split(',')[1]);
    if (bytes.length > MAX_QR_BYTES) return null;
    if (value.startsWith('data:image/png;') && bytes.startsWith('\x89PNG\r\n\x1a\n')) return value;
    if (value.startsWith('data:image/jpeg;') && bytes.startsWith('\xff\xd8\xff')) return value;
  } catch { /* Malformed base64 is not a preview. */ }
  return null;
}

export async function readManualQrFile(file) {
  if (!file || !['image/png', 'image/jpeg'].includes(file.type) || file.size <= 0 || file.size > MAX_QR_BYTES) {
    throw new Error('Choose a PNG or JPEG under 500 KB. SVG, GIF and other files are not supported.');
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 8192) binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  const image = safeManualQrImage(`data:${file.type};base64,${btoa(binary)}`);
  if (!image) throw new Error('This file is not a valid PNG or JPEG. Choose another QR image.');
  return image;
}
