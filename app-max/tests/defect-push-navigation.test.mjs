import assert from 'node:assert/strict';
import {webcrypto} from 'node:crypto';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

const source = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const target = {type:'defect_complete', orderRef:'order-7', documentRef:'doc-9', eventId:'event-1', environment:'production', activationId:'active'};
const baseline = {orderRef:'order-7', orderNumber:'TEST-7', defectDocumentRef:'doc-9'};
function client({launch, native = false, coldTap, tabs = ['orders','tech']} = {}) {
  const elements = new Map(), storage = new Map(), listeners = {}, calls = [], storageListeners = [];
  const activationKey = 'itus.push.activation:';
  storage.set(activationKey, JSON.stringify({userId:'123', enabled:true, environment:'production', activationId:'active'}));
  const location = new URL(launch || 'https://example.test/shop/');
  function element(id) {
    if (!elements.has(id)) elements.set(id, {id, dataset:{}, style:{}, innerHTML:'', textContent:'',
      classList:{add(){},remove(){},toggle(){},contains(){return true;}},setAttribute(){},addEventListener(){}});
    return elements.get(id);
  }
  const fixture = {order:{...baseline}, sheetRef:'doc-9', paused:null, events:[], pendingRows:[]};
  const scope = vm.createContext({console, URL, URLSearchParams, AbortController, AbortSignal, crypto:webcrypto,
    setTimeout(){return 1;},clearTimeout(){},setInterval(){return 1;},clearInterval(){},
    location, history:{replaceState(_,__,url){location.href=url;}},navigator:{},
    addEventListener(name,fn){if(name==='storage')storageListeners.push(fn);},
    localStorage:{getItem:key=>storage.get(key)||null,setItem:(key,value)=>storage.set(key,value),removeItem:key=>storage.delete(key)},
    ITUS_CONFIG:{ONE_C_API_BASE_URL:'/api/1c', ENFORCE_SERVER_TABS:true},
    ITUS_OPERATION_QUEUE:{create:()=>({list:async scope=>fixture.pendingRows.filter(row=>row.scope===scope)})},
    document:{activeElement:null,getElementById:element,querySelector(){return null;},addEventListener(){}},
    async fetch(url,options){
      const path = String(url).split('/api/1c').at(-1);
      const body = JSON.parse(options.body || '{}');
      calls.push({path,body});
      let data={};
      if(path.endsWith('/environments/config')) data={production:true,test:true,isolatedPush:true};
      if(path === '/auth/max') data={user:{name:'Synthetic technician',roleName:'tech'},availableTabs:tabs};
      if(path === '/orders/list') data={orders:[{...baseline,defectDocumentRef:'cached-document'}]};
      if(path === '/orders/get') {if(fixture.orderReadError)throw fixture.orderReadError;data={order:fixture.order};}
      if(path === '/defects/start') {
        await fixture.paused;
        data={documentRef:fixture.sheetRef, entries:[{entryRef:'row-1',text:'Verified document contents'}]};
      }
      if(path === '/notifications/poll') data={events:fixture.events};
      const response={success:true,data};
      return {ok:true,status:200,json:async()=>{
        if(path.endsWith('/environments/config'))await fixture.pauseConfig;
        return response;
      },text:async()=>JSON.stringify(response)};
    }
  });
  scope.window=scope;
  if(native) {
    const plugin={addListener(name,fn){listeners[name]=fn;if(coldTap && name==='pushNotificationActionPerformed')fn({notification:{data:coldTap}});},
      async checkPermissions(){return {receive:'granted'};},async register(){}};
    scope.Capacitor={getPlatform:()=>'android', Plugins:{PushNotifications:plugin}};
  }
  for(const path of ['environments','api-normalizers','review-features','native-push']) vm.runInContext(source('assets/'+path+'.js'),scope);
  // Expose state and the same actions invoked by the login and notification buttons.
  const startup="  setAuth(readAuthFromContext(), 'max');";
  vm.runInContext(source('assets/app.js').replace(startup,
    "  window.testClient={state,openPushTarget,openNotification,pollNotifications,setAuth,initialize,recoverConnectionReads,setView};\n"+startup),scope);
  const app=scope.testClient;
  return {app,scope,calls,element,fixture,location,
    reads:()=>calls.filter(x=>['/orders/get','/defects/start'].includes(x.path)).map(x=>x.path),
    login:async(id='123')=>{app.setAuth(id,'max');await app.initialize();await new Promise(resolve=>setImmediate(resolve));assert.equal(app.state.error,'');},
    tap:data=>listeners.pushNotificationActionPerformed({notification:{data}}),
    deactivate:()=>storageListeners.forEach(fn=>fn({key:activationKey,newValue:null}))};
}

