import assert from 'node:assert/strict';
import {pbkdf2Sync} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {gzipSync} from 'node:zlib';
import {stamp} from './dist/core.mjs';
import worker from './dist/worker.mjs';
import XLSX from './dist/xlsx.mjs';

const day = stamp().slice(0,10);
const month = day.slice(0,7);
const previous = new Date(month + '-01T00:00:00Z');
previous.setUTCMonth(previous.getUTCMonth()-1);
const previousMonth = previous.toISOString().slice(0,7);
const items = {Wheat:0, Rice:5000, Jowar:5000, Sugar:0};
const fixturePassword = 'synthetic-test-password';
const makeStaff = (id, role) => {
  const salt = id === 'operator' ? '24'.repeat(16) : '42'.repeat(16);
  const hash = pbkdf2Sync(fixturePassword,Buffer.from(salt,'hex'),100000,32,'sha256').toString('hex');
  return {id,role,name:id,active:true,password:salt+':'+hash};
};

function database() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync(new URL('schema.sql',import.meta.url),'utf8'));
  const data = {
    month,ledger:[],imports:[],visits:[],staff:[makeStaff('admin','admin'),makeStaff('operator','operator')],
    holders:[{id:'RC-TEST',rc:'999999999999',token:'synthetic-token',name:'Test household',mobile:'',
      family:'Test Member',units:2,scheme:'PHH',schemes:{[previousMonth]:'PHH'},kyc:false,allotments:{[month]:items,[previousMonth]:items}}],
  };
  sqlite.prepare('INSERT INTO register_state(id,payload) VALUES(1,?)').run(gzipSync(JSON.stringify(data)));
  const db = {
    withSession:()=>db,
    prepare(sql) {
      const stmt=sqlite.prepare(sql);
      let args=[];
      return {
        bind(...input){args=input.map(v=>v instanceof ArrayBuffer?new Uint8Array(v):v);return this;},
        first(){return stmt.get(...args);},
        run(){return {meta:stmt.run(...args)};},
      };
    },
    async batch(statements){return statements.map(stmt=>stmt.run());},
  };
  return db;
}

function excelFile(rows) {
  const book=XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book,XLSX.utils.aoa_to_sheet(rows),'Input');
  return XLSX.write(book,{type:'buffer',bookType:'xlsx'});
}

