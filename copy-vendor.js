// pdf.js ve pdf-lib dosyalarını renderer/vendor klasörüne kopyalar (npm install sonrası otomatik çalışır)
const fs = require('fs'), path = require('path');
const out = path.join(__dirname, 'renderer', 'vendor');
fs.mkdirSync(out, { recursive: true });
[
  ['pdfjs-dist/build/pdf.min.js', 'pdf.min.js'],
  ['pdfjs-dist/build/pdf.worker.min.js', 'pdf.worker.min.js'],
  ['pdf-lib/dist/pdf-lib.min.js', 'pdf-lib.min.js'],
].forEach(([s, d]) => fs.copyFileSync(path.join(__dirname, 'node_modules', s), path.join(out, d)));
