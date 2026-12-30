'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const rootDir = __dirname;
const srcDir = path.join(rootDir, 'src');
const outPath = path.join(rootDir, 'index.html');
const tmpPath = path.join(rootDir, 'index.html.build.tmp');

function failBuild(errors) {
  console.error('\n[build-src] FALHA NO BUILD — index.html NÃO foi sobrescrito:');
  errors.forEach((e, i) => console.error(`  ${i + 1}. ${e}`));
  try {
    if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
  } catch (_) {}
  process.exit(1);
}

function validateJsSyntax(code, label, errors) {
  try {
    new vm.Script(code, { filename: label });
  } catch (err) {
    errors.push(`Erro de sintaxe JS em "${label}": ${err.message}`);
  }
}

function runBuild() {
  const errors = [];

  // 1. Validar existência de /src e arquivos obrigatórios
  const requiredFiles = [
    path.join(srcDir, 'index.html'),
    path.join(srcDir, 'mobile.html')
  ];

  if (!fs.existsSync(srcDir)) {
    failBuild([
      `Diretório obrigatório "${srcDir}" não encontrado. O projeto atual está operando em modo HTML único (index.html na raiz).`
    ]);
  }

  requiredFiles.forEach((filePath) => {
    if (!fs.existsSync(filePath)) {
      errors.push(`Arquivo obrigatório ausente: ${path.relative(rootDir, filePath)}`);
    }
  });

  if (errors.length > 0) failBuild(errors);

  let html = fs.readFileSync(path.join(srcDir, 'index.html'), 'utf8');
  const mobileHtml = fs.readFileSync(path.join(srcDir, 'mobile.html'), 'utf8');

  // Validar estrutura mínima do mobile.html
  if (!mobileHtml.includes('<!DOCTYPE html>') || !mobileHtml.includes('</html>')) {
    errors.push('src/mobile.html parece incompleto (ausência de <!DOCTYPE html> ou </html>).');
  }

  // 2. Validar todas as referências locais de CSS (<link rel="stylesheet" href="css/...">)
  const cssRe = /<link\s+rel=["']stylesheet["']\s+href=["'](css\/[^"']+)["']\s*\/?>/gi;
  const cssRefs = [];
  html = html.replace(cssRe, (fullMatch, relPath) => {
    const absPath = path.join(srcDir, relPath);
    cssRefs.push(relPath);
    if (!fs.existsSync(absPath)) {
      errors.push(`Referência CSS quebrada em src/index.html: "${relPath}" não encontrado.`);
      return fullMatch;
    }
    const cssContent = fs.readFileSync(absPath, 'utf8');
    return `<style>\n${cssContent}\n  </style>`;
  });

  // 3. Sincronizar logo-data.js a partir de src/assets/logo-serra.png (se existir)
  const logoPngPath = path.join(srcDir, 'assets', 'logo-serra.png');
  const logoDataPath = path.join(srcDir, 'js', 'logo-data.js');
  if (fs.existsSync(logoPngPath)) {
    const b64 = fs.readFileSync(logoPngPath).toString('base64');
    const logoScript = `window.LOGO_SERRA_PINHOS_B64 = "data:image/png;base64,${b64}";\n`;
    fs.mkdirSync(path.dirname(logoDataPath), { recursive: true });
    fs.writeFileSync(logoDataPath, logoScript, 'utf8');
  }

  // 4. Validar referências locais de JS, ordem dos scripts e sintaxe
  const jsRe = /<script\s+src=["'](js\/[^"']+)["']\s*><\/script>/gi;
  const scriptOrder = [];
  html = html.replace(jsRe, (fullMatch, relPath) => {
    scriptOrder.push(relPath);
    if (relPath === 'js/mobile-loader.js') {
      const serialized = JSON.stringify(mobileHtml).replace(/<\/script/gi, '<\\/script');
      return `<script>\n    window.__INDEX_MOBILE_STANDALONE_HTML = ${serialized};\n  </script>`;
    }
    const absPath = path.join(srcDir, relPath);
    if (!fs.existsSync(absPath)) {
      errors.push(`Referência JS quebrada em src/index.html: "${relPath}" não encontrado.`);
      return fullMatch;
    }
    const jsContent = fs.readFileSync(absPath, 'utf8');
    validateJsSyntax(jsContent, relPath, errors);
    const safeJs = jsContent.replace(/<\/script/gi, '<\\/script');
    return `<script>\n${safeJs}\n  </script>`;
  });

  // Verificar ordem crítica de scripts quando presentes
  const idxFirebase = html.indexOf('firebase-app-compat.js');
  const idxSync = scriptOrder.findIndex((s) => /firebase|sync/i.test(s));
  if (idxFirebase === -1) {
    errors.push('SDK do Firebase (firebase-app-compat.js) não encontrado em src/index.html.');
  }
  if (idxSync >= 0 && html.indexOf('firebase-auth-compat.js') === -1) {
    errors.push('SDK do Firebase Auth (firebase-auth-compat.js) obrigatório antes do módulo de sincronização.');
  }

  // Detectar quaisquer referências locais restantes não resolvidas
  const brokenLocalSrc = html.match(/<(?:script|link)\b[^>]+(?:src|href)=["'](?:css|js)\/[^"']+["'][^>]*>/gi) || [];
  if (brokenLocalSrc.length > 0) {
    brokenLocalSrc.forEach((tag) => errors.push(`Referência local não resolvida após inline: ${tag}`));
  }

  // 5. Validar todos os blocos <script> inline no HTML final gerado
  const inlineScriptRe = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let m;
  let inlineCount = 0;
  while ((m = inlineScriptRe.exec(html)) !== null) {
    if (/\bsrc\s*=/i.test(m[1])) continue;
    const body = m[2].trim();
    if (!body) continue;
    inlineCount++;
    validateJsSyntax(body, `index.html#inline-script-${inlineCount}`, errors);
  }

  if (errors.length > 0) failBuild(errors);

  // 6. Gravação atômica: só substitui index.html após validação 100% aprovada
  fs.writeFileSync(tmpPath, html, 'utf8');
  fs.renameSync(tmpPath, outPath);

  const sizeKB = (Buffer.byteLength(html, 'utf8') / 1024).toFixed(1);
  console.log(`[build-src] Sucesso: index.html gerado atomicamente (${sizeKB} KB)`);
  console.log(`[build-src] CSS inlined: ${cssRefs.length} | JS inlined: ${scriptOrder.length} | Blocos inline validados: ${inlineCount}`);
}

runBuild();
