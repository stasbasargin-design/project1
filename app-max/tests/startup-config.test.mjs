import assert from 'node:assert/strict';
import {webcrypto} from 'node:crypto';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

const source=name=>readFileSync(new URL('../assets/'+name+'.js',import.meta.url),'utf8');
const legacy='https://ea-itus.ru/p/max-service';
const endpoint='https://i-max.eazia.ru/api/environments/config';
const config={success:true,data:{test:true,production:true,isolatedPush:true}};
const flush=()=>new Promise(resolve=>setImmediate(resolve));
function fixture(){
  const timers=new Map(),native=[],backup=[],cancels=[],statusCalls=[];
  let time=0,sequence=0,owner='111',generation=1,recovered=0,listener;
  const later=(fn,ms)=>{const key=++sequence;timers.set(key,{fn,at:time+ms});return key;};
  const advance=async ms=>{const end=time+ms;while(true){
    const first=[...timers].sort((a,b)=>a[1].at-b[1].at)[0];if(!first||first[1].at>end)break;
    time=first[1].at;timers.delete(first[0]);first[1].fn();await flush();
  }time=end;await flush();};
  const fixture={
    read:()=>new Promise(()=>{}),send:async()=>Response.json(config),
    net:{type:'wifi',connected:true,validated:true,generation:1}
  };
  const plugin={
    read:async args=>{
      if(!args.defaultConfigNetwork){native.push(args);return fixture.read(args);}
      backup.push({url:args.url,args});
      const result=await fixture.send(args.url);
      return {id:args.id,status:result.status,headers:Object.fromEntries(result.headers),body:await result.text()};
    },
    cancel:async args=>{cancels.push(args);},
    status:async()=>{statusCalls.push(time);return fixture.status?fixture.status():fixture.net;},
    addListener:(_,fn)=>{listener=fn;return Promise.resolve({remove(){}});}
  };
  const root=Object.assign(new EventTarget(),{ITUS_CONFIG:{ONE_C_API_BASE_URL:legacy+'/api/1c'},location:new URL('https://localhost/'),
    document:Object.assign(new EventTarget(),{hidden:false}),crypto:webcrypto,Capacitor:{getPlatform:()=>'android',Plugins:{Connection:plugin}},
    localStorage:{getItem:key=>key.startsWith('itus.environment:')?'test':'',setItem(){},removeItem(){}},
    fetch:()=>{throw Error('Unexpected browser fetch');}});
  const ctx=vm.createContext({window:root,Response,Headers,URL,Request,AbortController,AbortSignal,DOMException});
  for(const name of ['server-route','environments','connection-client'])vm.runInContext(source(name),ctx);
  const client=root.ITUS_CONNECTION_CLIENT=root.ITUS_CONNECTION.create({context:()=>({scope:'qa|'+owner,userId:owner,generation}),
    recover:async()=>{recovered++;return true;},now:()=>time,setTimeout:later,clearTimeout:key=>timers.delete(key)});
  client.activate();
  return Object.assign(fixture,{root,client,native,backup,cancels,statusCalls,timers,advance,
    load:()=>root.ITUS_ENVIRONMENTS.load(),recovered:()=>recovered,
    changeUser(){owner='222';generation++;client.activate();},
    offline(){fixture.net={type:'none',connected:false,validated:false,generation:2};listener(fixture.net);}});
}
{
  const f=fixture();await flush();const p=f.load();await flush();await f.advance(4000);
  assert.equal(f.backup.length,1,'silent Android config request falls back to one HTTPS GET');
  assert.equal((await p).test,true);assert.equal(f.native.length,1);assert.equal(f.native[0].url,endpoint);
  assert.equal(f.backup[0].url,endpoint);assert.equal(f.backup[0].args.defaultConfigNetwork,true);
  assert.deepEqual(Object.keys(f.backup[0].args.headers),[]);assert.equal(f.cancels.length,1);
  f.client.destroy();assert.equal(f.timers.size,0);
}
{
  const f=fixture();let completePrimary;
  f.read=({id})=>new Promise(resolve=>{completePrimary=()=>resolve({id,status:200,headers:{},body:'{"success":true,"data":{"test":false}}'});});
  const result=f.load();await flush();await f.advance(4000);
  assert.equal((await result).test,true);
  completePrimary();await flush();
  assert.equal(f.root.ITUS_ENVIRONMENTS.configuration().test,true,'late primary response cannot overwrite the accepted configuration');
  assert.equal(f.backup.length,1);f.client.destroy();
}
for(const status of [200,401,403,503]){
  const f=fixture();f.read=async({id})=>({id,status,headers:{},body:JSON.stringify(status===200?config:{success:false})});
  if(status===200)await f.load();else await assert.rejects(f.load());
  assert.equal(f.backup.length,0);f.client.destroy();assert.equal(f.timers.size,0);
}
{
  const f=fixture();f.read=async({id})=>({id,status:200,headers:{},body:'{"success":true,"data":{"test":false}}'});
  await assert.rejects(f.load());assert.equal(f.backup.length,0);f.client.destroy();
}
for(const code of ['NETWORK_DNS','NETWORK_TLS','REQUEST_ABORTED','NATIVE_URL_REJECTED']){
  const f=fixture();f.read=async()=>{throw Object.assign(Error(code),{code});};
  if(code==='NETWORK_DNS')await f.load();else await assert.rejects(f.load());
  assert.equal(f.backup.length,code==='NETWORK_DNS'?1:0);f.client.destroy();
}
for(const stage of ['native','backup']){
  const f=fixture();f.send=()=>new Promise(()=>{});
  const p=f.load();const failed=assert.rejects(p,{code:'SESSION_CHANGED'});await flush();
  if(stage==='backup')await f.advance(4000);
  f.changeUser();await failed;
  assert.equal(f.backup.length,stage==='backup'?1:0);assert.equal(f.root.ITUS_ENVIRONMENTS.configuration(),null);
  f.client.destroy();assert.equal(f.timers.size,0);
}
{
  const f=fixture();f.read=async()=>{throw Object.assign(Error('no connection'),{code:'NETWORK_CONNECT'});};
  f.send=async()=>Response.json({success:false},{status:403});
  await assert.rejects(f.load());await f.advance(60000);
  assert.equal(f.backup.length,1);assert.equal(f.native.length,1);
  f.client.destroy();
}
{
  const f=fixture();await flush();f.offline();
  f.read=async()=>{throw Object.assign(Error('offline'),{code:'NETWORK_OFFLINE',data:{network:f.net}});};
  f.send=async()=>{throw new TypeError('offline');};await assert.rejects(f.load());
  f.net={type:'wifi',connected:true,validated:true,generation:3};
  await f.advance(15000);
  assert.equal(f.recovered(),1,'cached offline is repaired by a status read without resume or network events');
  f.client.destroy();assert.equal(f.timers.size,0);
}
{
  const f=fixture();await flush();f.offline();
  f.read=async()=>{throw Object.assign(Error('offline'),{code:'NETWORK_OFFLINE',data:{network:f.net}});};
  f.send=async()=>{throw new TypeError('offline');};await assert.rejects(f.load());
  f.status=()=>new Promise(()=>{});
  await f.advance(7000);
  f.changeUser();f.status=null;f.net={type:'wifi',connected:true,validated:true,generation:3};
  f.root.document.dispatchEvent(new Event('visibilitychange'));await flush();await f.advance(8000);
  assert.equal(f.recovered(),1,'a silent status probe from a previous user must not block recovery for the next one');
  f.client.destroy();assert.equal(f.timers.size,0);
}
{
  const f=fixture();f.send=()=>new Promise(()=>{});
  const failed=assert.rejects(f.load());await flush();await f.advance(12000);await failed;
  assert.equal(f.backup.length,1);assert.ok(f.cancels.some(c=>c.id===f.backup[0].args.id));f.client.destroy();
}
{
  const f=fixture();await flush();f.offline();
  f.read=async()=>{throw Object.assign(Error('offline'),{code:'NETWORK_OFFLINE',data:{network:f.net}});};
  f.send=async()=>{throw new TypeError('offline');};await assert.rejects(f.load());
  const before=f.statusCalls.length;await f.advance(60000);
  assert.ok(f.statusCalls.length>before&&f.statusCalls.length<before+9,'cached offline status is checked with a backoff');
  assert.equal(f.recovered(),0,'no API traffic while status remains offline');
  f.root.document.hidden=true;f.root.document.dispatchEvent(new Event('visibilitychange'));
  const hidden=f.statusCalls.length;await f.advance(120000);assert.equal(f.statusCalls.length,hidden);
  f.net={type:'wifi',connected:true,validated:true,generation:3};f.root.document.hidden=false;
  f.root.document.dispatchEvent(new Event('visibilitychange'));await flush();await f.advance(5000);
  assert.equal(f.recovered(),1);
  f.client.destroy();assert.equal(f.timers.size,0);
}
console.log('Android startup config: same-endpoint GET fallback, one deadline, HTTP/role isolation, session cancellation and visible offline backoff passed.');
