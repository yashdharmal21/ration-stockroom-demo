import assert from 'node:assert/strict';
import {pbkdf2Sync} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {gzipSync} from 'node:zlib';
import {stamp} from './dist/core.mjs';
import worker from './dist/worker.mjs';
import XLSX from './dist/xlsx.mjs';

const month = stamp().slice(0,7);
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
      family:'Test Member',units:2,kyc:false,allotments:{[month]:items}}],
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
  const receipt=excelFile([['Month','Delivery Reference','Item','Received kg'],
    [month,'QA-RECEIPT','Rice',20],[month,'QA-RECEIPT','Jowar',10]]);
  assert.equal((await call('stock/import',operator,receipt)).status,403);
  assert.equal((await ok(await call('stock/import?preview=1',admin,receipt))).rows[0][4],'Ready');
  assert.equal((await ok(await call('dashboard',operator))).stock.Rice,0);
  await ok(await call('stock/import',admin,receipt));
  assert.equal((await ok(await call('stock/import',admin,receipt))).rows[0][4],'Already imported');
  assert.equal((await ok(await call('dashboard',operator))).stock.Rice,20000);
  const register=excelFile([['RC Id','Units','Rice','Jowar'],['999999999999',3,5,5]]);
  assert.equal((await ok(await call('holders/monthly?preview=1',admin,register))).count,1);
  await ok(await call('holders/monthly',admin,register));

  const sale={request_id:'SYNTHETIC-VISIT',holder:'RC-TEST',month,
    lines:{Rice:{status:'sell',kg:'1'},Jowar:{status:'declined'}}};
  await ok(await call('sales',operator,sale));
  const card=(await ok(await call('holder?key=STOCKROOM:synthetic-token',admin))).holder;
  assert.equal(card.units,3);
  assert.equal(card.issued.Rice,1000);
  assert.equal(card.issued.Jowar,0);
  assert.equal((await ok(await call('dashboard',admin))).stock.Rice,19000);
  const visit=(await ok(await call('reports?month='+month,admin))).monthly;
  assert.equal(visit.find(row=>row[6]==='Rice')[9],'operator');
  const exported=await call('workbook?month='+month,admin);
  assert.equal(exported.status,200);
  assert.ok(XLSX.read(await exported.arrayBuffer()).SheetNames.includes('All Sales'));
  await ok(await call('sales/reverse',admin,{id:sale.request_id,reason:'Verification'}));
  assert.equal((await ok(await call('dashboard',operator))).stock.Rice,20000);
});
