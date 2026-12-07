'use strict';

(() => {
  let holder;
  async function request(path, data) {
    const binary = data instanceof Blob;
    const headers = {'X-Stockroom':'1'};
    if (data !== undefined && !binary) headers['Content-Type'] = 'application/json';
    const response = await fetch('/api/' + path,{
      method:data === undefined ? 'GET' : 'POST',
      headers,body:data === undefined ? undefined : binary ? data : JSON.stringify(data),
      cache:'no-store',credentials:'same-origin',
    });
    const payload = await response.json();
    if (!response.ok) throw Object.assign(new Error(payload.error || 'Request failed.'),{status:response.status});
    if (path.startsWith('holder?')) holder = payload.holder;
    return payload;
  }

  function qr(key) {
    if (holder?.id !== key || !holder.token) throw new Error('Open the cardholder first.');
    const code = window.qrcode(0,'M');
    code.addData('STOCKROOM:' + holder.token);
    code.make();
    return code.createDataURL(6,24);
  }

  const workbookUrl = (kind,{day,month,includeReversed=false}) => '/api/workbook?' +
    new URLSearchParams({kind,day,month,includeReversed:includeReversed?'1':'0'});

  async function exportFile(kind, filters) {
    const response = await fetch(workbookUrl(kind,filters),{cache:'no-store'});
    if (!response.ok) {
      const payload = await response.json();
      throw new Error(payload.error || 'Excel export failed.');
    }
    const url = URL.createObjectURL(await response.blob());
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = kind === 'template' ? 'Monthly_Stock_Template.xlsx' : 'Ration_Stockroom.xlsx';
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url),1000);
  }

  window.stockroomDemo = {request,qr,exportFile,workbookUrl,shop:true};
})();
