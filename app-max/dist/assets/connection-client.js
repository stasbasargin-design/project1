(function(root){
 'use strict';
 const READS=new Set(['/auth/max','/ping','/orders/list','/orders/get','/orders/search','/notifications/poll','/internal-chat/groups/list','/internal-chat/contacts/list','/internal-chat/messages/list','/clients/topics/list','/clients/messages/list']);
 const transient=error=>!error?.status||[408,429,502,503,504].includes(error.status);
 const metadataNetworkError=error=>['NETWORK_DNS','NETWORK_OFFLINE','NETWORK_CHANGED','NETWORK_CONNECT','NETWORK_TIMEOUT','NETWORK_IO','NETWORK_BUSY'].includes(error?.code);
 function create({context,recover,onNetwork=()=>{},onRecovery=()=>{},now=Date.now,setTimeout:delay=root.setTimeout?.bind(root),clearTimeout:cancel=root.clearTimeout?.bind(root)}={}){
  if(root.ITUS_REVIEW_MODE||root.ITUS_VITE_DEV)return null;
  const cap=root.Capacitor;
  const plugin=(cap?.isNativePlatform?.()||cap?.getPlatform?.()==='android')?(cap?.Plugins?.Connection||(cap?.isPluginAvailable?.('Connection')?cap.registerPlugin?.('Connection'):null)):null;
  if(typeof plugin?.read!=='function')return {native:false,supports:()=>false,snapshot:()=>null,activate(){},failed(){},recovering:()=>false};
  let network={type:'unknown'},timer=null,job=null,attempt=0,destroyed=false,currentScope='',recoveryRequired=false,blockedUntil=0;
  const active=new Map(),removers=[];
  const startupReads=new Set();
  let offlineStartupScope='';
  const scope=()=>{const c=context();return c?.userId?String(c.scope)+'|'+String(c.generation):'';};
  const visible=()=>!root.document?.hidden;
  const alive=key=>!destroyed&&key&&scope()===key;
  async function startupStatus(){
   let stop;
   const deadline=new Promise(resolve=>{stop=()=>resolve(null);});
   const timeout=delay(stop,2500);
   startupReads.add(stop);
   try{return await Promise.race([plugin.status(),deadline]);}
   finally{cancel(timeout);startupReads.delete(stop);}
  }
  function schedule(wait=1000){
   const key=scope();
   if(destroyed||!key||!visible()||(network.connected===false&&offlineStartupScope!==key))return;
   recoveryRequired=true;if(timer||job)return;
   timer=delay(()=>{timer=null;if(alive(key))void run(key);},Math.max(wait,blockedUntil-now(),network.connected===false?5000:0));
  }
  async function run(key){
   if(job||!alive(key)||!visible())return;
   const task=(async()=>{
    onRecovery({stage:'recovering',attempt:attempt+1});
    try{
     if(network.connected===false){
      if(offlineStartupScope!==key){recoveryRequired=false;return;}
      const previous=network,observed=await startupStatus();
      if(!alive(key)||!visible()||offlineStartupScope!==key)return;
      if(observed&&network===previous)update(observed);
      if(network.connected===false)throw Object.assign(Error('Нет сети'),{code:'NETWORK_OFFLINE'});
     }
     const result=await recover();if(!alive(key))return;
     if(result===false){blockedUntil=now()+1000;return;}
     recoveryRequired=false;attempt=0;onRecovery({stage:'restored'});
    }catch(error){
     if(!alive(key)||error?.code==='SESSION_CHANGED')return;
     onRecovery({stage:'failed',code:error?.code||'NETWORK_IO'});
     if(transient(error)){attempt++;blockedUntil=now()+[1000,3000,7000,15000,30000,60000][Math.min(attempt-1,5)];}
     else recoveryRequired=false;
    }
   })();job={key,task};try{await task;}finally{if(job?.task===task)job=null;if(scope()&&recoveryRequired)schedule(1000);}
  }
  function update(value={}){
   const previous=network;network={type:['wifi','cellular','ethernet','none','unknown'].includes(value.type)?value.type:'unknown',connected:value.connected,validated:value.validated,metered:value.metered,vpn:value.vpn===true,generation:value.generation};
   const changed=previous.type!==network.type||previous.connected!==network.connected||previous.validated!==network.validated||previous.generation!==network.generation;
   if(changed){root.ITUS_SERVER_ROUTE?.invalidate();onNetwork({...network,previousType:previous.type});}
   if(value.reason==='resume'||changed){attempt=0;blockedUntil=0;schedule();}
  }
  function activate(){
   const next=scope();if(next===currentScope)return;
   currentScope=next;recoveryRequired=false;attempt=0;blockedUntil=0;if(timer)cancel(timer);timer=null;
   offlineStartupScope='';for(const stop of startupReads)stop();
   for(const [id,record] of active)if(record.scope!==next)void plugin.cancel?.({id,reason:'REQUEST_ABORTED'}).catch(()=>{});
  }
  async function startupMetadata(url){
   activate();
   const key=scope();
   if(!alive(key))throw Object.assign(Error('Пользователь изменился'),{code:'SESSION_CHANGED'});
   const native=new AbortController(),backup=new AbortController(),end=now()+12000;
   const stop=()=>{native.abort();backup.abort();};
   startupReads.add(stop);
   const total=delay(stop,12000);
   let nativeTimedOut=false;
   const cutoff=delay(()=>{nativeTimedOut=true;native.abort();},4000);
   const target=root.ITUS_SERVER_ROUTE?.resolve(url)||url;
   const check=()=>{
    if(!alive(key))throw Object.assign(Error('Пользователь изменился'),{code:'SESSION_CHANGED'});
    if(backup.signal.aborted||now()>=end)throw new DOMException('Истекло время проверки подключения','TimeoutError');
   };
   try{
    let response;
    try { response=await request('/api/environments/config',target,{body:'{}',headers:{},signal:native.signal}); }
    catch(error){
     cancel(cutoff);
     check();
     if(!(nativeTimedOut&&error.name==='AbortError')&&!metadataNetworkError(error))throw error;
     const configUrl=String(root.ITUS_CONFIG?.ONE_C_API_BASE_URL||'').replace(/(?:\/contours\/production)?\/api\/1c\/?$/,'/api/environments/config');
     if(url!==configUrl||!target.startsWith('https://'))throw error;
     // Only the configuration GET can retry over Android's default network.
     response=await request('/api/environments/config',target,{body:'{}',headers:{},signal:backup.signal,defaultConfigNetwork:true});
    }
    check();offlineStartupScope='';
    return response;
   }catch(error){
    if(!alive(key))throw Object.assign(Error('Пользователь изменился'),{code:'SESSION_CHANGED'});
    if(backup.signal.aborted||now()>=end)error=new DOMException('Истекло время проверки подключения','TimeoutError');
    if(metadataNetworkError(error)||error.name==='TimeoutError'||error.name==='TypeError'){
     offlineStartupScope=key;schedule(1500);
    }
    throw error;
   }finally{cancel(cutoff);cancel(total);startupReads.delete(stop);}
  }
  async function request(method,url,options){
   if(!READS.has(method)&&!['/api/environments/config','/api/diagnostics/events'].includes(method))throw Object.assign(Error('Транспорт чтения не поддерживает эту операцию'),{code:'NATIVE_ROUTE_REJECTED',status:400});
   activate();const key=scope();if(!key)throw Object.assign(Error('Пользователь изменился'),{code:'SESSION_CHANGED'});
   if(options.signal?.aborted)throw new DOMException('Aborted','AbortError');
   const router=root.ITUS_SERVER_ROUTE, routeGeneration=router?.generation();
   if(router)url=router.resolve(url);
   const id=root.crypto.randomUUID(),record={scope:key};active.set(id,record);
   const abort=()=>{if(active.delete(id))void plugin.cancel?.({id,reason:'REQUEST_ABORTED'}).catch(()=>{});};options.signal?.addEventListener('abort',abort,{once:true});
   let abortReject;const aborted=new Promise((_,reject)=>{abortReject=()=>reject(new DOMException('Aborted','AbortError'));options.signal?.addEventListener('abort',abortReject,{once:true});});
   try{
    const native=plugin.read({id,url,body:options.body,headers:options.headers,...(options.defaultConfigNetwork===true&&method==='/api/environments/config'?{defaultConfigNetwork:true}:{}),maxBytes:/\/(messages\/list|orders\/(list|get))$/.test(method)?4*1024*1024:16*1024*1024});
    const result=await Promise.race([native,aborted]);
    if(!alive(key))throw Object.assign(Error('Пользователь изменился'),{code:'SESSION_CHANGED'});
    if(result.id!==id)throw Object.assign(Error('Получен ответ от прежнего запроса'),{code:'NETWORK_STALE_RESPONSE'});
    if(result.network)network={...network,...result.network};
    router?.observe(new Headers(result.headers),routeGeneration);
    return new Response(result.body||null,{status:result.status,headers:result.headers});
   }catch(error){
    if(error.data?.network)network={...network,...error.data.network};
    if(error.code==='REQUEST_ABORTED')throw new DOMException('Aborted','AbortError');
    if(error.code==='ONE_C_RESPONSE_TOO_LARGE')error.status=413;
    if(/^NATIVE_/.test(error.code||''))error.status=400;
    const messages={NETWORK_DNS:'Не удалось определить адрес сервера. Восстанавливаем связь…',NETWORK_TLS:'Не удалось установить защищённое соединение',NETWORK_CHANGED:'Сеть изменилась. Восстанавливаем связь…',NETWORK_OFFLINE:'Нет доступного подключения к интернету',NETWORK_CONNECT:'Сервер недоступен через текущую сеть',NETWORK_TIMEOUT:'Сервер не ответил вовремя. Восстанавливаем связь…',NETWORK_IO:'Соединение прервано. Восстанавливаем связь…'};
    if(messages[error.code])error.message=messages[error.code];
    throw error;
   }finally{active.delete(id);options.signal?.removeEventListener('abort',abort);options.signal?.removeEventListener('abort',abortReject);}
  }
  function listen(target,event,fn){target?.addEventListener?.(event,fn);removers.push(()=>target?.removeEventListener?.(event,fn));}
  listen(root.document,'visibilitychange',()=>{if(visible()){attempt=0;blockedUntil=0;void plugin.status?.().then(update).catch(()=>{});schedule();}else{if(timer)cancel(timer);timer=null;}});
  listen(root,'online',()=>{attempt=0;blockedUntil=0;schedule();});
  void plugin.status?.().then(update).catch(()=>{});
  const listener=plugin.addListener?.('connectionChanged',update);
  return {native:true,supports:method=>READS.has(method),request,startupMetadata,snapshot:()=>({...network}),activate,
   metadata:async(url,options)=>{try{return await request('/api/environments/config',url,{...options,body:'{}',headers:{}});}catch(error){if(transient(error))schedule(1500);throw error;}},
   telemetry:(url,options)=>request('/api/diagnostics/events',url,options),
   failed(method,error){if(READS.has(method)&&transient(error)&&error?.code!=='SESSION_CHANGED')schedule(1500);},
   recovering:()=>recoveryRequired||Boolean(job),
   destroy(){destroyed=true;if(timer)cancel(timer);for(const stop of startupReads)stop();for(const remove of removers)remove();void Promise.resolve(listener).then(x=>x?.remove()).catch(()=>{});for(const id of active.keys())void plugin.cancel?.({id,reason:'REQUEST_ABORTED'}).catch(()=>{});}
  };
 }
 root.ITUS_CONNECTION={create,readRoutes:()=>[...READS]};
})(window);
