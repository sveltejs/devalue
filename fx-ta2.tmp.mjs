import { encode64 } from './src/base64.js';
const v = new Uint8Array(Array.from({ length: 10 * 1024 }, (_, i) => i % 256));
const t = (label, f, n = 5000) => { for (let i = 0; i < 500; i++) f(); const s = performance.now(); for (let i = 0; i < n; i++) f(); console.log(label.padEnd(52), ((performance.now() - s) / n * 1000).toFixed(2) + ' µs'); };
const b = encode64(v.buffer);
const flat = ('$B' + b).split('').join('');
t('JSON.stringify(cons "$B"+b64) in array', () => JSON.stringify(['$:Uint8Array', '$B' + b]));
t('JSON.stringify(flat string) in array', () => JSON.stringify(['$:Uint8Array', flat]));
t('JSON.stringify(b64 only, flat)', () => JSON.stringify(b));
t('concat like main: "\\"$B" + b64 + "\\""', () => { const s = '["$:Uint8Array","$B' + b + '"]'; return s.length; });
t('/[\\u0000-\\u001f"\\\\]/.test(b64)', () => /[\u0000-\u001f"\\]/.test(b));
console.log('JSON.rawJSON available:', typeof JSON.rawJSON);
if (typeof JSON.rawJSON === 'function') {
  t('JSON.rawJSON creation', () => JSON.rawJSON('"$B' + b + '"'));
  const raw = JSON.rawJSON('"$B' + b + '"');
  t('JSON.stringify with a rawJSON', () => JSON.stringify(['$:Uint8Array', raw]));
  t('rawJSON creation + stringify', () => JSON.stringify(['$:Uint8Array', JSON.rawJSON('"$B' + b + '"')]));
}
