'use strict';

const form=document.querySelector('form');
const status=document.querySelector('#status');
form.addEventListener('submit',async event=>{
  event.preventDefault();
  const file=form.elements.register.files[0];
  const button=form.querySelector('button');
  if (!file || file.size>2_000_000) {
    status.textContent='Choose the private migration file.';
    return;
  }
  button.disabled=true;
  status.textContent='Importing…';
  try {
    const res=await fetch('/api/initialize',{method:'POST',headers:{'X-Stockroom':'1','Content-Type':'application/json'},body:file});
    const result=await res.json();
    if (!res.ok) throw new Error(result.error || 'Import failed.');
    form.reset();
    status.textContent=result.households+' households loaded into the shared register.';
  } catch (error) {
    status.textContent=error.message;
    button.disabled=false;
  }
});
