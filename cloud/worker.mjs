import XLSX from './xlsx.mjs';
import {
  items, salesColumns, ledgerColumns, receiptColumns, summaryColumns, stockSchemes, schemeRates, familyCoverage, fail, stamp, monthValue,
  findHolder, balances, stockBalances, profile, issue, reverse, resetPlan, resetMonth, saveHolder, adjust, saveStaff, sales, summary,
  ledgerRows, parseRegister, applyRegister, parseReceipts, applyReceipts, receiveStock, allocateStock,
} from './core.mjs';

const headers = {
  'Cache-Control':'no-store',
  'X-Content-Type-Options':'nosniff',
  'Referrer-Policy':'no-referrer',
  'Permissions-Policy':'camera=(self),microphone=(),geolocation=()',
  'Content-Security-Policy':"default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; media-src 'self' blob:",
};
const importDigest = '445c1c0eb742c5be5622b36e57628662ae90e7a801b87587c10062fc80986417';
const schemeImportDigest = '20da33aa3d73ff40e084a5a60a92c8269d5530b7603cf20f89f1f79dbc537d02';
const staffInfo = ({password,...staff}) => staff;
const admins = new Set(['staff','holders/save','sales/reverse','sales/reset','stock/adjust','stock/import','holders/monthly','stock/receipt','stock/allocate','workbook']);
const epoch = () => Math.floor(Date.now()/1000);
const hex = input => Array.from(new Uint8Array(input),byte=>byte.toString(16).padStart(2,'0')).join('');
const bytes = value => Uint8Array.from(value.match(/../g),part=>parseInt(part,16));
const encoder = new TextEncoder();
const digest = async value => hex(await crypto.subtle.digest('SHA-256',encoder.encode(value)));
const cookie = (token,ttl) => '__Host-stockroom=' + token + '; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=' + ttl;
const makeResponse = (body,status=200,extra={}) => new Response(body,{status,headers:{...headers,...extra}});
const json = (value,status=200,extra={}) => makeResponse(JSON.stringify(value),status,{'Content-Type':'application/json; charset=utf-8',...extra});

async function passwordHash(password,salt) {
  const key=await crypto.subtle.importKey('raw',encoder.encode(password),'PBKDF2',false,['deriveBits']);
  return hex(await crypto.subtle.deriveBits({name:'PBKDF2',hash:'SHA-256',salt:bytes(salt),iterations:100000},key,256));
}

function equalHash(a,b) {
  const right=bytes(b);
  return bytes(a).reduce((difference,byte,index)=>difference | (byte ^ right[index]),0)===0;
}

async function state(db) {
  const row=await db.prepare('SELECT revision,payload FROM register_state WHERE id=1').first();
  if (!row) fail('The shared register is being set up.',503);
  const stream=new Blob([new Uint8Array(row.payload)]).stream().pipeThrough(new DecompressionStream('gzip'));
  return {revision:row.revision,value:await new Response(stream).json()};
}

async function change(db,update) {
  for (let attempt=0;attempt<6;attempt++) {
    const {revision,value}=await state(db);
    const result=await update(value);
    const stream=new Blob([JSON.stringify(value)]).stream().pipeThrough(new CompressionStream('gzip'));
    const payload=await new Response(stream).arrayBuffer();
    if (payload.byteLength > 1_800_000) fail('The shared register needs additional storage.',507);
    const op=await db.prepare('UPDATE register_state SET payload=?,revision=revision+1 WHERE id=1 AND revision=?')
      .bind(payload,revision).run();
    if (op.meta.changes===1) return result;
  }
  fail('The register changed while saving. Please retry.',409);
}

async function body(request,limit=2_000_000) {
  if (!request.body || Number(request.headers.get('Content-Length'))>limit) fail('Request body is missing or too large.',413);
  const reader=request.body.getReader();
  const chunks=[];
  let size=0;
  while (true) {
    const {value,done}=await reader.read();
    if (done) break;
    size+=value.byteLength;
    if (size>limit) {
      await reader.cancel();
      fail('Request body is too large.',413);
    }
    chunks.push(value);
  }
  return new Blob(chunks);
}

async function data(request,limit=80000) {
  const blob=await body(request,limit);
  try {
    const value=JSON.parse(await blob.text());
    if (value && typeof value==='object' && !Array.isArray(value)) return value;
  } catch {}
  fail('Expected a JSON object.');
}

