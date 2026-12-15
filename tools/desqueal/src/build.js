// Inlines core.js and worker.js into page.html -> ../Desqueal.html (one self-contained file).
const fs = require('fs'), path = require('path');
const rd = f => fs.readFileSync(path.join(__dirname, f), 'utf8');
const wasm = fs.readFileSync(path.join(__dirname, 'vendor', 'lame-mp3.wasm')).toString('base64');
const js = rd('core.js') + '\nvar LAME_WASM_B64 = "' + wasm + '";\n' + rd('mp3enc.js') + '\n' + rd('worker.js');
if (/<\/script/i.test(js)) throw new Error('script text would close the tag');
const html = rd('page.html').replace('/*CORE*/\n/*WORKER*/', () => js);
fs.writeFileSync(path.join(__dirname, '..', 'Desqueal.html'), html);
console.log('wrote Desqueal.html', (html.length / 1024).toFixed(0) + ' KB');
