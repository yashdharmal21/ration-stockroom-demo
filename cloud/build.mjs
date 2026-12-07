import {copyFile, mkdir, readFile, writeFile} from 'node:fs/promises';

const root = new URL('../', import.meta.url);
const dist = new URL('./dist/', import.meta.url);
const assets = new URL('public/', dist);
await mkdir(assets, {recursive:true});

const source = await readFile(new URL('demo.js',root),'utf8');
const take = (start,end) => {
  const first = source.indexOf(start);
  const last = source.indexOf(end,first + start.length);
  if (first < 0 || last < 0) throw new Error('Missing stockroom source section: ' + start);
  return source.slice(first,last);
};
const vendor = await readFile(new URL('xlsx.js',root),'utf8');
await writeFile(new URL('xlsx.mjs',dist),vendor + '\nexport default XLSX;\n');
const helpers = [
  take("  const items =", "  const mode ="),
  take("  const salesColumns =", "  function demoHolder"),
  take("  function findHolder", "  async function parseRegister"),
  take("  async function parseRegister", "  function requireStaff"),
].join('\n').replaceAll("window.XLSX","XLSX")
  .replace("if (!password || (!shop && (password.length < 12 || password.length > 256)))", "if (!password)")
  .replace("allotments:{}};","token:crypto.randomUUID(),allotments:{}};");
const exports = 'items, salesColumns, ledgerColumns, receiptColumns, summaryColumns, stockSchemes, schemeRates, familyCoverage, fail, stamp, monthValue, findHolder, balances, stockBalances, profile, issue, reverse, resetPlan, resetMonth, saveHolder, adjust, saveStaff, sales, summary, ledgerRows, parseRegister, applyRegister, parseReceipts, applyReceipts, receiveStock, allocateStock';
await writeFile(new URL('core.mjs',dist), "import XLSX from './xlsx.mjs';\n" + helpers + '\nexport {' + exports + '};\n');
await copyFile(new URL('worker.mjs',import.meta.url),new URL('worker.mjs',dist));
for (const path of ['app.js','app.css','qr-scanner.js','qrcode.js','jsQR-LICENSE.txt','XLSX-LICENSE.txt']) {
  await copyFile(new URL(path,root),new URL(path,assets));
}
await copyFile(new URL('online.js',import.meta.url),new URL('online.js',assets));
for (const path of ['initialize.html','initialize.js','scheme-setup.html','scheme-setup.js']) {
  await copyFile(new URL(path,import.meta.url),new URL(path,assets));
}
let page = await readFile(new URL('offline.html',root),'utf8');
page = page.replace('connect-src \'none\'','connect-src \'self\'')
  .replace('    <section class="login-intro">','    <section class="login-intro" hidden>')
  .replace('  <main id="login" class="login" hidden>','  <main id="login" class="login online-login" hidden>')
  .replace('  <script defer src="./xlsx.js"></script>\n','')
  .replace(/<script defer src="\.\/demo\.js[^"]*"><\/script>/,'<script defer src="./online.js"></script>')
  .replace(/        <div class="demo-options"[\s\S]*?        <p id="login-error"/,
    '        <p id="login-error"')
  .replace('Demo workspace · Fictional records','Shared shop register')
  .replace('        <h2>Staff sign-in</h2>','        <div class="brand"><span class="brand-mark">RS</span><span>Ration Stockroom</span></div>\n        <h2>Staff sign-in</h2>')
  .replace(/      <form id="shop-setup"[\s\S]*?<\/form>\n/,'');
await writeFile(new URL('index.html',assets),page);
const app = await readFile(new URL('app.js',root),'utf8');
const tail = app.indexOf('const shop = window.stockroomDemo.shop;');
await writeFile(new URL('app.js',assets),app.slice(0,tail) + 'session().catch(() => showLogin());\n');
const css = `
.online-login {
  grid-template-columns:1fr;
  background:
    radial-gradient(ellipse at 10% 0%,#d9e9df,transparent 60%),
    radial-gradient(ellipse at 95% 100%,#efe2c9,transparent 62%),
    #f5f6f0;
}
.online-login .login-main {padding:clamp(1rem,4vw,2rem)}
.online-login .login-form {
  background:#fff;
  border:1px solid var(--line);
  border-radius:16px;
  padding:clamp(1.25rem,5vw,2rem);
  box-shadow:0 16px 45px #143e351a;
}
`;
const appCss = await readFile(new URL('app.css',assets),'utf8');
await writeFile(new URL('app.css',assets),appCss + css);