async function login(request,db,shared) {
  const input=await data(request,1024);
  const ip=await digest(request.headers.get('CF-Connecting-IP') || 'unavailable');
  const now=epoch();
  const attempt=await db.prepare('INSERT INTO login_attempts (ip,count,until) VALUES (?,1,?) ON CONFLICT(ip) DO UPDATE SET count=CASE WHEN until<=? THEN 1 ELSE count+1 END,until=CASE WHEN until<=? THEN excluded.until ELSE until END RETURNING count')
    .bind(ip,now+900,now,now).first();
  if (attempt.count>10) fail('Too many sign-in attempts. Try again in 15 minutes.',429);
  const id=String(input.id || '').trim().toLowerCase();
  const password=String(input.password || '');
  if (password.length>256) fail('Check your staff ID and password.',401);
  const staff=shared.staff.find(account=>account.id===id && account.active);
  const [salt,expected]=staff?.password.split(':') || ['0'.repeat(32),'0'.repeat(64)];
  const valid=equalHash(await passwordHash(password,salt),expected);
  if (!valid || !staff) fail('Check your staff ID and password.',401);
  const token=hex(crypto.getRandomValues(new Uint8Array(32)));
  const ttl=8*3600;
  await db.batch([
    db.prepare('DELETE FROM sessions WHERE expires<=?').bind(now),
    db.prepare('DELETE FROM login_attempts WHERE ip=? OR until<=?').bind(ip,now),
    db.prepare('INSERT INTO sessions VALUES (?,?,?,?)').bind(await digest(token),staff.id,await digest(staff.password),now+ttl),
  ]);
  return json({staff:staffInfo(staff)},200,{'Set-Cookie':cookie(token,ttl)});
}

async function authorize(request,db,shared,route) {
  const token=(request.headers.get('Cookie') || '').match(/(?:^|;\s*)__Host-stockroom=([0-9a-f]{64})(?:;|$)/)?.[1];
  if (!token) fail('Sign in to continue.',401);
  const hash=await digest(token);
  const session=await db.prepare('SELECT staff,credential_tag FROM sessions WHERE digest=? AND expires>?').bind(hash,epoch()).first();
  const staff=session && shared.staff.find(account=>account.id===session.staff && account.active);
  if (!staff || await digest(staff.password)!==session.credential_tag) fail('Sign in to continue.',401);
  if (admins.has(route) && staff.role!=='admin') fail('This action requires an administrator.',403);
  return {staff,hash};
}

function workbook(shared,day,month,kind,includeReversed) {
  const book=XLSX.utils.book_new();
  const add=(name,labels,rows)=>{
    const sheet=XLSX.utils.aoa_to_sheet([labels,...rows]);
    sheet['!autofilter']={ref:sheet['!ref']};
    sheet['!cols']=labels.map(label=>({wch:Math.max(label.length+3,18)}));
    XLSX.utils.book_append_sheet(book,sheet,name);
  };
  if (kind==='template') {
    add('Monthly Stock',receiptColumns,stockSchemes.slice(0,2).flatMap(scheme=>Object.keys(schemeRates[scheme])
      .map(item=>[month,'RECEIPT-'+month+'-01',item,null,scheme])));
  } else if (kind==='daily' || kind==='monthly') {
    const daily=kind==='daily';
    add(daily?'Daily Sales':'Monthly Sales',salesColumns,sales(shared,daily?'day':'salesMonth',daily?day:month,includeReversed));
  } else {
    add('Stock Balance',['Scheme','Item','Available kg'],Object.entries(stockBalances(shared)).flatMap(([scheme,stock])=>Object.entries(stock).map(([item,g])=>[scheme,item,g/1000])));
    add('All Sales',salesColumns,sales(shared,'day','',includeReversed));
    add('Daily Sales',salesColumns,sales(shared,'day',day,includeReversed));
    add('Monthly Sales',salesColumns,sales(shared,'salesMonth',month,includeReversed));
    add('Monthly Totals',summaryColumns,summary(shared,month));
    add('Cardholders',['Cardholder ID','Name','RC Number','Mobile','Registered Members','Names on File',
      'Names Missing','Extra Names','Names','KYC','Scheme'],shared.holders.map(h=>{
      const coverage=familyCoverage(h);
      return [h.id,h.name,h.rc,h.mobile,coverage.registered,coverage.names.length,coverage.missing,
        coverage.extra,coverage.names.join('\n'),h.kyc?'Done':'Pending',profile(shared,h,month).scheme];
    }));
    add('Allotments',['Month','Cardholder ID','Name','Item','Allotted kg','Issued kg','Pending kg'],shared.holders.flatMap(h=>
      Object.keys(h.allotments).flatMap(m=>{
        const card=profile(shared,h,m);
        return items.map(item=>[m,h.id,h.name,item,card.allotted[item]/1000,card.issued[item]/1000,(card.allotted[item]-card.issued[item])/1000]);
      })));
    add('Stock Ledger',ledgerColumns,ledgerRows(shared));
  }
  const filenames={template:'Monthly_Stock_Template.xlsx',daily:'Daily_Sales_'+day+'.xlsx',
    monthly:'Monthly_Sales_'+month+'.xlsx'};
  const name=Object.hasOwn(filenames,kind)?filenames[kind]:'Ration_Stockroom.xlsx';
  return makeResponse(XLSX.write(book,{type:'array',bookType:'xlsx'}),200,{
    'Content-Type':'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'Content-Disposition':'attachment; filename="'+name+'"',
  });
}

