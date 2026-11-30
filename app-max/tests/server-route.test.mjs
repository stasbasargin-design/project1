import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

const source=readFileSync(new URL('../assets/server-route.js',import.meta.url),'utf8');
const legacy='https://ea-itus.ru/p/max-service', origin='https://i-max.eazia.ru';
const path='/contours/production/api/1c/defects/entries/add';
const options={method:'POST',body:'{"clientEntryId":"stable"}',headers:{'x-itus-request-id':'same'}};
const calls=[];
let route='office', fail=false;
const win={
  ITUS_CONFIG:{ONE_C_API_BASE_URL:legacy+'/api/1c'},
  Capacitor:{getPlatform:()=>'android'},addEventListener(){},
  fetch:async (url,init)=>{
    calls.push({url,init});
    if(fail)throw new TypeError('connection lost after write');
    return new Response(null,{status:422,headers:{'X-Imax-Route':route}});
  }
};
vm.runInNewContext(source,{window:win,URL,Request});
const router=win.ITUS_SERVER_ROUTE;
assert.equal(router.resolve(legacy+'/api/environments/config'),origin+'/api/environments/config');
assert.equal(router.resolve('https://max-test.ea-itus.ru/api/1c/ping'),'https://max-test.ea-itus.ru/api/1c/ping');
assert.equal((await win.fetch(legacy+path,options)).status,422);
assert.equal(calls.length,1);
assert.equal(calls[0].url,origin+path);
assert.equal(calls[0].init.body,options.body);
assert.equal(calls[0].init.headers,options.headers);
assert.equal(router.last(),'office');
const old=router.generation();router.invalidate();route='public';
await win.fetch(legacy+path,options);
assert.equal(calls[1].url,origin+path);
router.observe(new Headers({'X-Imax-Route':'office'}),old);
assert.equal(router.last(),'public');
route='untrusted';await win.fetch(legacy+path,options);assert.equal(router.last(),'');
fail=true;await assert.rejects(win.fetch(legacy+path,options),/connection lost/);
assert.equal(calls.length,4,'lost response must never dispatch a second write');
fail=false;await win.fetch('https://storage.example/part?signed=x',{method:'PUT'});
assert.equal(calls.at(-1).url,'https://storage.example/part?signed=x');
assert.equal(win.ITUS_CONFIG.ONE_C_API_BASE_URL,legacy+'/api/1c');
console.log('Single Android API origin, secure route reporting, stable queue identity and single dispatch passed');
