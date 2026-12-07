'use strict';

(() => {
  const items = ['Wheat', 'Rice', 'Jowar', 'Sugar'];
  const mode = new URLSearchParams(location.search);
  const shopKey = 'ration-stockroom-shop-data-v1';
  const shop = !mode.has('demo') && (mode.has('shop') || localStorage.getItem(shopKey) !== null);
  const storeKey = shop ? shopKey : 'ration-stockroom-demo-data-v1';
  const sessionKey = shop ? 'ration-stockroom-shop-staff-v1' : 'ration-stockroom-demo-staff-v1';
  const demoPassword = 'RationDemo-2026!';
  const demoCount = 358;
  const rosterVersion = 2;
  const salesColumns = ['Day (IST)', 'Allotment month', 'Transaction', 'Cardholder ID', 'Cardholder', 'RC number',
    'Item', 'Issued kg', 'Outcome', 'Sold by ID', 'Sold by', 'Time (IST)', 'Reversed', 'Reversed by',
    'Correction reason', 'Reversed at (IST)'];
  const ledgerColumns = ['Time (IST)', 'Stock month', 'Item', 'Movement', 'Net kg', 'Balance after (kg)', 'Reference', 'Staff ID'];
  const receiptColumns = ['Month', 'Delivery Reference', 'Item', 'Received kg'];
  const summaryColumns = ['Month', 'Item', 'Allotted kg', 'Issued kg', 'Pending kg'];

  function fail(message, status = 400) {
    throw Object.assign(new Error(message), {status});
  }

  const dateFormat = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  });

  function stamp() {
    const parts = Object.fromEntries(dateFormat.formatToParts(new Date()).map((part) => [part.type, part.value]));
    return parts.year + '-' + parts.month + '-' + parts.day + 'T' + parts.hour + ':' + parts.minute + ':' + parts.second + '+05:30';
  }

  function quantity(value) {
    const input = String(value ?? '').trim();
    if (!/^-?\d+(?:\.\d{1,3})?$/.test(input) || Math.abs(Number(input)) > 1_000_000) {
      fail('Enter kilograms with up to three decimal places.');
    }
    return Math.round(Number(input) * 1000);
  }

  function field(value, name, maximum = 120) {
    const text = String(value ?? '').trim();
    if (!text || text.length > maximum) fail(name + ' is required and must fit within ' + maximum + ' characters.');
    return text;
  }

  function monthValue(value) {
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(value)) fail('Choose a valid month.');
    return value;
  }

  const emptyAmounts = () => Object.fromEntries(items.map((item) => [item, 0]));

  function familyCoverage({units,family}) {
    const unique = new Map();
    for (const line of String(family ?? '').split(/\r?\n/)) {
      const name=line.trim().replace(/\s+/g,' ');
      if (name && !unique.has(name.toLowerCase())) unique.set(name.toLowerCase(),name);
    }
    const names=[...unique.values()];
    const registered=units ?? names.length;
    return {registered,names,missing:Math.max(0,registered-names.length),extra:Math.max(0,names.length-registered)};
  }

  function demoHolder(number, month) {
    const size = 2 + number % 5;
    const name = 'User ' + number;
    return {
      id:'RC-DEMO-' + String(number).padStart(3, '0'),
      rc:'DEMO-MH-' + String(number).padStart(4, '0'),
      name,mobile:'',
      family:[name, ...Array.from({length:size - 1}, (_, index) => 'Demo member ' + (index + 2))].join('\n'),
      kyc:number % 4 !== 0,
      allotments:{[month]:{Wheat:size * 2000,Rice:size * 3000,Jowar:5000,Sugar:1000}},
    };
  }

  function seed() {
    const month = stamp().slice(0, 7);
    const staff = [{id:'admin',name:'Demo Admin',role:'admin'}, ...[1,2,3].map((index) =>
      ({id:'operator' + index,name:'Demo Operator ' + index,role:'operator'}))]
      .map((record) => ({...record,active:true,password:demoPassword}));
    const holders = Array.from({length:demoCount}, (_, index) => demoHolder(index + 1, month));
    const db = {rosterVersion,staff,holders,ledger:[],visits:[],imports:[]};
    for (const [index,item] of items.entries()) {
      move(db,item,[600000,850000,300000,100000][index],month,'Opening','Demo opening stock','admin');
    }
    for (let index = 0; index < 8; index++) {
      const holder = holders[index];
      issue(db,{request_id:'DEMO-SALE-00' + (index + 1),holder:holder.id,month,lines:{
        Rice:{status:'sell',kg:holder.allotments[month].Rice / 1000},
        Wheat:index % 2 ? {status:'sell',kg:2} : {status:'declined'},
      }}, staff[1 + index % 3]);
    }
    return db;
  }

  function updateDemoRoster(db) {
    const month = stamp().slice(0, 7);
    const byId = new Map(db.holders.map((holder) => [holder.id, holder]));
    const rcNumbers = new Set(db.holders.map((holder) => holder.rc));
    const renamed = new Map();
    for (let number = 1; number <= demoCount; number++) {
      const placeholder = demoHolder(number, month);
      const holder = byId.get(placeholder.id);
      if (!holder) {
        if (rcNumbers.has(placeholder.rc)) {
          do {
            placeholder.rc = 'DEMO-ALT-' + crypto.randomUUID().slice(0, 8).toUpperCase();
          } while (rcNumbers.has(placeholder.rc));
        }
        rcNumbers.add(placeholder.rc);
        db.holders.push(placeholder);
        continue;
      }
      const oldName = holder.name;
      holder.name = placeholder.name;
      renamed.set(holder.id, {oldName, name:placeholder.name});
      const family = holder.family.split('\n');
      if (family[0] === oldName) {
        family[0] = placeholder.name;
        holder.family = family.join('\n');
      }
    }
    for (const visit of db.visits) {
      const rename = renamed.get(visit.holder);
      if (rename && visit.name === rename.oldName) visit.name = rename.name;
    }
    db.rosterVersion = rosterVersion;
  }

  const hex = (buffer) => Array.from(new Uint8Array(buffer), (byte) => byte.toString(16).padStart(2,'0')).join('');
  async function passwordDigest(password, salt) {
    const bytes = Uint8Array.from(salt.match(/../g), (byte) => parseInt(byte, 16));
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
    return hex(await crypto.subtle.deriveBits({name:'PBKDF2',hash:'SHA-256',salt:bytes,iterations:600000}, key, 256));
  }

  async function install(file) {
    if (!shop || localStorage.getItem(storeKey)) fail('This browser already has a shop register.');
    if (!file || file.size > 2_000_000) fail('Choose the shop setup file under 2 MB.');
    let db;
    try {
      db = JSON.parse(await file.text());
    } catch {
      fail('Choose the Ration Stockroom shop setup file.');
    }
    if (db.format !== 'ration-stockroom-shop-v1' || !Array.isArray(db.holders) || !db.holders.length ||
        !Array.isArray(db.staff) || !db.staff.some((row) => row.active && row.role === 'admin') ||
        !Array.isArray(db.ledger) || !Array.isArray(db.visits) || !Array.isArray(db.imports) ||
        !/^\d{4}-(0[1-9]|1[0-2])$/.test(db.month)) fail('This file is not a shop setup.');
    const rcNumbers = new Set();
    const holderIds = new Set();
    for (const card of db.holders) {
      if (!/^[0-9]{12}$/.test(card.rc) || !/^RC-[A-Z0-9]+$/.test(card.id) || rcNumbers.has(card.rc) ||
          holderIds.has(card.id) || typeof card.name !== 'string' || typeof card.family !== 'string' ||
          !card.allotments || !Object.values(card.allotments).every((allotment) =>
            items.every((item) => Number.isSafeInteger(allotment[item]) && allotment[item] >= 0))) {
        fail('The setup file contains an invalid or duplicate ration card.');
      }
      rcNumbers.add(card.rc);
      holderIds.add(card.id);
    }
    if (!db.staff.every((row) => /^[a-z0-9][a-z0-9_-]*$/.test(row.id) &&
          ['admin','operator'].includes(row.role) && /^[0-9a-f]{32}:[0-9a-f]{64}$/.test(row.password))) {
      fail('The setup file contains an invalid staff account.');
    }
    save(db);
    return db.holders.length;
  }

  function read() {
    const stored = localStorage.getItem(storeKey);
    if (shop) {
      if (!stored) fail('Load your shop register to continue.', 401);
      return JSON.parse(stored);
    }
    const db = stored ? JSON.parse(stored) : seed();
    if (!stored || db.rosterVersion !== rosterVersion) {
      if (stored) updateDemoRoster(db);
      save(db);
    }
    return db;
  }

  function save(db) {
    localStorage.setItem(storeKey, JSON.stringify(db));
  }

  function mutate(change) {
    const operation = () => {
      const db = read();
      const result = change(db);
      save(db);
      return result;
    };
    return navigator.locks ? navigator.locks.request(storeKey, operation) : operation();
  }

  function findHolder(db, key) {
    const lookup = String(key ?? '').trim().replace(/^STOCKROOM:/, '');
    const value = lookup.toUpperCase();
    const holder = db.holders.find((row) => row.id === value || row.rc === value || row.token === lookup);
    if (!holder) fail('Cardholder or QR code could not be found.', 404);
    return holder;
  }

  function balances(db) {
    const stock = emptyAmounts();
    for (const row of db.ledger) stock[row.item] += row.grams;
    return stock;
  }

  function profile(db, holder, month) {
    const {allotments, ...info} = holder;
    const allotted = allotments[month] || emptyAmounts();
    const issued = emptyAmounts();
    for (const visit of db.visits) {
      if (visit.holder !== holder.id || visit.month !== month || visit.reversed) continue;
      for (const line of visit.lines) issued[line.item] += line.grams;
    }
    return {...info,familyCoverage:familyCoverage(info),allotted,issued};
  }

  function move(db, item, grams, month, kind, reference, staff) {
    db.ledger.push({stamp:stamp(),item,grams,month,kind,reference,staff});
  }

  function issue(db, data, staff) {
    const id = field(data.request_id, 'Transaction ID', 80);
    const prior = db.visits.find((visit) => visit.id === id);
    if (prior) {
      if (prior.holder === data.holder && prior.month === data.month && prior.staff === staff.id) return id;
      fail('This transaction ID is already in use.');
    }
    const month = monthValue(data.month);
    const card = profile(db,findHolder(db,data.holder),month);
    const stock = balances(db);
    const lines = [];
    for (const item of items) {
      const choice = data.lines[item];
      if (!choice || choice.status === 'skip') continue;
      const pending = card.allotted[item] - card.issued[item];
      if (!pending) fail(item + ' has no pending allotment.');
      if (choice.status === 'sell') {
        const amount = quantity(choice.kg);
        if (amount <= 0 || amount > Math.min(pending,stock[item])) fail(item + ' exceeds stock or pending allotment, or is zero.');
        lines.push({item,grams:amount,status:amount === pending ? 'Sold in full' : 'Partially sold'});
      } else {
        const status = {declined:'Customer declined',unavailable:'Out of stock'}[choice.status];
        if (!status) fail('Choose a valid item outcome.');
        lines.push({item,grams:0,status});
      }
    }
    if (!lines.length) fail('Choose an outcome for at least one item.');
    db.visits.push({id,holder:card.id,name:card.name,rc:card.rc,month,stamp:stamp(),staff:staff.id,staffName:staff.name,lines});
    for (const line of lines) if (line.grams) move(db,line.item,-line.grams,month,'Issue',id,staff.id);
    return id;
  }

  function reverse(db, data, staff) {
    const visit = db.visits.find((row) => row.id === data.id);
    if (!visit || visit.reversed) fail('This transaction is missing or already reversed.');
    visit.reason = field(data.reason,'Correction reason',500);
    visit.reversed = stamp();
    visit.reversedBy = staff.id;
    for (const line of visit.lines) if (line.grams) move(db,line.item,line.grams,visit.month,'Reversal',visit.id,staff.id);
  }

  function saveHolder(db,data) {
    const holder = data.id ? findHolder(db,data.id) :
      {id:'RC-' + crypto.randomUUID().slice(0,8).toUpperCase(),allotments:{}};
    const month = monthValue(data.month);
    const name = field(data.name,'Name');
    const rc = field(data.rc,'Ration card number',40).toUpperCase();
    const mobile = String(data.mobile ?? '').trim();
    const family = String(data.family ?? '').trim();
    if (db.holders.some((row) => row.rc === rc && row.id !== holder.id)) fail('This RC number already exists.');
    if (mobile && !/^\+?[0-9]{7,15}$/.test(mobile)) fail('Enter a valid mobile number or leave it blank.');
    if (family.length > 2000) fail('Family list is too long.');
    const issued = profile(db,holder,month).issued;
    const allotted = Object.fromEntries(items.map((item) => {
      const amount = quantity(data.allotted[item]);
      if (amount < issued[item]) fail(item + ' allotment cannot be negative or lower than the amount already issued.');
      return [item,amount];
    }));
    Object.assign(holder,{name,rc,mobile,family,kyc:data.kyc === true});
    holder.allotments[month] = allotted;
    if (!data.id) db.holders.push(holder);
    return holder.id;
  }

  function adjust(db,data,staff) {
    const item = data.item;
    if (!items.includes(item)) fail('Choose an item.');
    const amount = quantity(data.kg);
    if (!amount || balances(db)[item] + amount < 0) fail('Enter a nonzero adjustment that leaves stock at or above zero.');
    move(db,item,amount,stamp().slice(0,7),'Adjustment',field(data.reason,'Adjustment reason',500),staff.id);
  }

  function saveStaff(db,data,admin) {
    const id = field(data.id,'Staff ID',48).toLowerCase();
    if (!/^[a-z0-9][a-z0-9_-]*$/.test(id)) fail('Use letters, digits, dashes or underscores for the staff ID.');
    const staff = db.staff.find((row) => row.id === id);
    const password = data.password || staff?.password;
    if (!password || (!shop && (password.length < 12 || password.length > 256))) fail('Use a password with 12 to 256 characters.');
    if (!['admin','operator'].includes(data.role)) fail('Choose a staff role.');
    if (id === admin.id && (!data.active || data.role !== 'admin')) fail('You cannot remove your own admin access.');
    const values = {id,name:field(data.name,'Staff name'),role:data.role,active:data.active === true,password};
    if (staff) Object.assign(staff,values);
    else db.staff.push(values);
  }

  function sales(db, property, filter) {
    const periodOf = {
      day: (visit) => visit.stamp.slice(0,10),
      salesMonth: (visit) => visit.stamp.slice(0,7),
    }[property];
    return db.visits.slice().reverse().filter((visit) => !filter || periodOf(visit) === filter)
      .flatMap((visit) => visit.lines.map((line) =>
        [visit.stamp.slice(0,10),visit.month,visit.id,visit.holder,visit.name,visit.rc,line.item,line.grams / 1000,
          line.status,visit.staff,visit.staffName,visit.stamp.slice(11,19),visit.reversed ? 'Yes' : 'No',
          visit.reversedBy || '',visit.reason || '',visit.reversed || '']));
  }

  function summary(db,month) {
    const total = emptyAmounts();
    const used = emptyAmounts();
    for (const holder of db.holders) {
      const card = profile(db,holder,month);
      for (const item of items) {
        total[item] += card.allotted[item];
        used[item] += card.issued[item];
      }
    }
    return items.map((item) => [month,item,total[item]/1000,used[item]/1000,(total[item]-used[item])/1000]);
  }

  function ledgerRows(db) {
    const running = emptyAmounts();
    return db.ledger.map((row) => {
      running[row.item] += row.grams;
      return [row.stamp,row.month,row.item,row.kind,row.grams/1000,running[row.item]/1000,row.reference,row.staff];
    }).reverse();
  }

  function excel() {
    if (!window.XLSX) fail('The Excel reader could not load. Reload the demo and try again.');
    return window.XLSX;
  }

  async function parseRegister(file, month) {
    if (!file || file.size > 2_000_000 || !/\.xlsx$/i.test(file.name)) fail('Choose an .xlsx workbook under 2 MB.');
    const parser = excel();
    let workbook;
    try {
      workbook = parser.read(await file.arrayBuffer(), {sheetRows:5002});
    } catch {
      fail('The Excel workbook could not be opened.');
    }
    const sheet = workbook.Sheets[workbook.SheetNames[0]];
    if (!sheet) fail('The Excel workbook contains no sheets.');
    const rows = parser.utils.sheet_to_json(sheet,{header:1,blankrows:false});
    const labels = rows.shift().map((cell) => String(cell ?? '').toLowerCase().replace(/[^a-z0-9]/g,''));
    const rcColumn = labels.findIndex((label) => label === 'rcid' || label === 'rcnumber');
    const unitsColumn = labels.indexOf('units');
    if (rcColumn < 0 || rows.length > 5000) fail('Use a current register with an RC Id column and up to 5,000 rows.');
    const monthNumber = month.split('-')[1];
    const itemColumns = items.flatMap((item) => {
      const normalized = item.toLowerCase();
      const matches = labels.flatMap((label,index) =>
        [normalized,normalized + monthNumber,normalized + Number(monthNumber)].includes(label) ? [index] : []);
      if (matches.length > 1) fail('The selected month contains more than one ' + item + ' column.');
      return matches.map((index) => [item,index]);
    });
    const result = new Map();
    for (const row of rows) {
      const rc = String(row[rcColumn] ?? '').trim();
      if (!rc && /^(grand\s*)?total$/i.test(String(row[0] ?? '').trim())) continue;
      if (!/^[0-9]{12}$/.test(rc) || result.has(rc)) fail('The register contains an invalid or duplicate RC number.');
      const cell = row[unitsColumn];
      const units = cell === '' || cell == null ? null : Number(cell);
      if (units !== null && (!Number.isSafeInteger(units) || units < 0 || units > 999999)) fail('Units must be a whole member count.');
      const amounts = {};
      for (const [item,column] of itemColumns) {
        if (row[column] == null || row[column] === '') continue;
        amounts[item] = quantity(row[column]);
        if (amounts[item] < 0) fail('Allotments cannot be negative.');
      }
      result.set(rc,{units,amounts});
    }
    if (!result.size) fail('The workbook contains no ration cards.');
    return {rows:result,items:itemColumns.map(([item]) => item)};
  }

  function applyRegister(db, register, month, preview) {
    const index = new Map(db.holders.map((card) => [card.rc,card]));
    let added = 0;
    for (const [rc, {units,amounts}] of register.rows) {
      let holder = index.get(rc);
      if (holder) {
        const {issued} = profile(db,holder,month);
        if (Object.entries(amounts).some(([item,kg]) => kg < issued[item])) fail('A new allotment is less than an amount already issued.');
      } else {
        added++;
        if (!preview) {
          holder = {id:'RC-' + crypto.randomUUID().replaceAll('-','').slice(0,12).toUpperCase(),
            token:crypto.randomUUID(),rc,name:'Household ending ' + rc.slice(-4),mobile:'',family:'',kyc:false,allotments:{}};
          db.holders.push(holder);
        }
      }
      if (!preview) {
        holder.units = units ?? holder.units;
        holder.allotments[month] = {...emptyAmounts(),...holder.allotments[month],...amounts};
      }
    }
    if (!preview) db.month = month;
    return {count:register.rows.size,added,items:register.items,month};
  }

  async function parseReceipts(file) {
    if (!file || file.size > 2_000_000 || !/\.xlsx$/i.test(file.name)) fail('Choose an .xlsx workbook under 2 MB.');
    const parser = excel();
    let workbook;
    try {
      workbook = parser.read(await file.arrayBuffer(),{cellDates:true,sheetRows:2002});
    } catch {
      fail('The Excel workbook could not be opened.');
    }
    const page = workbook.Sheets['Monthly Stock'] || workbook.Sheets[workbook.SheetNames[0]];
    if (!page) fail('The Excel workbook contains no sheets.');
    const records = parser.utils.sheet_to_json(page,{header:1,blankrows:false});
    const header = records.shift();
    if (!receiptColumns.every((label,index) => String(header?.[index] ?? '').trim() === label)) {
      fail('Use the four headers from the monthly stock template.');
    }
    if (records.length > 2000) fail('A receipt can contain up to 2,000 rows.');
    const deliveries = new Map();
    const current = stamp().slice(0,7);
    for (const record of records) {
      const month = monthValue(record[0] instanceof Date ? record[0].toISOString().slice(0,7) : record[0]);
      if (month > current) fail('Stock cannot be received for a future month.');
      const reference = field(record[1],'Delivery reference',80).toUpperCase();
      const label = String(record[2] ?? '').trim().toLowerCase();
      const item = items.find((name) => name.toLowerCase() === label);
      const amount = quantity(record[3]);
      if (!item || amount <= 0) fail('Each row must have a supported item and a positive received quantity.');
      const key = month + '|' + reference;
      if (!deliveries.has(key)) deliveries.set(key,{month,reference,amounts:{}});
      const delivery = deliveries.get(key);
      if (item in delivery.amounts) fail(item + ' appears twice for delivery ' + reference + '.');
      delivery.amounts[item] = amount;
    }
    if (!deliveries.size) fail('The workbook contains no stock receipts.');
    return [...deliveries.values()];
  }

  function applyReceipts(db,deliveries,staff,preview) {
    return deliveries.flatMap(({month,reference,amounts}) => {
      const prior = db.imports.find((row) => row.month === month && row.reference === reference);
      if (prior && items.some((item) => prior.amounts[item] !== amounts[item])) fail('Delivery ' + reference + ' has different quantities than an existing import.');
      if (!prior && !preview) {
        db.imports.push({month,reference,amounts});
        for (const [item,amount] of Object.entries(amounts)) move(db,item,amount,month,'Receipt',reference,staff.id);
      }
      return Object.entries(amounts).map(([item,amount]) =>
        [month,reference,item,amount/1000,prior ? 'Already imported' : preview ? 'Ready' : 'Imported']);
    });
  }

  function requireStaff(db,adminOnly = false) {
    const id = sessionStorage.getItem(sessionKey);
    const user = db.staff.find((row) => row.id === id && row.active);
    if (!user) fail('Sign in to continue.',401);
    if (adminOnly && user.role !== 'admin') fail('This action requires an admin account.',403);
    return user;
  }

  const staffInfo = ({password,...staff}) => staff;
  const adminPaths = new Set(['staff','holders/save','sales/reverse','stock/adjust','stock/import','holders/monthly']);

  async function request(path,data) {
    const url = new URL(path,'https://demo.invalid/');
    const action = url.pathname.slice(1);
    const db = read();
    const today = stamp().slice(0,10);
    const day = url.searchParams.get('day') || today;
    const month = url.searchParams.get('month') || today.slice(0,7);
    if (action === 'login') {
      const staff = db.staff.find((row) => row.id === data.id.trim().toLowerCase() && row.active);
      const password = String(data.password || '');
      if (!staff || password.length > 256) fail('Check your staff ID and password.',401);
      const [salt, digest] = shop ? staff.password.split(':') : [];
      const valid = shop ? (await passwordDigest(password, salt)) === digest : password === staff.password;
      if (!valid) fail('Check your staff ID and password.',401);
      sessionStorage.setItem(sessionKey,staff.id);
      return {staff:staffInfo(staff)};
    }
    const staff = requireStaff(db,adminPaths.has(action));
    if (action === 'logout') {
      sessionStorage.removeItem(sessionKey);
      return {ok:true};
    }
    if (shop && action === 'holders/monthly') {
      const period = monthValue(month);
      const register = await parseRegister(data,period);
      const preview = url.searchParams.get('preview') === '1';
      const apply = (current) => {
        requireStaff(current,true);
        return applyRegister(current,register,period,preview);
      };
      return preview ? apply(read()) : mutate(apply);
    }
    if (action === 'stock/import') {
      const deliveries = await parseReceipts(data);
      const preview = url.searchParams.get('preview') === '1';
      const apply = (current) => ({rows:applyReceipts(current,deliveries,requireStaff(current,true),preview)});
      return preview ? apply(read()) : mutate(apply);
    }
    if (data !== undefined) {
      if (shop && action === 'staff' && data.password) {
        if (data.password.length < 12 || data.password.length > 256) fail('Use a password with 12 to 256 characters.');
        const salt = hex(crypto.getRandomValues(new Uint8Array(16)));
        data = {...data,password:salt + ':' + await passwordDigest(data.password, salt)};
      }
      const handlers = {'holders/save':saveHolder,sales:issue,'sales/reverse':reverse,'stock/adjust':adjust,staff:saveStaff};
      if (!handlers[action]) fail('Action is unavailable.',404);
      return mutate((current) => ({id:handlers[action](current,data,requireStaff(current,adminPaths.has(action))),ok:true}));
    }
    if (action === 'session') return {staff:staffInfo(staff),today,items,month:shop ? db.month : today.slice(0,7)};
    if (action === 'dashboard') return {stock:balances(db),count:db.holders.length,recent:sales(db,'day',today).slice(0,10)};
    if (action === 'holder') return {holder:profile(db,findHolder(db,url.searchParams.get('key')),monthValue(month)),stock:balances(db)};
    if (action === 'holders') {
      const term = (url.searchParams.get('q') || '').trim().toLowerCase();
      return {rows:db.holders.filter((row) => [row.id,row.rc,row.name,row.mobile,row.family].some((value) =>
        value.toLowerCase().includes(term))).sort((a,b) => a.name.localeCompare(b.name,undefined,{numeric:true}))
        .map(row=>({...row,familyCoverage:familyCoverage(row)}))};
    }
    if (action === 'reports') return {columns:salesColumns,daily:sales(db,'day',day),monthly:sales(db,'salesMonth',month),summary:summary(db,month)};
    if (action === 'ledger') return {columns:ledgerColumns,rows:ledgerRows(db)};
    if (action === 'staff') return {rows:db.staff.map(staffInfo)};
    fail('Page is unavailable.',404);
  }

  function qr(key) {
    const db = read();
    requireStaff(db);
    if (!window.qrcode) fail('The QR generator could not load. Reload the demo and try again.');
    const code = window.qrcode(0,'M');
    const holder = findHolder(db,key);
    code.addData('STOCKROOM:' + (holder.token || holder.id));
    code.make();
    return code.createDataURL(6,24);
  }

  function exportFile(kind,{day,month}) {
    const db = read();
    requireStaff(db,true);
    const library = excel();
    const workbook = library.utils.book_new();
    function add(name,header,rows) {
      const worksheet = library.utils.aoa_to_sheet([header,...rows]);
      worksheet['!cols'] = header.map((label) => ({wch:Math.max(label.length + 4,17)}));
      worksheet['!autofilter'] = {ref:worksheet['!ref']};
      library.utils.book_append_sheet(workbook,worksheet,name);
    }
    if (kind === 'template') {
      const currentMonth = stamp().slice(0,7);
      add('Monthly Stock',receiptColumns,items.map((item,index) =>
        [currentMonth,'DEMO-RECEIPT-' + currentMonth,item,[150,200,60,25][index]]));
      return library.writeFile(workbook,'Monthly_Stock_Template.xlsx');
    }
    if (kind === 'daily' || kind === 'monthly') {
      const daily=kind==='daily';
      add(daily?'Daily Sales':'Monthly Sales',salesColumns,sales(db,daily?'day':'salesMonth',daily?day:month));
      return library.writeFile(workbook,(daily?'Daily_Sales_':'Monthly_Sales_')+(daily?day:month)+'.xlsx');
    }
    add('Stock Balance',['Item','Available kg'],Object.entries(balances(db)).map(([item,value]) => [item,value/1000]));
    add('All Sales',salesColumns,sales(db,'day',''));
    add('Daily Sales',salesColumns,sales(db,'day',day));
    add('Monthly Sales',salesColumns,sales(db,'salesMonth',month));
    add('Monthly Totals',summaryColumns,summary(db,month));
    add('Cardholders',['Cardholder ID','Name','RC Number','Mobile','Registered Members','Names on File',
      'Names Missing','Extra Names','Names','KYC'],db.holders.map(row=>{
      const coverage=familyCoverage(row);
      return [row.id,row.name,row.rc,row.mobile,coverage.registered,coverage.names.length,coverage.missing,
        coverage.extra,coverage.names.join('\n'),row.kyc?'Done':'Pending'];
    }));
    add('Allotments',['Month','Cardholder ID','Name','Item','Allotted kg','Issued kg','Pending kg'],db.holders.flatMap((row) =>
      Object.entries(row.allotments).flatMap(([period,allotment]) => {
        const {issued} = profile(db,row,period);
        return items.map((item) => [period,row.id,row.name,item,allotment[item]/1000,
          issued[item]/1000,(allotment[item]-issued[item])/1000]);
      })));
    add('Stock Ledger',ledgerColumns,ledgerRows(db));
    return library.writeFile(workbook,shop ? 'Ration_Stockroom.xlsx' : 'Ration_Stockroom_Demo.xlsx');
  }

  window.stockroomDemo = {request,qr,exportFile,shop,install,hasShop:() => Boolean(localStorage.getItem(shopKey))};
})();