async function importRegister(request,db,url) {
  if (request.headers.get('Origin')!==url.origin || request.headers.get('X-Stockroom')!=='1') fail('Not found.',404);
  if (await db.prepare('SELECT id FROM register_state WHERE id=1').first()) fail('Not found.',404);
  const incoming=await data(request,2_000_000);
  if (typeof incoming.key!=='string' || incoming.key.length>100 ||
      !equalHash(await digest(incoming.key),importDigest)) fail('Invalid migration file.',403);
  const register=incoming.register;
  if (register?.format!=='ration-stockroom-shop-v1' || !Array.isArray(register.holders) || !register.holders.length ||
      !Array.isArray(register.staff) || !register.staff.some(s=>s.active && s.role==='admin') ||
      !Array.isArray(register.ledger) || !Array.isArray(register.imports) || !Array.isArray(register.visits)) fail('Invalid migration file.');
  monthValue(register.month);
  const stream=new Blob([JSON.stringify(register)]).stream().pipeThrough(new CompressionStream('gzip'));
  const payload=await new Response(stream).arrayBuffer();
  const inserted=await db.prepare('INSERT OR IGNORE INTO register_state (id,payload) VALUES (1,?)').bind(payload).run();
  if (inserted.meta.changes!==1) fail('Not found.',404);
  return json({households:register.holders.length},201);
}

async function importSchemes(request,db,url) {
  if (request.headers.get('Origin')!==url.origin || request.headers.get('X-Stockroom')!=='1') fail('Not found.',404);
  const incoming=await data(request,100_000);
  if (typeof incoming.key!=='string' || incoming.key.length>100 ||
      !equalHash(await digest(incoming.key),schemeImportDigest)) fail('Invalid migration file.',403);
  if (!Array.isArray(incoming.mapping) || !Array.isArray(incoming.receipts)) fail('Invalid migration file.');
  const month=monthValue(incoming.month);
  const mapping=new Map(incoming.mapping.map(([rc,scheme])=>{
    if (!/^[0-9]{12}$/.test(rc) || !['PHH','AAY','Other'].includes(scheme)) fail('Invalid scheme row.');
    return [rc,{scheme,amounts:{},units:null}];
  }));
  const result=await change(db,current=>{
    if (current.schemeMigrationApplied) fail('Not found.',404);
    const matches=current.holders.filter(holder=>mapping.has(holder.rc)).length;
    const prior=current.imports.filter(row=>row.month===month && !row.scheme);
    const intended={};
    for (const receipt of incoming.receipts) {
      if (receipt.month!==month) fail('The receipt month does not match the scheme migration.');
      for (const [item,kg] of Object.entries(receipt.amounts)) intended[item]=(intended[item] || 0)+Number(kg)*1000;
    }
    const existing={};
    for (const row of prior) for (const [item,grams] of Object.entries(row.amounts)) existing[item]=(existing[item] || 0)+grams;
    if (Object.entries(intended).length && Object.entries(intended).every(([item,grams])=>existing[item]===grams)) {
      fail('Matching December quantities are already in Unassigned stock. Review older stock before recording these receipts.',409);
    }
    const classified=applyRegister(current,{rows:mapping,items:[]},month,false,'classify');
    const stockRows=incoming.receipts.flatMap(receipt=>receiveStock(current,receipt,{id:'admin'}));
    current.schemeMigrationApplied=true;
    return {matches,schemes:classified.schemes,receipts:stockRows.filter(row=>row[4]==='Imported').length};
  });
  return json(result,201);
}