for(const platform of ['web','android']) {
  const launch = 'https://example.test/shop/?keep=1&push=1&'+new URLSearchParams(target);
  const run = platform==='web'?client({launch}):client({native:true,coldTap:target});
  assert.deepEqual(run.reads(),[],'cold tap waits for login');
  await run.login();
  assert.deepEqual(run.reads(),['/orders/get','/defects/start'],platform+' cold launch opens only the verified document');
  assert.equal(run.calls.find(x=>x.path==='/defects/start').body.existingDocumentRef,'doc-9');
  assert.match(run.element('sheetBody').innerHTML,/Verified document contents/);
  assert.match(run.element('sheetBody').innerHTML,/verify-defect-entry/);
  assert.equal(run.app.state.view,'tech');
  if(platform==='web')assert.equal(run.location.search,'?keep=1','launch data is consumed');
  else {
    run.tap(target);
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(run.reads().length,2,'a repeated Android tap does not open the sheet twice');
    run.tap({...target,eventId:'next'});
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(run.reads().length,4,'a warm Android tap also opens the document');
  }
}
{
  const run=client({native:true,coldTap:target});
  let release;run.fixture.pauseConfig=new Promise(resolve=>{release=resolve;});
  run.app.setAuth('123','max');const oldInit=run.app.initialize();
  await new Promise(resolve=>setImmediate(resolve));
  run.app.setAuth('456','max');release();await oldInit;
  assert.equal(run.calls.some(x=>x.path==='/auth/max'),false,'a previous startup must not start auth for a replacement session');
}
for(const [change,order,sheetRef,reads] of [
  [{documentRef:''},baseline,'doc-9',[]],
  [{orderRef:''},baseline,'doc-9',[]],
  [{documentRef:'00000000-0000-0000-0000-000000000000'},baseline,'doc-9',[]],
  [{activationId:'stale'},baseline,'doc-9',[]],
  [{environment:'test'},baseline,'doc-9',[]],
  [{},{...baseline,defectDocumentRef:''},'doc-9',['/orders/get']],
  [{},{...baseline,defectDocumentRef:'another'},'doc-9',['/orders/get']],
  [{},{...baseline,orderRef:'another'},'doc-9',['/orders/get']],
  [{},baseline,'different-response',['/orders/get','/defects/start']]
]) {
  const run=client();await run.login();
  run.fixture.order=order;run.fixture.sheetRef=sheetRef;
  assert.equal(await run.app.openPushTarget({...target,...change}),false);
  assert.deepEqual(run.reads(),reads);
  assert.equal(run.app.state.orders[0]._defectSheet,undefined);
  assert.doesNotMatch(run.element('sheetBody').innerHTML,/Verified document contents/);
}
{
  const run=client({native:true,coldTap:target});await run.login('456');
  assert.deepEqual(run.reads(),[],'a queued tap belongs to the user who received it');
}
{
  const run=client({tabs:['chat']});await run.login();await run.app.openPushTarget(target);
  assert.deepEqual(run.reads(),[],'users without an order/workshop tab cannot open the sheet');
}
for (const outcome of ['recover','switch','revoke','denied']) {
  const run=client({native:true});await run.login();
  run.fixture.orderReadError=Object.assign(new Error('read failed'),outcome==='denied'?{status:403}:{code:'NETWORK_TIMEOUT'});
  await run.app.openPushTarget(target);
  assert.deepEqual(run.reads(),['/orders/get']);
  if(outcome==='recover'){
    run.app.state.busy=true;assert.equal(await run.app.recoverConnectionReads(),false);run.app.state.busy=false;
    await assert.rejects(run.app.recoverConnectionReads(),{code:'NETWORK_RECOVERY_PENDING'});
    assert.deepEqual(run.reads(),['/orders/get','/orders/get']);
  }
  run.fixture.orderReadError=null;
  if(outcome==='switch')await run.app.setView('tech');
  if(outcome==='revoke')run.deactivate();
  await run.app.recoverConnectionReads();
  assert.deepEqual(run.reads(),outcome==='recover'?['/orders/get','/orders/get','/orders/get','/defects/start']:['/orders/get'],outcome);
  if(outcome==='recover'){
    assert.match(run.element('sheetBody').innerHTML,/Verified document contents/);
    await run.app.recoverConnectionReads();assert.equal(run.reads().length,4);
  }
}
for(const expire of [run=>run.deactivate(),run=>run.app.setAuth('456','max')]){
  const run=client();await run.login();
  let release;run.fixture.paused=new Promise(resolve=>{release=resolve;});
  const opened=run.app.openPushTarget(target);
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(run.reads(),['/orders/get','/defects/start']);
  expire(run);release();
  assert.equal(await opened,false);
  assert.doesNotMatch(run.element('sheetBody').innerHTML,/Verified document contents/);
}
{
  const run=client();await run.login();
  run.fixture.events=[{id:'polled',type:'defect_complete',payload:{orderRef:'order-7',documentRef:'doc-9'}}];
  const notifications=[];
  run.scope.Notification=class {static permission='granted';};
  run.scope.navigator.serviceWorker={register:async()=>{},ready:{showNotification:async(_,options)=>notifications.push(options)}};
  run.scope.document.hidden=true;run.scope.document.baseURI='https://example.test/shop/';
  await run.app.pollNotifications();
  assert.equal(notifications.length,1);
  const route=notifications[0].data;
  assert.equal(route.environment,'production');
  assert.equal(route.activationId,'active');
  assert.deepEqual(Object.fromEntries(new URL(route.url).searchParams),{push:'1',...target,eventId:'polled'});
  const tapped=client({launch:route.url});await tapped.login();
  assert.deepEqual(tapped.reads(),['/orders/get','/defects/start']);
  await run.app.openNotification('polled');
  assert.deepEqual(run.reads(),['/orders/get','/defects/start']);
  assert.equal(run.calls.some(x=>x.path.includes('/complete')||x.path.includes('/entries/')),false);
}
for (const revoke of [false,true]) {
  const run=client();await run.login();
  let shown;
  run.scope.Notification=class {
    static permission='granted';
    constructor(){shown=this;}
    close(){}
  };
  run.scope.focus=()=>{};
  run.scope.document.hidden=true;run.scope.document.baseURI='https://example.test/shop/';
  run.fixture.events=[{...target,eventId:'page-notification'}];
  await run.app.pollNotifications();
  if(revoke)run.deactivate();
  shown.onclick();await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(run.reads(),revoke?[]:['/orders/get','/defects/start']);
}
{
  const run=client();await run.login();
  const order=run.app.state.orders[0];
  order._defectSheet={documentRef:'doc-9',entries:[
    {id:'local-in-flight',clientEntryId:'local-in-flight',text:'Row still uploading'},
    {id:'row-1',clientEntryId:'already-received',text:'Stale local duplicate'},
    {id:'old-row',clientEntryId:'old-row',text:'Previous document row'}]};
  const scope='/contours/production/api/1c|https://1c.eazia.ru/aa6_ea/ru/hs/max-service|123';
  run.fixture.pendingRows=[
    {scope,kind:'entry',documentKey:'doc-9',clientEntryId:'local-in-flight'},
    {scope,kind:'entry',documentKey:'doc-9',clientEntryId:'already-received'},
    {scope,kind:'entry',documentKey:'old-doc',clientEntryId:'old-row'}];
  await run.app.openPushTarget(target);
  assert.match(run.element('sheetBody').innerHTML,/Row still uploading/);
  assert.doesNotMatch(run.element('sheetBody').innerHTML,/Stale local duplicate|Previous document row/);
  assert.equal(run.app.state.orders[0]._defectSheet.entries.length,2);
}
{
  const scope='https://example.test/shop/', events={}, navigated=[], focused=[];
  let notification, active={...target,enabled:true};
  const indexedDB={open(){
    const request={result:{transaction(){return {objectStore(){return {get(){
      const read={result:active};queueMicrotask(()=>read.onsuccess());return read;
    }};}};},close(){}}};
    queueMicrotask(()=>request.onsuccess());return request;
  }};
  const windows=['https://example.test/other/',scope].map(url=>({
    url,postMessage(){},async navigate(href){navigated.push(href);return {focus:async()=>focused.push(url)};}
  }));
  vm.runInNewContext(source('notification-sw.js'),{URL,self:{indexedDB,
    addEventListener:(name,fn)=>{events[name]=fn;},clients:{matchAll:async()=>windows},
    registration:{scope,async showNotification(title,options){notification={data:options.data,close(){}};}}}});
  let pending;
  events.push({data:{json:()=>({title:'Completed',data:target})},waitUntil:p=>{pending=p;}});await pending;
  const tap=async()=>{events.notificationclick({notification,waitUntil:p=>{pending=p;}});await pending;};
  await tap();
  assert.deepEqual(focused,[scope],'only the existing tab in this app scope is activated');
  assert.deepEqual(Object.fromEntries(new URL(navigated[0]).searchParams),{push:'1',...target});
  active={...active,activationId:'replaced'};await tap();
  assert.equal(navigated.length,1,'revocation before the tap prevents navigation');
}
console.log('Completed defect push: cold web/Android, warm Android, scoped deferred login, role checks and exact document reads passed.');