test('Excel import, issuing stock and reporting in the hosted Worker',async()=>{
  const db=database();
  const call=(path,cookie='',data)=>{
    const headers={'X-Stockroom':'1',Cookie:cookie};
    if(data!==undefined&&!ArrayBuffer.isView(data)){
      headers['Content-Type']='application/json';
      data=JSON.stringify(data);
    }
    return worker.fetch(new Request('https://stockroom.test/api/'+path,
      {headers,body:data,method:data===undefined?'GET':'POST'}),{DB:db});
  };
  async function ok(res){
    assert.equal(res.status,200,JSON.stringify(await res.clone().json()));
    return res.json();
  }
  async function login(id){
    const response=await call('login','',{id,password:fixturePassword});
    await ok(response);
    return response.headers.get('Set-Cookie').split(';')[0];
  }
  const admin=await login('admin');
  const operator=await login('operator');
  const receipt=excelFile([['Month','Delivery Reference','Item','Received kg','Scheme'],
    [month,'QA-RECEIPT','Rice',20,'PHH'],[month,'QA-RECEIPT','Jwar',10,'PHH']]);
  assert.equal((await call('stock/import',operator,receipt)).status,403);
  assert.equal((await ok(await call('stock/import?preview=1',admin,receipt))).rows[0][4],'Ready');
  assert.equal((await ok(await call('dashboard',operator))).stock.Rice,0);
  await ok(await call('stock/import',admin,receipt));
  assert.equal((await ok(await call('stock/import',admin,receipt))).rows[0][4],'Already imported');
  const opening=await ok(await call('dashboard',operator));
  assert.equal(opening.stockByScheme.PHH.Rice,20000);
  assert.equal(opening.stockByScheme.AAY.Rice,0);
  const manual={scheme:'AAY',month,reference:'QA-ANTYODAYA',amounts:{Rice:50,Jowar:35,Sugar:2}};
  assert.equal((await call('stock/receipt',operator,manual)).status,403);
  await ok(await call('stock/receipt',admin,manual));
  assert.equal((await ok(await call('stock/receipt',admin,manual))).rows[0][4],'Already imported');
  const register=excelFile([['RC Id','Units','Rice','Jowar'],['999999999999',3,5,5]]);
  assert.equal((await ok(await call('holders/monthly?preview=1',admin,register))).count,1);
  await ok(await call('holders/monthly',admin,register));

  const list=(await ok(await call('holders',admin))).rows;
  const coverage={registered:3,names:['Test Member'],missing:2,extra:0};
  assert.deepEqual(list[0].familyCoverage,coverage);
  const lookup='holder?key=STOCKROOM:synthetic-token&month='+previousMonth;
  assert.equal((await ok(await call(lookup,operator))).stock.Rice,20000);
  const sale={request_id:'SYNTHETIC-VISIT',holder:'RC-TEST',month:previousMonth,
    lines:{Rice:{status:'sell',kg:'1'},Jowar:{status:'declined'}}};
  const tooMuch={...sale,lines:{Rice:{status:'sell',kg:'6'}}};
  assert.equal((await call('sales',operator,tooMuch)).status,400);
  await ok(await call('sales',operator,sale));
  const card=(await ok(await call(lookup,admin))).holder;
  assert.equal(card.scheme,'PHH');
  assert.equal(card.units,3);
  assert.deepEqual(card.familyCoverage,coverage);
  assert.equal(card.issued.Rice,1000);
  assert.equal(card.issued.Jowar,0);
  const reduced=await ok(await call('dashboard',admin));
  assert.equal(reduced.stockByScheme.PHH.Rice,19000);
  assert.equal(reduced.stockByScheme.AAY.Rice,50000);
  const visit=(await ok(await call('reports?month='+month,admin))).monthly;
  const rice=visit.find(row=>row[6]==='Rice');
  assert.equal(rice[9],'operator');
  assert.equal(rice[1],previousMonth);
  assert.equal((await ok(await call('reports?month='+previousMonth,admin))).monthly.length,0);
  for(const [kind,sheetName,filename] of [
    ['daily','Daily Sales','Daily_Sales_'+day+'.xlsx'],
    ['monthly','Monthly Sales','Monthly_Sales_'+month+'.xlsx'],
  ]){
    const result=await call('workbook?kind='+kind+'&day='+day+'&month='+month,admin);
    assert.equal(result.status,200);
    assert.match(result.headers.get('Content-Disposition'),new RegExp(filename));
    const book=XLSX.read(await result.arrayBuffer());
    assert.deepEqual(book.SheetNames,[sheetName]);
    const rows=XLSX.utils.sheet_to_json(book.Sheets[sheetName],{header:1});
    assert.ok(rows[0].includes('Allotment month') && rows[0].includes('Issued kg') && rows[0].includes('Sold by ID'));
    assert.equal(rows.find(row=>row[6]==='Rice')[1],previousMonth);
  }
  const exported=await call('workbook?month='+month,admin);
  assert.equal(exported.status,200);
  assert.ok(XLSX.read(await exported.arrayBuffer()).SheetNames.includes('All Sales'));
  const reason='Verification';
  const undo={id:sale.request_id,item:'Rice',reason};
  assert.equal((await call('sales/reverse',operator,undo)).status,403);
  assert.equal((await ok(await call('sales/reverse',admin,undo))).lines,1);
  assert.equal((await ok(await call('sales/reverse',admin,undo))).lines,0);
  const lookupAfterUndo=(await ok(await call(lookup,admin))).holder;
  assert.equal(lookupAfterUndo.issued.Rice,0);
  assert.equal((await ok(await call('dashboard',operator))).stockByScheme.PHH.Rice,20000);
  const afterUndo=(await ok(await call('reports?month='+month,admin))).monthly;
  assert.equal(afterUndo.find(row=>row[6]==='Rice')[12],'Yes');
  assert.equal(afterUndo.find(row=>row[6]==='Jowar')[12],'No');

  const previewPath='sales/reset?month='+month;
  assert.equal((await call(previewPath,operator)).status,403);
  const preview=await ok(await call(previewPath,admin));
  assert.equal(preview.lines,1);
  assert.deepEqual(preview.stock,[]);
  const second={request_id:'SYNTHETIC-VISIT-2',holder:'RC-TEST',month,
    lines:{Rice:{status:'sell',kg:'2'},Jowar:{status:'sell',kg:'1'}}};
  await ok(await call('sales',operator,second));
  const reset={month,confirm:month,reason,proof:preview.proof};
  assert.equal((await call('sales/reset',operator,reset)).status,403);
  assert.equal((await call('sales/reset',admin,reset)).status,409);
  const latest=await ok(await call(previewPath,admin));
  assert.equal(latest.visits,2);
  assert.equal(latest.lines,3);
  assert.deepEqual(latest.stock,[
    {scheme:'PHH',item:'Rice',grams:2000},
    {scheme:'PHH',item:'Jowar',grams:1000},
  ]);
  reset.proof=latest.proof;
  assert.equal((await call('sales/reset',admin,{...reset,confirm:'wrong'})).status,400);
  assert.equal((await ok(await call('sales/reset',admin,reset))).visits,2);
  assert.equal((await call('sales/reset',admin,reset)).status,409);
  const restored=(await ok(await call('dashboard',operator))).stockByScheme;
  assert.equal(restored.PHH.Rice,20000);
  assert.equal(restored.PHH.Jowar,10000);
  assert.equal(restored.AAY.Rice,50000);
  const corrected=(await ok(await call('reports?month='+month,admin))).monthly;
  assert.ok(corrected.every(row=>row[12]==='Yes' && row[13]==='admin' && row[14]===reason));
  assert.equal((await ok(await call('holder?key=RC-TEST',admin))).holder.issued.Rice,0);
  const salesExports=[
    ['daily','Daily Sales'],['monthly','Monthly Sales'],['workbook','All Sales'],
    ['workbook','Daily Sales'],['workbook','Monthly Sales'],
  ];
  for (const [kind,sheet] of salesExports) {
    const path='workbook?kind='+kind+'&day='+day+'&month='+month;
    const active=await call(path,admin);
    const audit=await call(path+'&includeReversed=1',admin);
    assert.equal(active.status,200);
    assert.equal(audit.status,200);
    const activeBook=XLSX.read(await active.arrayBuffer());
    const auditBook=XLSX.read(await audit.arrayBuffer());
    const activeRows=XLSX.utils.sheet_to_json(activeBook.Sheets[sheet],{header:1});
    const auditRows=XLSX.utils.sheet_to_json(auditBook.Sheets[sheet],{header:1});
    assert.equal(activeRows.length,1);
    assert.equal(auditRows.length,corrected.length+1);
    const reversed=auditRows[0].indexOf('Reversed');
    assert.ok(auditRows.slice(1).every(row=>row[reversed]==='Yes'));
  }
  const wholeVisit={request_id:'SYNTHETIC-WHOLE-VISIT',holder:'RC-TEST',month,
    lines:{Rice:{status:'sell',kg:'1'},Jowar:{status:'sell',kg:'0.500'}}};
  await ok(await call('sales',operator,wholeVisit));
  assert.equal((await ok(await call('sales/reverse',admin,{id:wholeVisit.request_id,reason}))).lines,2);
  assert.equal((await ok(await call('sales/reverse',admin,{id:wholeVisit.request_id,reason}))).lines,0);
  assert.equal((await ok(await call('dashboard',operator))).stockByScheme.PHH.Rice,20000);
  const monthly=excelFile([['RC Id','Scheme','Units','Sugar'],['999999999999','AAY',3,0]]);
  await ok(await call('holders/monthly?mode=rates',admin,monthly));
  const aay=await ok(await call('holder?key=RC-TEST',admin));
  assert.equal(aay.holder.scheme,'AAY');
  assert.equal(aay.holder.allotted.Rice,20000);
  assert.equal(aay.holder.allotted.Jowar,15000);
  assert.equal(aay.holder.allotted.Sugar,0);
  assert.equal(aay.stock.Rice,50000);
  const earlier=await ok(await call(lookup,admin));
  assert.equal(earlier.holder.scheme,'PHH');
  assert.equal(earlier.stock.Rice,20000);
});