async function api(request,env,url) {
  const route=url.pathname.slice(5);
  const db=env.DB.withSession('first-primary');
  if (route==='health' && request.method==='GET') return json({ok:true});
  if (route==='initialize' && request.method==='POST') return importRegister(request,db,url);
  if (route==='initialize-schemes' && request.method==='POST') return importSchemes(request,db,url);
  if (request.method==='POST' && (request.headers.get('X-Stockroom')!=='1' ||
      (request.headers.has('Origin') && request.headers.get('Origin')!==url.origin))) fail('Open the stockroom website to perform this action.',403);
  const {value:shared}=await state(db);
  if (route==='login' && request.method==='POST') return login(request,db,shared);
  const {staff,hash}=await authorize(request,db,shared,route);
  const today=stamp().slice(0,10);
  const month=monthValue(url.searchParams.get('month') || shared.month);
  const day=url.searchParams.get('day') || today;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) fail('Choose a valid sales date.');
  if (request.method==='GET') {
    if (route==='session') return json({staff:staffInfo(staff),today,items,month});
    if (route==='dashboard') return json({stock:balances(shared),stockByScheme:stockBalances(shared),count:shared.holders.length,recent:sales(shared,'day',today).filter(row=>row[12]==='No').slice(0,10)});
    if (route==='holder') {
      const holder=profile(shared,findHolder(shared,url.searchParams.get('key')),month);
      return json({holder,stock:balances(shared,holder.scheme)});
    }
    if (route==='holders') {
      const term=(url.searchParams.get('q') || '').trim().toLowerCase();
      const rows=shared.holders.filter(h=>[h.id,h.rc,h.name,h.mobile,h.family].some(v=>String(v).toLowerCase().includes(term)));
      return json({rows:rows.sort((a,b)=>a.name.localeCompare(b.name)).map(({token,allotments,...holder})=>({...holder,familyCoverage:familyCoverage(holder)}))});
    }
    if (route==='sales/reset') return json(await resetPlan(shared,month));
    if (route==='reports') return json({columns:salesColumns,daily:sales(shared,'day',day),monthly:sales(shared,'salesMonth',month),summary:summary(shared,month)});
    if (route==='ledger') return json({columns:ledgerColumns,rows:ledgerRows(shared),stockByScheme:stockBalances(shared)});
    if (route==='staff') return json({rows:shared.staff.map(staffInfo)});
    if (route==='workbook') return workbook(shared,day,month,url.searchParams.get('kind'),url.searchParams.get('includeReversed')==='1');
  }
  if (request.method==='POST') {
    if (route==='logout') {
      await db.prepare('DELETE FROM sessions WHERE digest=?').bind(hash).run();
      return json({ok:true},200,{'Set-Cookie':cookie('',0)});
    }
    const update=(callback)=>change(db,async current=>callback(current,(await authorize(request,db,current,route)).staff));
    if (route==='stock/import' || route==='holders/monthly') {
      const preview=url.searchParams.get('preview')==='1';
      const raw=await body(request);
      const file={name:'register.xlsx',size:raw.size,arrayBuffer:()=>raw.arrayBuffer()};
      const input=route==='stock/import'?await parseReceipts(file):await parseRegister(file,month);
      const apply=(current,operator)=>route==='stock/import'?{rows:applyReceipts(current,input,operator,preview)}:applyRegister(current,input,month,preview,url.searchParams.get('mode') || 'workbook');
      return json(preview?apply(shared,staff):await update(apply));
    }
    if (route==='sales/reset') {
      const info=await data(request);
      return json(await update((current,operator)=>resetMonth(current,info,operator)));
    }
    const actions={'sales':issue,'sales/reverse':reverse,'holders/save':saveHolder,'stock/adjust':adjust,'stock/receipt':receiveStock,'stock/allocate':allocateStock,'staff':saveStaff};
    if (Object.hasOwn(actions,route)) {
      let info=await data(request);
      if (route==='staff' && info.password) {
        if (typeof info.password!=='string' || info.password.length<12 || info.password.length>256) fail('Use a password with 12 to 256 characters.');
        const salt=hex(crypto.getRandomValues(new Uint8Array(16)));
        info={...info,password:salt+':'+await passwordHash(info.password,salt)};
      }
      const id=await update((current,operator)=>actions[route](current,info,operator));
      return json(route==='stock/receipt'?{ok:true,rows:id}:route==='sales/reverse'?{ok:true,...id}:{ok:true,id});
    }
  }
  fail('Page or action could not be found.',404);
}

export default {
  async fetch(request,env) {
    try {
      const url=new URL(request.url);
      if (url.pathname.startsWith('/api/')) return await api(request,env,url);
      if (!['GET','HEAD'].includes(request.method)) return json({error:'Method not allowed.'},405);
      if (url.pathname.startsWith('/initialize') &&
          await env.DB.withSession('first-primary').prepare('SELECT id FROM register_state WHERE id=1').first()) {
        return json({error:'Not found.'},404);
      }
      if (url.pathname==='/scheme-setup' || url.pathname==='/scheme-setup.html') {
        const db=env.DB.withSession('first-primary');
        if ((await state(db)).value.schemeMigrationApplied) return json({error:'Not found.'},404);
      }
      const asset=await env.ASSETS.fetch(request);
      const combined=new Headers(asset.headers);
      for (const [name,value] of Object.entries(headers)) combined.set(name,value);
      return new Response(asset.body,{status:asset.status,headers:combined});
    } catch (error) {
      return json({error:error.status?error.message:'The request could not be completed.'},error.status || 500);
    }
  },
};
