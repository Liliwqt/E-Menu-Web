// A complete, unqualified reply to the visible preview. Do not match just
// the start of a sentence: “yes, but …” may be a correction or a refusal.
const explicit = /^(?:yes(?:,? (?:please|go ahead|confirm|proceed|po))?|confirm|go ahead|please proceed|proceed|oo(?: po)?|opo|sige(?: po)?)[.!]*$/i;

export function confirmsPreview(text, domain) {
  if (explicit.test(text)) return true;
  const label = text.toLowerCase().replace(/[.!]+$/, '');
  if (domain === 'catalog') return label === 'confirm menu change' || label === 'confirm catalog change';
  return domain === 'stock' && label === 'confirm stock change';
}
