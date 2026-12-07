import {readFile,writeFile} from 'node:fs/promises';

const id=process.env.CF_D1_DATABASE_ID;
if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id || '')) {
  throw new Error('Set CF_D1_DATABASE_ID to the private D1 database ID.');
}
const template=new URL('wrangler.example.toml',import.meta.url);
const output=new URL('wrangler.toml',import.meta.url);
await writeFile(output,(await readFile(template,'utf8')).replace('<D1 database ID>',id));
