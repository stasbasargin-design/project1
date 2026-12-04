(function(root) {
  'use strict';
  const escape = v => String(v ?? '').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const labels={clients:'Клиенты',staff:'Сотрудники'};
  function safeUrl(value) {
    if (!value) return '';
    try {const u=new URL(value,document.baseURI);return u.protocol==='https:' || (u.protocol==='http:' && u.origin===location.origin) ? u.href : '';}catch{return '';}
  }
  function create(options) {
    const {api,call,user,allowed,toast,pickFile,photo,filePayload,closeSheet}=options;
    let source='clients',section='chats',selected='',query='',visible=false,epoch=0,selectionEpoch=0;
    let records={clients:[],staff:[]},contacts=[],contactsLoaded=false,loaded={},listBusy={},listError={},cache={},busy={},errors={},drafts={},sending={},counts={},attempts={},refreshPending={};
    let replies={},reactionBusy=new Set(),reactionAttempts={};
    const chatCapabilities=()=>options.chatCapabilities?.()||{};
    const capabilities=(s=source)=>s==='staff'?{...chatCapabilities(),reactions:api.reactionCodesSupported?.(chatCapabilities())===true}:{replies:false,reactions:false};
    const chatPreferences=()=>options.chatPreferences?.();
    const emojis=()=>root.ITUS_CHAT_POLICY?.emojis||['👍','❤️','😂','😮','😢','🙏','✅','👎'];
    const blobUrls=new Map();
    const mediaMemory=new Map(), mediaLoading=new Map(), restored=new Set();
    let outboxItems=[], outboxRunning=null, outboxRevision=0, outboxRerun=false;
    const outboxActive=new Map();
    const CACHE_DB='itus-max-messenger-v1', CACHE_TTL=7*24*60*60*1000, CACHE_THREADS=40, CACHE_MEDIA_BYTES=25*1024*1024;
    let openingContact=false,listRefreshTimer=null;
    const key=(s,id)=>s+':'+id;
    const selectedKey=()=>key(source,selected);
    const isVisibleThread=(s,id)=>visible&&!document.hidden&&source===s&&selected===id;
    const owner=()=>String(options.cacheOwner?.() || user()?.id || user()?.userId || '').trim();
    const endpoints=s=>s==='clients'?'/clients':'/internal-chat';
    const params=(s,id)=>s==='clients'?{topicRef:id,topicId:id}:{groupRef:id,groupId:id};
    function newMessageId(){
      if(root.crypto?.randomUUID)return root.crypto.randomUUID();
      const bytes=new Uint8Array(16);
      if(root.crypto?.getRandomValues)root.crypto.getRandomValues(bytes);
      else for(let index=0;index<bytes.length;index++)bytes[index]=Math.floor(Math.random()*256);
      bytes[6]=(bytes[6]&15)|64;bytes[8]=(bytes[8]&63)|128;
      const hex=Array.from(bytes,value=>value.toString(16).padStart(2,'0')).join('');
      return [hex.slice(0,8),hex.slice(8,12),hex.slice(12,16),hex.slice(16,20),hex.slice(20)].join('-');
    }
    let ownActionsMenu=null,messageForward=null,forwardContext=null;
    const actionsMenu=()=>options.actionsMenu?.()||(ownActionsMenu||=root.ITUS_MESSAGE_ACTIONS?.create({valid:ctx=>ctx.valid(),toast}));
    function closeActions(){gestures?.cancel();actionsMenu()?.close();messageForward?.close();forwardContext=null;}
    function actionContext(node){
      if(!visible||!selected||!permitted(source))return null;
      const message=cache[selectedKey()]?.find(item=>item.id===node.dataset.messageRef);
      if(!message)return null;
      const s=source,id=selected,generation=epoch,selection=selectionEpoch,who=owner(),scope=outboxScope();
      return {source:s,ref:id,messageRef:message.messageRef,message:{...message,attachments:(message.attachments||[]).map(file=>({...file}))},
        preview:message.text||message.attachments?.[0]?.fileName||'Сообщение',
        valid:()=>visible&&generation===epoch&&selection===selectionEpoch&&who===owner()&&scope===outboxScope()&&s===source&&id===selected&&permitted(s)};
    }
    function selectReply(ctx){
      if(!ctx?.valid()||ctx.source!=='staff')return;
      if(!ctx.message.hasServerMessageRef)return toast('1С не вернула идентификатор сообщения',true);
      if(!capabilities(ctx.source,ctx.ref).replies)return toast('Ответы пока не поддерживаются этим чатом',true);
      const m=ctx.message;replies[key(ctx.source,ctx.ref)]={messageRef:m.messageRef,author:m.author,text:m.text,fileName:m.attachments?.[0]?.fileName};
      paint();document.getElementById('msgDraft')?.focus({preventScroll:true});
    }
    function reactionMenu(ctx){
      if(!ctx?.valid()||ctx.source!=='staff')return;
      actionsMenu()?.open(ctx,emojis().map(emoji=>({id:emoji,label:emoji,run:()=>react(ctx.messageRef,emoji)})),{title:'Реакция на сообщение',emojiGrid:true});
    }
    function forwardMessage(ctx){
      if(!ctx?.valid()||!options.forwardRecipients||!options.forwardAttachment)return;
      if(!messageForward)messageForward=root.ITUS_DEFECT_FORWARDING?.create({dialogId:'messageForwardDialog',id:newMessageId,toast,
        context:()=>forwardContext,valid:context=>context.valid()&&options.forwardValid?.(context)!==false,
        topics:context=>options.forwardRecipients(context),attachment:(...args)=>options.forwardAttachment(...args),
        enqueue:(_context,items,target)=>enqueueForwardBatch(items,target)});
      if(!messageForward)return;
      const m=ctx.message,entries=[];
      if(m.text)entries.push({entryRef:ctx.messageRef+':text',type:'text',text:m.text});
      for(const file of m.attachments||[]){
        const cached=mediaMemory.get(attachmentKey(ctx.source,ctx.ref,ctx.messageRef,file));
        entries.push({entryRef:ctx.messageRef,type:/^image\//i.test(file.mimeType||'')?'photo':/^video\//i.test(file.mimeType||'')?'video':'file',file:{...file,...(cached?.blob?{contentBlob:cached.blob}:{})}});
      }
      forwardContext={...ctx,session:options.forwardSession?.()||{scope:outboxScope(),generation:epoch},title:current()?.title||'Сообщение',entries};
      messageForward.openEntries(entries.map((_,index)=>index));
    }
    async function copyText(value){
      if(!root.navigator?.clipboard?.writeText)return toast('Копирование недоступно в этом браузере',true);
      await root.navigator.clipboard.writeText(value);toast('Текст скопирован');
    }
    function openActions(ctx){
      if(!ctx?.valid())return;const caps=capabilities(ctx.source,ctx.ref),real=ctx.message.hasServerMessageRef;
      actionsMenu()?.open(ctx,[
        ...(ctx.source==='staff'?[
          {id:'reply',label:'Ответить',disabled:!real||!caps.replies,hint:!caps.replies?'Пока не поддерживается этим чатом':'',run:selectReply},
          {id:'reaction',label:'Реакция',disabled:!real||!caps.reactions||reactionBusy.has(key(ctx.source,ctx.ref)+':'+ctx.messageRef),hint:!caps.reactions?'Пока не поддерживается этим чатом':'',run:reactionMenu}
        ]:[]),
        {id:'forward',label:'Переслать в другой чат',disabled:!options.forwardRecipients||(!ctx.message.text&&!ctx.message.attachments?.length),run:forwardMessage},
        ...(ctx.message.text?[{id:'copy',label:'Копировать текст',run:()=>copyText(ctx.message.text)}]:[])
      ]);
    }
    const gestures=root.ITUS_MESSAGE_GESTURES?.create({selector:'.msg-bubble[data-message-ref]',resolve:actionContext,hold:openActions,reply:selectReply,canReply:ctx=>ctx.source==='staff'});
    function updateLastMessage(item,message,s,attachmentFallback='Вложение'){
      if(!item||!message)return;
      if(s==='clients'){
        const known=Date.parse(item.lastMessageAt),incoming=Date.parse(message.createdAt);
        // A partial or stale history response must not replace the newer
        // last-message metadata returned by the client topic list.
        if(Number.isFinite(known)&&(!Number.isFinite(incoming)||incoming<known))return;
      }
      item.lastMessage=message.text||attachmentFallback;
      item.lastMessageAt=message.createdAt||item.lastMessageAt;
      item.updatedAt=message.createdAt||item.updatedAt;
    }
    const outbox=options.outbox;
    const outboxScope=()=>String(outbox?.scope?.() || '');
    const chatThread=operation=>({source:operation.method.startsWith('/clients/')?'clients':'staff',ref:String(operation.body?.topicRef||operation.body?.topicId||operation.body?.groupRef||operation.body?.groupId||'')});
    function ensureOutboxSession(session,scope){if(session!==epoch || !owner() || scope!==outboxScope())throw Object.assign(new Error('Пользователь изменился. Файл не отправлен.'),{code:'SESSION_CHANGED'});}
    function outboxRows(items){return items.map(operation=>{
      const rejected=['invalid','failed'].includes(operation.status);
      const uncertain=['ONE_C_RESULT_UNCERTAIN','LEGACY_RESULT_UNCERTAIN','MEDIA_RECONCILIATION_REQUIRED'].includes(operation.error);
      const status=operation.status==='invalid'?'Данные отклонены — нужна проверка':operation.status==='failed'?'Отправка не подтверждена':operation.status==='sending'?'Отправляется…':'Сохранено на устройстве';
      const name=operation.body?.file?.fileName||operation.body?.text||'Сообщение';
      return `<div class="notice" data-chat-operation="${escape(operation.id)}"><strong>${escape(String(name).slice(0,90))}</strong><div data-media-progress="${escape(operation.requestId)}">${uncertain?'Нужна сверка результата в 1С':status}</div>${rejected?`<button data-action="msg-outbox-report" data-operation="${escape(operation.id)}">Отчёт</button>${uncertain?'':`<button data-action="msg-outbox-retry" data-operation="${escape(operation.id)}">${operation.status==='invalid'?'Повторить после проверки':'Повторить'}</button>`}`:''}</div>`;
    }).join('');}
    function threadOutboxHtml(){return outboxRows(outboxItems.filter(operation=>{const thread=chatThread(operation);return thread.source===source&&thread.ref===selected;}));}
    function paintOutbox(){
      if(!visible)return;
      const panel=document.querySelector('.msg-outbox');if(panel)panel.innerHTML=threadOutboxHtml();
      const counter=document.getElementById('msgOutboxCount');if(counter){counter.textContent=`В очереди: ${outboxItems.length}`;counter.hidden=!outboxItems.length;}
    }
    async function refreshOutbox(){
      if(!outbox?.list)return [];
      const session=epoch,scope=outboxScope(),revision=++outboxRevision;
      let values;
      try{values=await outbox.list();}catch(error){if(['SESSION_CHANGED','QUEUE_PAUSED'].includes(error?.code))return [];throw error;}
      if(session!==epoch||scope!==outboxScope()||revision!==outboxRevision)return [];
      outboxItems=values.filter(operation=>operation.kind==='chat'&&operation.scope===scope);
      paintOutbox();return outboxItems;
    }
    async function confirmedOutbox(operation,response){
      if(operation.scope!==outboxScope())return;
      const thread=chatThread(operation),k=key(thread.source,thread.ref),data=response?.data||response||{};
      if(data.message&&typeof data.message==='object'){
        const message=api.normalizeMessage({...data.message,direction:'outgoing',isMine:true,status:data.message.status||'sent'},Date.now());
        cache[k]=mergeMessages(cache[k],[message]);void persistThread(k);
        updateLastMessage(records[thread.source].find(item=>item.ref===thread.ref),message,thread.source);
      }
      if(isVisibleThread(thread.source,thread.ref)){
        if(busy[k])refreshPending[k]=true;
        else void loadMessages(thread.source,thread.ref,{refresh:true});
      }
      await refreshOutbox();
    }
    async function drainOutbox(){
      if(!outbox?.run)return;
      const session=epoch,scope=outboxScope();
      const running=(async()=>{
        const operations=await refreshOutbox();
        const tasks=[];
        for(const operation of operations){
          ensureOutboxSession(session,scope);
          if(!['pending','sending'].includes(operation.status))continue;
          if(outboxActive.has(operation.id)){tasks.push(outboxActive.get(operation.id));continue;}
          const task=(async()=>{
          try {const response=await outbox.run(operation.id);ensureOutboxSession(session,scope);await confirmedOutbox(operation,response);}
          catch(error){if(['SESSION_CHANGED','QUEUE_PAUSED'].includes(error?.code))return;if(!['QUEUE_BUSY','QUEUE_NOT_FOUND'].includes(error?.code)&&session===epoch)errors[key(chatThread(operation).source,chatThread(operation).ref)]=error.message;}
          if(session===epoch&&scope===outboxScope())await refreshOutbox();
          })().finally(()=>{if(outboxActive.get(operation.id)===task)outboxActive.delete(operation.id);});
          outboxActive.set(operation.id,task);tasks.push(task);
        }
        await Promise.all(tasks);
      })();
      outboxRunning=running;
      try{return await running;}finally{if(outboxRunning===running){outboxRunning=null;const again=outboxRerun;outboxRerun=false;if(again&&session===epoch&&scope===outboxScope())startOutbox();}}
    }
    function startOutbox(){void drainOutbox().catch(error=>{if(!['SESSION_CHANGED','QUEUE_PAUSED'].includes(error?.code))toast(error.message||'Не удалось открыть очередь сообщений',true);});}
    async function enqueueMediaBatch(files,target){
      if(!outbox?.prepareBatch)throw new Error('Постоянная очередь чатов недоступна');
      const s=target?.source||source,id=target?.ref||selected,session=epoch,scope=outboxScope();
      if(!id||!permitted(s))throw new Error('Чат недоступен для отправки');
      ensureOutboxSession(session,scope);
      const existing=await outbox.list();ensureOutboxSession(session,scope);
      const reply=replyRef(s,id,target);
      const definitions=[];
      // Keep the complete selection and its IDs independent of the picker DOM.
      for(const item of files){
        const clientMessageId=String(item.uploadId||newMessageId()),operationId=`${scope}:chat:${clientMessageId}`;
        const saved=existing.find(operation=>operation.id===operationId);
        if(saved){
          if(saved.documentKey!==`chat:${s}:${id}`||saved.method!==endpoints(s)+'/files/send')throw new Error('Сохранённое вложение относится к другой переписке');
          if(['invalid','failed'].includes(saved.status))throw new Error('Вложение уже в очереди с ошибкой. Откройте «В очереди» и проверьте отчёт перед повтором.');
          definitions.push(saved);continue;
        }
        const payload=await filePayload(item.file,item.kind);ensureOutboxSession(session,scope);
        definitions.push({id:operationId,scope,kind:'chat',documentKey:`chat:${s}:${id}`,method:endpoints(s)+'/files/send',requestId:newMessageId(),body:{...params(s,id),clientMessageId,file:payload,kind:item.kind,...(reply?{replyToMessageRef:reply}:{})}});
      }
      ensureOutboxSession(session,scope);
      const operations=await outbox.prepareBatch(definitions);ensureOutboxSession(session,scope);
      clearReply(s,id,reply);await refreshOutbox();startOutbox();return operations;
    }
    async function enqueueForwardBatch(items,target){
      if(!outbox?.prepareBatch)throw new Error('Постоянная очередь чатов недоступна');
      const s=target?.source||'clients',id=String(target?.ref||''),session=epoch,scope=outboxScope();
      if(!id||!['clients','staff'].includes(s)||!permitted(s)||!Array.isArray(items)||!items.length)throw new Error('Нет доступа к выбранному чату');
      ensureOutboxSession(session,scope);
      const seen=new Set(),definitions=items.map(item=>{
        const clientMessageId=String(item.clientMessageId||''),requestId=String(item.requestId||'');
        if(!clientMessageId||!requestId||seen.has(clientMessageId)||!['text','photo','video','file'].includes(item.kind))throw new Error('Некорректный пакет пересылки');
        seen.add(clientMessageId);
        if(item.kind==='text'&&!String(item.text||'').trim()||item.kind!=='text'&&!item.file)throw new Error('Пустая запись для пересылки');
        const file=item.kind!=='text';
        return {id:`${scope}:chat:${clientMessageId}`,scope,kind:'chat',documentKey:`chat:${s}:${id}`,method:endpoints(s)+(file?'/files/send':'/messages/send'),requestId,
          body:{...params(s,id),clientMessageId,...(file?{kind:item.kind,file:item.file}:{text:String(item.text)})}};
      });
      const operations=await outbox.prepareBatch(definitions);ensureOutboxSession(session,scope);
      await refreshOutbox();startOutbox();return operations;
    }
    function sortedMessages(messages){return messages.map((message,index)=>({message,index})).sort((a,b)=>{
      const at=Date.parse(a.message.createdAt),bt=Date.parse(b.message.createdAt);
      if(Number.isFinite(at)&&Number.isFinite(bt)&&at!==bt)return at-bt;
      if(Number.isFinite(at)!==Number.isFinite(bt))return Number.isFinite(at)?-1:1;
      return a.index-b.index;
    }).map(item=>item.message);}
    function attempt(s,id,signature){const k=key(s,id),existing=attempts[k];if(existing?.signature===signature)return existing.id;const idempotencyId=newMessageId();attempts[k]={signature,id:idempotencyId};return idempotencyId;}
    function finishAttempt(s,id,signature){const k=key(s,id);if(attempts[k]?.signature===signature)delete attempts[k];}
    function permitted(s){return allowed().includes(s);}
    function revokeMedia(){for(const url of blobUrls.values())URL.revokeObjectURL(url);blobUrls.clear();}
    function db(){
      if(!root.indexedDB || !owner())return Promise.resolve(null);
      return new Promise(resolve=>{const request=root.indexedDB.open(CACHE_DB,1);request.onupgradeneeded=()=>{const database=request.result;if(!database.objectStoreNames.contains('threads'))database.createObjectStore('threads',{keyPath:'key'});if(!database.objectStoreNames.contains('media'))database.createObjectStore('media',{keyPath:'key'});};request.onsuccess=()=>resolve(request.result);request.onerror=()=>resolve(null);});
    }
    async function readStore(store,keyValue){const database=await db();if(!database)return null;return new Promise(resolve=>{const request=database.transaction(store,'readonly').objectStore(store).get(keyValue);request.onsuccess=()=>resolve(request.result||null);request.onerror=()=>resolve(null);});}
    async function allStore(store){const database=await db();if(!database)return [];return new Promise(resolve=>{const request=database.transaction(store,'readonly').objectStore(store).getAll();request.onsuccess=()=>resolve(request.result||[]);request.onerror=()=>resolve([]);});}
    async function writeStore(store,value){const database=await db();if(!database)return;await new Promise(resolve=>{const request=database.transaction(store,'readwrite').objectStore(store).put(value);request.onsuccess=request.onerror=()=>resolve();});}
    async function deleteStore(store,keyValue){const database=await db();if(!database)return;await new Promise(resolve=>{const request=database.transaction(store,'readwrite').objectStore(store).delete(keyValue);request.onsuccess=request.onerror=()=>resolve();});}
    function persistentKey(type,value){return `${owner()}:${type}:${value}`;}
    function cleanFile(file){const {downloadUrl,previewUrl,contentBase64,...safe}=file||{};return safe;}
    function cleanMessage(message){return {...message,attachments:(message.attachments||[]).map(cleanFile)};}
    async function trimPersistentCache(){const now=Date.now(),who=owner();const threads=(await allStore('threads')).filter(item=>item.owner===who).sort((a,b)=>b.updatedAt-a.updatedAt);for(const item of threads.slice(CACHE_THREADS))await deleteStore('threads',item.key);for(const item of threads.filter(item=>now-item.updatedAt>CACHE_TTL))await deleteStore('threads',item.key);let total=0;const media=(await allStore('media')).filter(item=>item.owner===who).sort((a,b)=>b.updatedAt-a.updatedAt);for(const item of media){if(now-item.updatedAt>CACHE_TTL || total+item.size>CACHE_MEDIA_BYTES)await deleteStore('media',item.key);else total+=item.size;}}
    async function clearPersistentCache(){const who=owner();if(!who)return;for(const store of ['threads','media'])for(const item of await allStore(store))if(item.owner===who)await deleteStore(store,item.key);}
    async function persistThread(k){if(!owner()||!cache[k])return;await writeStore('threads',{key:persistentKey('thread',k),owner:owner(),thread:k,updatedAt:Date.now(),messages:cache[k].slice(-200).map(cleanMessage)});void trimPersistentCache();}
    async function restoreThread(k){if(restored.has(k)||!owner())return;const generation=epoch;restored.add(k);const item=await readStore('threads',persistentKey('thread',k));if(generation===epoch&&item?.owner===owner()&&Date.now()-item.updatedAt<CACHE_TTL&&Array.isArray(item.messages)){cache[k]=sortedMessages(item.messages);}}
    function messageIdentity(message,index){return String(message.id || message.messageRef || `${message.createdAt||''}:${message.author||''}:${message.text||''}:${index}`);}
    function mergeMessages(previous,incoming){const merged=new Map();[...(previous||[]),...(incoming||[])].forEach((message,index)=>{const id=messageIdentity(message,index),old=merged.get(id);const next=old?{...old,...message,attachments:(message.attachments?.length?message.attachments:old.attachments)||[]}:message;if(old?.authorKnown&&!message.authorKnown){next.author=old.author;next.authorKnown=true;}merged.set(id,next);});return sortedMessages([...merged.values()]);}
    function attachmentKey(s,id,messageRef,file){return file?.fileRef&&messageRef?persistentKey('media',`${s}:${id}:${messageRef}:${file.fileRef}`):'';}
    function current(){return records[source].find(x=>x.ref===selected);}
    function initials(name){return String(name || '?').split(/\s+/).slice(0,2).map(s=>s[0]||'').join('').toUpperCase();}
    function time(value){if(!value)return '';const d=new Date(value);return Number.isFinite(+d)?new Intl.DateTimeFormat('ru-RU',{hour:'2-digit',minute:'2-digit',...(root.ITUS_CONFIG?.DISPLAY_TIME_ZONE?{timeZone:root.ITUS_CONFIG.DISPLAY_TIME_ZONE}:{})}).format(d):'';}
    function day(value){if(!value)return '';return root.ITUS_FEATURES.dateTime(value).split(',')[0];}
    function resize(){
      if(!visible)return;
      const shell=document.querySelector('.phone');if(!shell)return;
      const viewport=root.visualViewport;
      const height=Math.max(0,Number(viewport?.height || root.innerHeight));
      // Keep the complete shell above the keyboard; flex layout allocates the remaining history height.
      shell.style.setProperty('--messenger-viewport-height',height+'px');
      shell.style.setProperty('--messenger-viewport-top',Math.max(0,Number(viewport?.offsetTop || 0))+'px');
      shell.classList?.toggle('messenger-compact',height<560);
      resizeDraft();
    }
    function resizeDraft(){
      const input=document.getElementById('msgDraft');
      if(!input?.style||!root.getComputedStyle)return;
      const history=document.querySelector('.msg-history'),top=history?.scrollTop||0;
      const atBottom=!history||history.scrollHeight-top-history.clientHeight<80;
      const style=root.getComputedStyle(input),number=value=>parseFloat(value)||0;
      const line=number(style.lineHeight)||number(style.fontSize)*1.4;
      const padding=number(style.paddingTop)+number(style.paddingBottom),border=number(style.borderTopWidth)+number(style.borderBottomWidth);
      const minimum=Math.max(44,line+padding+border);
      const maximum=Math.max(minimum,Math.min(line*6+padding+border,Math.max(0,Number(root.visualViewport?.height||root.innerHeight))*.33));
      input.style.maxHeight=maximum+'px';input.style.height='auto';input.style.overflowY='hidden';
      input.style.height=Math.max(minimum,Math.min(maximum,input.scrollHeight+border))+'px';
      input.style.overflowY=input.scrollHeight>input.clientHeight+1?'auto':'hidden';
      if(history)history.scrollTop=atBottom?history.scrollHeight:top;
    }
    root.addEventListener('resize',resize);root.addEventListener('orientationchange',resize);root.visualViewport?.addEventListener('resize',resize);root.visualViewport?.addEventListener('scroll',resize);
    function listHtml(){
      const q=query.toLocaleLowerCase('ru-RU');
      let items=(section==='contacts'&&source==='staff'?contacts:records[source]).filter(x=>[x.title,x.subtitle,x.lastMessage].join(' ').toLocaleLowerCase('ru-RU').includes(q));
      items=root.ITUS_CHAT_POLICY&&section!=='contacts'?root.ITUS_CHAT_POLICY.sortTopics(items,source):[...items].sort(section==='contacts'?(a,b)=>a.title.localeCompare(b.title,'ru'):(a,b)=>Number(Boolean(b.common))-Number(Boolean(a.common)) || Number(Boolean(b.shiftGroup))-Number(Boolean(a.shiftGroup)) || (Date.parse(b.updatedAt)||0)-(Date.parse(a.updatedAt)||0));
      if(listError[source])return `<div class="msg-empty">${escape(listError[source])}<button data-action="msg-refresh">Повторить</button></div>`;
      if(!items.length)return `<div class="msg-empty">${listBusy[source]||listBusy.contacts?'Загрузка…':q?'Ничего не найдено':section==='contacts'&&source==='staff'?'Нет доступных авторизованных сотрудников':'Нет доступных переписок'}</div>`;
      return items.map(item=>`<button class="msg-thread ${item.ref===selected?'selected':''} ${item.common?'common':''}" data-action="msg-open" data-ref="${escape(item.ref)}"><span class="msg-avatar">${escape(initials(item.title))}</span><span class="msg-thread-body"><span class="msg-thread-top"><strong>${escape(item.title)}${chatPreferences()?.status(source,item.ref).muted?'<span aria-label="Уведомления отключены"> 🔕</span>':''}${item.common?'<span class="msg-common-badge">Общий чат</span>':''}</strong><time>${escape(time(source==='clients'?item.lastMessageAt:item.lastMessageAt||item.createdAt||item.updatedAt))}</time></span><span class="msg-thread-bottom"><span>${escape(section==='contacts'?(item.subtitle||'Открыть переписку'):(item.lastMessage||item.subtitle||'Нет сообщений'))}</span>${item.unread>0?`<b class="msg-count">${item.unread}</b>`:''}</span></span></button>`).join('');
    }
    function fileHtml(file,mi,fi){
      const mime=file.mimeType||'',video=/^video\//.test(mime),image=/^image\//.test(mime);
      const bytes=Number(file.sizeBytes)||0;
      const preview=safeUrl(file.previewUrl);
      const thumbnail=image&&preview?`<img src="${escape(preview)}" alt="${escape(file.fileName)}" loading="lazy">`:'';
      const extension=(String(file.fileName||'').match(/(\.[a-z0-9]{1,10})$/i)||['',''])[1];
      const indices=`data-mi="${mi}" data-fi="${fi}"`;
      const previewButton=image||video?`<button data-action="msg-media" ${indices}>${video?'Смотреть видео':'Открыть фото'}</button>`:'';
      return `<div class="msg-file ${image?'is-image':''}"><div id="msg-media-${mi}-${fi}" class="msg-media">${thumbnail}</div><span>${escape(file.fileName)}</span><small>${extension?escape(extension.slice(1).toUpperCase())+' · ':''}${bytes? (bytes/1024/1024).toFixed(1)+' МБ':''}</small>${previewButton}<button data-action="msg-download" ${indices} aria-label="Скачать ${escape(file.fileName)}">Скачать</button></div>`;
    }
    function pollHtml(message){
      if(!message.poll?.question)return '';
      const selected=message.poll.selected;
      return `<div class="msg-poll"><strong>${escape(message.poll.question)}</strong>${(message.poll.options||[]).map(option=>`<button data-action="msg-poll-vote" data-value="${escape(option.value||option.label)}" ${selected?'disabled':''}>${escape(option.label)}${selected===String(option.value||option.label)?' ✓':''}</button>`).join('')}</div>`;
    }
    function replyDraftHtml(){const value=replies[selectedKey()];return value?`<span><b>Ответ: ${escape(value.author)}</b><span>${escape(value.text||value.fileName||'Вложение')}</span></span><button data-action="msg-reply-cancel" aria-label="Отменить ответ">×</button>`:'';}
    function replyHtml(message){
      if(source!=='staff'||!message.replyToMessageRef)return '';
      const original=message.replyTo||cache[selectedKey()]?.find(x=>x.messageRef===message.replyToMessageRef);
      return `<button class="msg-quote" data-action="msg-jump-reply" data-ref="${escape(message.replyToMessageRef)}"><b>${escape(original?.author||'Ответ на сообщение')}</b><span>${escape(original?.text||original?.fileName||'Исходное сообщение недоступно')}</span></button>`;
    }
    function messageActions(message){
      if(source!=='staff')return '';
      const summary=(message.reactions||[]).map(x=>`<span class="msg-reaction-count">${escape(x.emoji)} ${Number(x.count)}</span>`).join('');
      return summary?`<div class="msg-message-actions">${summary}</div>`:'';
    }
    function replyRef(s,id,target){
      const value=target&&Object.prototype.hasOwnProperty.call(target,'replyToMessageRef')?target.replyToMessageRef:replies[key(s,id)]?.messageRef;
      if(!value)return '';
      if(capabilities(s,id).replies!==true)throw Error('Ответы пока недоступны для этого чата');
      return String(value);
    }
    function clearReply(s,id,ref){if(ref&&replies[key(s,id)]?.messageRef===ref)delete replies[key(s,id)];}
    function paintPreferences(){
      if(!visible)return;const list=document.querySelector('.msg-thread-list');if(list)list.innerHTML=listHtml();
      const button=document.querySelector('[data-action="msg-chat-settings"]');if(button){const value=chatPreferences()?.status(source,selected);button.textContent=value?.pending?'◷':value?.muted?'🔕':'🔔';button.setAttribute('aria-label',value?.pending?'Настройка ожидает подтверждения Timeweb':'Уведомления этого чата');}
    }
    async function react(ref,emoji){
      if(!capabilities().reactions||!emojis().includes(emoji))return;
      const s=source,id=selected,k=key(s,id),message=cache[k]?.find(x=>x.messageRef===ref&&x.hasServerMessageRef),lock=k+':'+ref;
      if(!message||reactionBusy.has(lock))return;
      const desired=message.myReaction===emoji?'':emoji,emojiCode=desired?api.reactionCode(desired):'',signature=lock+':'+emojiCode;
      if(desired&&!emojiCode)return;
      const requestId=reactionAttempts[signature]||(reactionAttempts[signature]=newMessageId()),generation=epoch;
      reactionBusy.add(lock);paintHistory();
      try{
        const response=await call(endpoints(s)+'/messages/react',{...params(s,id),messageRef:ref,emojiCode,requestId},{silent:true,requestId});
        if(generation!==epoch)return;
        const data=response.data||response;
        if(!api.reactionResponseValid(data,ref,emojiCode))throw Error('1С не подтвердила реакцию в формате code-v1');
        const normalized=api.normalizeMessage({...message,reactions:data.reactions,myReactionCode:data.myReactionCode});
        const currentMessage=cache[k]?.find(x=>x.messageRef===ref);
        if(currentMessage){currentMessage.reactions=normalized.reactions;currentMessage.myReaction=normalized.myReaction;}
        delete reactionAttempts[signature];if(busy[k])refreshPending[k]=true;void persistThread(k);toast(desired?'Реакция сохранена':'Реакция снята');
      }catch(error){if(generation===epoch)toast(error.message,true);}
      finally{if(generation===epoch){reactionBusy.delete(lock);if(isVisibleThread(s,id))paintHistory();}}
    }
    function historyHtml(){
      const k=selectedKey(),messages=cache[k]||[];
      const n=counts[k]||50,start=Math.max(0,messages.length-n);let previous='';
      let html=start?'<button class="msg-older" data-action="msg-older">Показать предыдущие сообщения</button>':'';
      html+=messages.slice(start).map((m,idx)=>{
        const date=day(m.createdAt),separator=date&&date!==previous?`<div class="msg-date">${escape(date)}</div>`:'';previous=date;
        // The history belongs to a conversation, not to the viewer.  Never
        // derive an author from the logged-in reader or from local state.
        const author=m.author || 'Отправитель не указан';
        const knownStatus={sent:'Отправлено',delivered:'Получено',read:'Прочитано',received:'Получено',отправлено:'Отправлено',получено:'Получено',прочитано:'Прочитано'}[m.status]||'';
        return `${separator}<article class="msg-bubble ${m.side}" data-message-ref="${escape(m.id)}" tabindex="0" aria-keyshortcuts="Shift+F10"><div class="msg-bubble-head"><div class="msg-author">${escape(author)}</div><button type="button" class="msg-message-menu" data-action="msg-message-menu" data-ref="${escape(m.id)}" aria-label="Действия с сообщением">⋯</button></div>${replyHtml(m)}${m.text?`<div class="msg-text">${escape(m.text)}</div>`:''}${pollHtml(m)}${(m.attachments||[]).map((f,fi)=>fileHtml(f,start+idx,fi)).join('')}<div class="msg-time">${escape(time(m.createdAt))}${knownStatus?' · '+knownStatus:''}</div>${messageActions(m)}</article>`;
      }).join('');
      return html || `<div class="msg-empty">${busy[k]?'Загрузка сообщений…':'Сообщений пока нет'}</div>`;
    }
    function orderContextHtml(item){
      if(source!=='clients'||!item.orderNumber&&!item.vehiclePlate)return '';
      return `<div class="msg-order-context"><span aria-hidden="true">▤</span><span>${item.orderNumber?'ЗН '+escape(item.orderNumber):'Автомобиль'}${item.vehiclePlate?' · '+escape(item.vehiclePlate):''}</span></div>`;
    }
    function conversationHtml(){
      const item=current(),k=selectedKey();
      if(!item)return '<div class="msg-placeholder"><span>I-MAX</span><h2>Выберите переписку</h2><p>Клиенты и сотрудники в одном разделе</p></div>';
      const uploadState=sending[k]==='upload';
      const preference=chatPreferences()?.status(source,selected);
      return `<header class="msg-conversation-head"><button class="msg-back" data-action="msg-back" aria-label="Назад к чатам">←</button><span class="msg-avatar">${escape(initials(item.title))}</span><div><strong>${escape(item.title)}</strong><small>${escape(item.subtitle||labels[source])}</small></div>${preference?`<button data-action="msg-chat-settings" aria-label="Уведомления этого чата">${preference.pending?'◷':preference.muted?'🔕':'🔔'}</button>`:''}<button data-action="msg-refresh-messages" aria-label="Обновить сообщения" aria-busy="${Boolean(busy[k])}" class="${busy[k]?'is-pending':''}" ${busy[k]?'disabled':''}>↻</button></header>${orderContextHtml(item)}${errors[k]?`<div class="msg-error" role="alert">${escape(errors[k])}</div>`:''}<div class="msg-outbox" aria-live="polite">${threadOutboxHtml()}</div><div class="msg-history" role="log" aria-label="История переписки">${historyHtml()}</div>${uploadState?'<div class="msg-uploading" role="status"><span class="spinner"></span>Загрузка вложения в 1С…</div>':''}<div class="msg-reply-draft">${replyDraftHtml()}</div><div class="msg-compose"><button data-action="msg-attach" aria-label="Прикрепить файл">＋</button>${source==='clients'?'<button class="msg-poll-button" data-action="msg-poll" aria-label="Создать опрос">☑</button>':''}<textarea id="msgDraft" rows="1" aria-label="Сообщение" placeholder="Сообщение">${escape(drafts[k]||'')}</textarea><button class="msg-send" data-action="msg-send" ${sending[k]?'disabled':''} aria-label="Отправить сообщение">${sending[k]?'…':'➤'}</button></div>`;
    }
    function paint({bottom=false}={}){
      if(!visible)return;
      document.body.classList.toggle('messenger-conversation',Boolean(selected));
      const app=document.getElementById('app');if(!app)return;
      const old=app.querySelector('.msg-history'),oldTop=old?.scrollTop||0;
      const nearBottom=!old || old.scrollHeight-old.scrollTop-old.clientHeight<80;
      app.innerHTML=`<div class="messenger ${selected?'has-conversation':''}"><aside class="msg-sidebar"><div class="msg-sidebar-head"><h2>Чаты</h2><button id="msgOutboxCount" data-action="msg-outbox-show" aria-label="Сохранённые неотправленные сообщения" ${outboxItems.length?'':'hidden'}>В очереди: ${outboxItems.length}</button><button data-action="msg-settings" aria-label="Настройки уведомлений">⚙</button><button data-action="msg-refresh" aria-label="Обновить список">↻</button></div><div class="msg-filters">${allowed().map(s=>`<button class="${source===s?'active':''}" data-action="msg-source" data-source="${s}">${labels[s]}</button>`).join('')}</div>${source==='staff'?'<button class="msg-new-chat" data-action="msg-new-chat">＋ Новый чат с сотрудником</button>':''}<div class="msg-sections"><button class="${section==='chats'?'active':''}" data-action="msg-section" data-section="chats">Переписки</button><button class="${section==='contacts'?'active':''}" data-action="msg-section" data-section="contacts">Контакты</button></div><input id="msgSearch" type="search" placeholder="Поиск" aria-label="Поиск чатов и контактов" value="${escape(query)}">${section==='contacts'?'<p class="msg-contact-note">Выберите сотрудника, который авторизовался в приложении</p>':''}<div class="msg-thread-list">${listHtml()}</div></aside><section class="msg-conversation">${conversationHtml()}</section></div>`;
      const history=app.querySelector('.msg-history');if(history)history.scrollTop=bottom||nearBottom?history.scrollHeight:oldTop;
      resize();
    }
    function paintHistory({bottom=false}={}){
      const history=document.querySelector('.msg-history');if(!history)return false;
      const refresh=document.querySelector('[data-action="msg-refresh-messages"]'),loading=Boolean(busy[selectedKey()]);
      if(refresh){refresh.disabled=loading;refresh.setAttribute('aria-busy',String(loading));refresh.classList.toggle('is-pending',loading);}
      const oldTop=history.scrollTop,nearBottom=history.scrollHeight-history.scrollTop-history.clientHeight<80;
      history.innerHTML=historyHtml();history.scrollTop=bottom||nearBottom?history.scrollHeight:oldTop;return true;
    }
    async function loadList(s=source,{recovery=false}={}){
      if(!permitted(s)||listBusy[s])return;const generation=epoch;listBusy[s]=true;listError[s]='';paint();
      try{
        const response=await call(endpoints(s)+(s==='clients'?'/topics/list':'/groups/list'),s==='clients'?{status:'active'}:{},{silent:true});
        if(epoch!==generation)return;
        records[s]=api.extractItems(response,s==='clients'?['topics']:['groups']).map((raw,i)=>({...api.normalizeTopic(raw,i),shiftGroup:s==='staff'&&String(raw.title||raw.name||'').trim().toLocaleLowerCase('ru-RU')==='передача смены',updatedAt:raw.updatedAt||raw.lastMessage?.createdAt||raw.lastMessageAt||''}));
        if(s==='staff'&&!records.staff.some(x=>x.shiftGroup))listError.staff='1С не вернула обязательную группу «Передача смены»';
        loaded[s]=true;
        if(source===s&&selected&&!records[s].some(x=>x.ref===selected))selected='';
      }catch(e){if(epoch===generation)listError[s]=s==='staff'&&e.status===404?'В 1С не настроен метод сотрудников и группы чата: /internal-chat/groups/list.':e.message;if(recovery)throw e;}
      finally{if(epoch===generation){listBusy[s]=false;paint();}}
    }
    async function loadContacts(){
      if(contactsLoaded||listBusy.contacts)return;
      const generation=epoch;listBusy.contacts=true;listError.staff='';paint();
      try{
        const response=await call('/internal-chat/contacts/list',{}, {silent:true});
        if(epoch!==generation)return;
        contacts=api.extractItems(response,['contacts','employees']).filter(x=>x.authorized===true || x.isAuthorized===true).map((raw,i)=>({...api.normalizeTopic(raw,i),employeeRef:String(raw.employeeRef||raw.userRef||raw.id||''),conversationRef:String(raw.conversationRef||raw.groupRef||'')}));
        contactsLoaded=true;
      }catch(e){if(epoch===generation)listError.staff=e.status===404?'В 1С не настроен метод авторизованных сотрудников: /internal-chat/contacts/list.':e.message;}
      finally{if(epoch===generation){listBusy.contacts=false;paint();}}
    }
    async function markRead(s,id,messages){
      const refs=messages.filter(m=>m.side==='theirs' && m.id).map(m=>m.id);
      const item=records[s].find(x=>x.ref===id);
      if(!item || (!item.unread && !refs.length))return;
      const generation = epoch;
      const previousUnread = Number(item.unread) || 0;
      const response = await call(endpoints(s)+'/messages/read',{...params(s,id),messageRefs:refs},{silent:true});
      if (generation !== epoch) return;
      const data = response.data || response;
      const remainingUnread = Number.isFinite(data.unreadCount) && data.unreadCount >= 0 ? data.unreadCount : 0;
      item.unread = remainingUnread;
      options.onRead?.({source:s,ref:id,previousUnread,remainingUnread,totalUnread:data.unreadMessagesCount});
    }
    async function loadMessages(s,id,{refresh=false,recovery=false}={}){
      const k=key(s,id);if(!permitted(s))return;
      if(busy[k]){if(isVisibleThread(s,id))refreshPending[k]=true;return;}
      const generation=epoch,threadSelectionEpoch=selectionEpoch;busy[k]=true;
      await restoreThread(k);
      if(epoch!==generation||selectionEpoch!==threadSelectionEpoch||!isVisibleThread(s,id)){busy[k]=false;delete refreshPending[k];return;}
      if(!refresh&&cache[k]){
        try{if(visible && !document.hidden && records[s].find(x=>x.ref===id)?.unread)await markRead(s,id,cache[k]);errors[k]='';}
        catch(e){errors[k]=e.message;}
        finally{busy[k]=false;}
        paint({bottom:true});return;
      }
      errors[k]='';paint();
      try{
        const response=await call(endpoints(s)+'/messages/list',{...params(s,id),includeAttachmentContent:false},{silent:true});
        if(epoch!==generation||selectionEpoch!==threadSelectionEpoch||!isVisibleThread(s,id))return;
        // Current 1C contract has no cursor/afterMessageRef. Merge the light list
        // by stable message id, preserving already cached attachment metadata.
        cache[k]=mergeMessages(cache[k],api.extractItems(response,['messages']).map(api.normalizeMessage));
        void persistThread(k);
        const data=response.data||response;
        const item=records[s].find(x=>x.ref===id);
        if(item){
          const last=cache[k].at(-1);if(last)updateLastMessage(item,last,s,last.attachments.length?'Вложение':'');
          if(Number.isFinite(data.unreadCount))item.unread=data.unreadCount;
        }
        if(!recovery&&visible && !document.hidden && source===s&&selected===id)await markRead(s,id,cache[k]);
      }catch(e){if(epoch===generation&&selectionEpoch===threadSelectionEpoch&&isVisibleThread(s,id))errors[k]=e.message;if(recovery)throw e;}
      finally{
        busy[k]=false;
        if(epoch===generation&&selectionEpoch===threadSelectionEpoch&&isVisibleThread(s,id)&&!paintHistory({bottom:true}))paint();
        const refreshAgain=refreshPending[k];delete refreshPending[k];
        if(refreshAgain&&isVisibleThread(s,id))void loadMessages(s,id,{refresh:true,recovery});
      }
    }
    async function open(id){
      if(source==='staff'&&section==='contacts'){
        const contact=contacts.find(x=>x.ref===id);if(!contact || openingContact)return;
        const generation=epoch;openingContact=true;
        try{
          const result=contact.conversationRef?null:await call('/internal-chat/direct/open',{employeeRef:contact.employeeRef},{silent:true});
          if(generation!==epoch)return;
          const ref=contact.conversationRef||String(result?.data?.groupRef||result?.groupRef||'');
          if(!ref)throw new Error('1С не вернула идентификатор личной переписки');
          contact.conversationRef=ref;
          if(!records.staff.some(x=>x.ref===ref))records.staff.push({...contact,ref});
          id=ref;section='chats';
        }catch(e){errors[key(source,id)]=e.message;toast(e.message,true);return;}
        finally{openingContact=false;}
      }
      closeActions();selectionEpoch++;selected=id;if(!current()){selected='';return paint();}paint({bottom:true});
      // A cached thread is rendered immediately, but switching to a conversation
      // must also fetch its current light-weight history.  Attachments stay lazy
      // and cached: this request explicitly does not include file content.
      await loadMessages(source,id,{refresh:true});
    }
    async function send(file,kind,target){
      const s=target?.source||source,id=target?.ref||selected,k=key(s,id);
      const text=drafts[k]?.trim()||'';
      if(!id||!permitted(s)||(!file&&!text)||sending[k]){
        if(file)throw Object.assign(new Error('Чат недоступен или другая отправка ещё сохраняется'),{code:'CHAT_NOT_READY'});
        return;
      }
      const reply=replyRef(s,id,target);
      const signature=(file?`file:${kind||''}:${file.name||''}:${file.size||0}:${file.lastModified||0}`:`text:${text}`)+'|reply:'+reply;
      const clientMessageId=attempt(s,id,signature);
      const generation=epoch,original=drafts[k];sending[k]=file?'upload':true;errors[k]='';paint();
      try{
        if(outbox?.prepareBatch){
          const scope=outboxScope();ensureOutboxSession(generation,scope);
          if(file)await enqueueMediaBatch([{file,kind,uploadId:target?.uploadId||clientMessageId}],{source:s,ref:id});
          else {
            await outbox.prepareBatch([{id:`${scope}:chat:${clientMessageId}`,scope,kind:'chat',documentKey:`chat:${s}:${id}`,method:endpoints(s)+'/messages/send',requestId:newMessageId(),body:{...params(s,id),clientMessageId,text,...(reply?{replyToMessageRef:reply}:{})}}]);
            ensureOutboxSession(generation,scope);
            if(drafts[k]===original)drafts[k]='';
            await refreshOutbox();startOutbox();
          }
          ensureOutboxSession(generation,scope);
          clearReply(s,id,reply);finishAttempt(s,id,signature);toast('Сохранено на устройстве. Отправка продолжится в фоне');
          return {queued:true};
        }
        const payload={...params(s,id),clientMessageId,...(reply?{replyToMessageRef:reply}:{})};
        if(file){payload.file=await filePayload(file,kind);payload.kind=kind;}else payload.text=text;
        if(generation!==epoch)throw Object.assign(new Error('Пользователь изменился'),{code:'SESSION_CHANGED'});
        const response=await call(endpoints(s)+(file?'/files/send':'/messages/send'),payload,{silent:true});
        if(generation!==epoch)throw Object.assign(new Error('Пользователь изменился'),{code:'SESSION_CHANGED'});
      if(!file&&drafts[k]===original)drafts[k]='';
        const data=response.data||response;
        if(data.message&&typeof data.message==='object'){
          // A confirmed server response may not borrow the viewer's name.
          // If 1C did not return authorName/senderName/from, keep it neutral
          // and refresh the light history where 1C supplies the real author.
          const message=api.normalizeMessage({...data.message,direction:'outgoing',isMine:true,status:data.message.status||'sent'},Date.now());
          cache[k]=mergeMessages((cache[k]||[]).filter(x=>x.id!==message.id),[message]);void persistThread(k);
          updateLastMessage(records[s].find(x=>x.ref===id),message,s);
          if(!message.authorKnown)await loadMessages(s,id,{refresh:true});
        }else await loadMessages(s,id,{refresh:true});
        clearReply(s,id,reply);finishAttempt(s,id,signature);toast('Отправлено');
        return {sent:true};
      }catch(e){if(generation===epoch){errors[k]=e.message;toast(e.message,true);}if(file)throw e;}
      finally{if(generation===epoch){sending[k]=false;paint({bottom:true});}}
    }
    async function legacyMedia(mi,fi){
      const message=cache[selectedKey()]?.[mi];let file=message?.attachments?.[fi];if(!file)return;
      const slot=document.getElementById(`msg-media-${mi}-${fi}`);if(!slot)return;
      let url=safeUrl(file.downloadUrl);const mime=file.mimeType||'application/octet-stream';
      if(!url&&!file.contentBase64&&file.fileRef&&message?.hasServerMessageRef){
        try{
          const response=await call(endpoints(source)+'/messages/list',{...params(source,selected),includeAttachmentContent:true,messageRef:message.messageRef,attachmentRef:file.fileRef},{silent:true});
          const fresh=sortedMessages(api.extractItems(response,['messages']).map(api.normalizeMessage));
          if(fresh.length){cache[selectedKey()]=fresh;file=cache[selectedKey()]?.[mi]?.attachments?.[fi]||file;url=safeUrl(file.downloadUrl);}
        }catch(e){return toast('Не удалось загрузить вложение: '+e.message,true);}
      }
      if(!url&&file.fileRef&&!message?.hasServerMessageRef)return toast('1С не передала идентификатор сообщения для вложения',true);
      if(!url&&file.contentBase64){
        const k=selectedKey()+':'+mi+':'+fi;url=blobUrls.get(k);
        if(!url){try{const raw=atob(file.contentBase64.replace(/^data:[^,]*,/,''));const bytes=Uint8Array.from(raw,c=>c.charCodeAt(0));url=URL.createObjectURL(new Blob([bytes],{type:mime}));blobUrls.set(k,url);}catch{return toast('Не удалось прочитать вложение',true);}}
      }
      if(!url)return toast('1С не передала ссылку или содержимое файла',true);
      if(/^video\//.test(mime)){const v=document.createElement('video');v.controls=true;v.playsInline=true;v.preload='none';v.src=url;slot.replaceChildren(v);v.play()?.catch(()=>{});}
      else if(/^image\//.test(mime)){const img=document.createElement('img');img.src=url;img.alt=file.fileName;slot.replaceChildren(img);}
      else{const a=document.createElement('a');a.href=url;a.target='_blank';a.rel='noopener';a.download=file.fileName;a.click();}
    }
    async function media(mi,fi,{skipLink=false,download=false}={}){
      const s=source,id=selected,generation=epoch,selection=selectionEpoch,who=owner();
      const active=()=>generation===epoch&&selection===selectionEpoch&&who===owner()&&isVisibleThread(s,id);
      const sameOwner=()=>generation===epoch&&who===owner();
      const thread=key(s,id),message=cache[thread]?.[mi];let file=message?.attachments?.[fi];if(!file)return;
      const slot=document.getElementById(`msg-media-${mi}-${fi}`);if(!slot)return;
      const mime=file.mimeType||'application/octet-stream',stableKey=attachmentKey(s,id,message?.messageRef,file);
      const save=record=>root.ITUS_ATTACHMENT_SAVE.save({fileName:file.fileName,mimeType:mime,...record},active);
      const preferTicket=download&&file.fileRef&&message.hasServerMessageRef&&file.sizeBytes>10*1024*1024;
      if(download&&!preferTicket&&(file.contentBase64||file.contentBlob))return save({base64:file.contentBase64,blob:file.contentBlob});
      function display(url,retryLink=false){
        if(!/^(video|image)\//.test(mime)){
          const a=document.createElement('a');a.href=url;a.target='_blank';a.rel='noopener';a.download=file.fileName;a.click();return;
        }
        const element=document.createElement(mime.startsWith('video/')?'video':'img');
        if(element.tagName==='VIDEO'){element.controls=true;element.playsInline=true;element.preload='none';}
        else element.alt=file.fileName;
        if(retryLink)element.addEventListener('error',()=>{
          if(active()&&slot.isConnected&&slot.contains(element))void media(mi,fi,{skipLink:true});
        },{once:true});
        slot.replaceChildren(element);
        element.src=url;
      }
      async function asUrl(record){
        if(record?.url&&record.expires>Date.now())return record.url;
        if(!record?.blob)return '';
        const existing=blobUrls.get(stableKey);if(existing)return existing;
        const url=URL.createObjectURL(record.blob);blobUrls.set(stableKey,url);return url;
      }
      let record=stableKey?mediaMemory.get(stableKey):null;
      if(record?.expires&&record.expires<Date.now()){mediaMemory.delete(stableKey);record=null;}
      if(!record&&stableKey){record=await readStore('media',stableKey);if(!active())return;if(record?.owner===who&&Date.now()-record.updatedAt<CACHE_TTL)mediaMemory.set(stableKey,record);else record=null;}
      if(!active())return;
      if(preferTicket&&record?.blob)record=null;
      if(!preferTicket&&!record&&file.contentBase64){try{const raw=atob(file.contentBase64.replace(/^data:[^,]*,/,''));record={blob:new Blob([Uint8Array.from(raw,c=>c.charCodeAt(0))],{type:mime}),size:raw.length,updatedAt:Date.now(),owner:who,key:stableKey};}catch{record=null;}}
      const readyLink=skipLink?'':safeUrl(file.downloadUrl);
      if(download&&!record&&readyLink&&(!stableKey||!message.hasServerMessageRef))return save({url:readyLink});
      if(!download&&!record&&readyLink&&/^(video|image)\//.test(mime))return display(readyLink,true);
      if(!record&&file.fileRef&&!message?.hasServerMessageRef)return toast('1С не передала идентификатор сообщения для вложения',true);
      if(!record&&stableKey){
        let pending=mediaLoading.get(stableKey);
        if(!pending){pending=(async()=>{
          if(!active())return null;
          const binary=await options.attachment?.(endpoints(s)+'/messages/list',{...params(s,id),includeAttachmentContent:true,messageRef:message.messageRef,attachmentRef:file.fileRef},file.sizeBytes);
          if(!sameOwner())return null;
          if(binary?.url){const saved={url:binary.url,expires:Date.now()+9*60*1000,owner:who,key:stableKey};mediaMemory.set(stableKey,saved);return saved;}
          if(preferTicket)throw Error('Для большого файла требуется подключение файлов');
          const response=await call(endpoints(s)+'/messages/list',{...params(s,id),includeAttachmentContent:true,messageRef:message.messageRef,attachmentRef:file.fileRef},{silent:true});
          if(!sameOwner())return null;
          const fresh=api.extractItems(response,['messages']).map(api.normalizeMessage);
          const matched=fresh.find(item=>item.messageRef===message.messageRef)?.attachments?.find(item=>item.fileRef===file.fileRef);
          if(!matched?.contentBase64&&safeUrl(matched?.downloadUrl))return {url:safeUrl(matched.downloadUrl),expires:Date.now()+60000,direct:true};
          if(!matched?.contentBase64)return null;
          const raw=atob(matched.contentBase64.replace(/^data:[^,]*,/,''));const saved={key:stableKey,owner:who,blob:new Blob([Uint8Array.from(raw,c=>c.charCodeAt(0))],{type:matched.mimeType||mime}),size:raw.length,updatedAt:Date.now()};
          mediaMemory.set(stableKey,saved);await writeStore('media',saved);void trimPersistentCache();return saved;
        })().finally(()=>mediaLoading.delete(stableKey));mediaLoading.set(stableKey,pending);}
        try{record=await pending;}catch(error){
          if(!active())return;
          const link=download&&message.hasServerMessageRef&&root.ITUS_ATTACHMENT_SAVE.selectedLinkOnMismatch(error,file);
          if(link)return save({url:link});
          toast('Не удалось загрузить вложение: '+error.message,true);return;
        }
      }
      if(!active())return;
      if(download)return save({blob:record?.blob,url:record?.url||readyLink,ticket:Boolean(record?.url&&!record.direct)});
      const url=(await asUrl(record))||readyLink;if(!active())return;
      if(!url)return toast('1С не передала содержимое или ссылку на файл',true);
      display(url);
    }
    function back(){if(actionsMenu()?.back()||messageForward?.back())return true;if(!visible||!selected)return false;closeActions();selectionEpoch++;selected='';paint();return true;}
    async function enter(preferred){visible=true;if(preferred&&permitted(preferred)&&source!==preferred){selectionEpoch++;source=preferred;selected='';}if(!permitted(source))source=allowed()[0]||'clients';paint();await loadList(source);if(selected&&current())await loadMessages(source,selected);if(outbox?.list){await refreshOutbox();startOutbox();}}
    async function handle(action,button){
      if(action==='msg-outbox-show'){await refreshOutbox();options.sheet('Неотправленные сообщения','Сохранены на этом устройстве для текущего пользователя',outboxRows(outboxItems)||'<p>Все сообщения отправлены</p>');return;}
      if(action==='msg-outbox-report'){await outbox?.report?.(button.dataset.operation);return;}
      if(action==='msg-outbox-retry'){
        const operation=outboxItems.find(item=>item.id===button.dataset.operation),session=epoch,scope=outboxScope();if(!operation)return;
        try{const response=await outbox.run(operation.id,{manual:true});ensureOutboxSession(session,scope);await confirmedOutbox(operation,response);toast('Отправка подтверждена');}
        catch(error){if(session===epoch){toast(error.message,true);await refreshOutbox();}}
        return;
      }
      if(action==='msg-new-chat'){if(!permitted('staff'))return;closeActions();selectionEpoch++;source='staff';section='contacts';selected='';query='';contactsLoaded=false;paint();await loadContacts();return;}
      if(action==='msg-source'){const s=button.dataset.source;if(!permitted(s))return;closeActions();selectionEpoch++;source=s;section='chats';selected='';query='';paint();if(!loaded[s])await loadList(s);}
      if(action==='msg-section'){section=button.dataset.section;paint();if(section==='contacts'&&source==='staff')await loadContacts();}
      if(action==='msg-open')await open(button.dataset.ref);
      if(action==='msg-back')back();
      if(action==='msg-refresh'){if(section==='contacts'&&source==='staff'){contactsLoaded=false;await loadContacts();}else await loadList();}
      if(action==='msg-refresh-messages')await loadMessages(source,selected,{refresh:true});
      if(action==='msg-chat-settings'){
        const value=chatPreferences()?.status(source,selected);if(!value)return;
        options.sheet('Уведомления чата',current()?.title||'',`<p>${value.pending?'Настройка ожидает подтверждения Timeweb.':value.muted?'Уведомления этого чата отключены.':'Уведомления этого чата включены.'}</p><p>Сообщения остаются в истории. Другие чаты продолжают уведомлять.</p><button class="primary" data-action="msg-mute" data-source="${source}" data-ref="${escape(selected)}" data-muted="${!value.muted}">${value.muted?'Включить уведомления':'Отключить уведомления'}</button>${value.pending?'<button data-action="msg-sync-preferences">Повторить синхронизацию</button>':''}`);
      }
      if(action==='msg-mute'){
        const control=button;control.disabled=true;control.setAttribute?.('aria-busy','true');
        try{const status=await chatPreferences().set(control.dataset.source,control.dataset.ref,control.dataset.muted==='true');options.closeSheet();toast(status.pending?'Сохранено на устройстве. Ожидаем подтверждения Timeweb.':'Настройка уведомлений сохранена');}
        catch(error){toast(error.message,true);}finally{if(control.isConnected){control.disabled=false;control.removeAttribute?.('aria-busy');}}
      }
      if(action==='msg-sync-preferences'){await chatPreferences()?.load();options.closeSheet();}
      if(action==='msg-reply'&&capabilities().replies){
        const message=cache[selectedKey()]?.find(x=>x.messageRef===button.dataset.ref&&x.hasServerMessageRef);if(message){replies[selectedKey()]={messageRef:message.messageRef,author:message.author,text:message.text,fileName:message.attachments?.[0]?.fileName};paint();document.getElementById('msgDraft')?.focus();}
      }
      if(action==='msg-reply-cancel'){delete replies[selectedKey()];const bar=document.querySelector('.msg-reply-draft');if(bar)bar.innerHTML='';resize();}
      if(action==='msg-jump-reply'){
        const items=cache[selectedKey()]||[],index=items.findIndex(x=>x.messageRef===button.dataset.ref&&x.hasServerMessageRef);
        if(index<0)return toast('Исходное сообщение недоступно в загруженной истории',true);
        counts[selectedKey()]=Math.max(counts[selectedKey()]||50,items.length-index);paintHistory();
        const target=[...document.querySelectorAll('.msg-bubble')].find(x=>x.dataset.messageRef===button.dataset.ref);target?.scrollIntoView?.({block:'center',behavior:'smooth'});
      }
      if(action==='msg-message-menu'){const node=button.closest('.msg-bubble');if(node)openActions(actionContext(node));}
      if(action==='msg-reactions'){
        const node=[...document.querySelectorAll('.msg-bubble')].find(x=>x.dataset.messageRef===button.dataset.ref);const ctx=node&&actionContext(node);if(ctx&&capabilities().reactions)reactionMenu(ctx);
      }
      if(action==='msg-react')await react(button.dataset.ref,button.dataset.emoji);
      if(action==='msg-send')await send();
      if(action==='msg-older'){const h=document.querySelector('.msg-history'),oldHeight=h?.scrollHeight||0;counts[selectedKey()]=(counts[selectedKey()]||50)+50;paint();const n=document.querySelector('.msg-history');if(n)n.scrollTop=n.scrollHeight-oldHeight;}
      if(action==='msg-media')await media(Number(button.dataset.mi),Number(button.dataset.fi));
      if(action==='msg-download')await media(Number(button.dataset.mi),Number(button.dataset.fi),{download:true});
      if(action==='msg-settings')options.settings();
      if(action==='msg-attach'){
        options.sheet('Вложения','Куда: '+current().title,`<div class="grid"><button data-action="msg-photo">Фото и видео</button><button data-action="msg-file">Документ</button></div>`);
      }
      if(action==='msg-poll') options.sheet('Опрос согласования','Ответ клиента будет сохранён в 1С',`<label for="msgPollQuestion">Вопрос</label><input id="msgPollQuestion" value="Согласовано ли выполнение работ?" maxlength="200"><p class="tiny">Варианты: «Согласовано» и «Не согласовано»</p><button class="primary" data-action="msg-poll-send">Отправить опрос</button>`);
      if(action==='msg-poll-send'){
        const question=String(document.getElementById('msgPollQuestion')?.value||'').trim();
        if(!question)return toast('Введите вопрос для опроса',true);
        const s=source,id=selected,k=key(s,id);sending[k]=true;paint();
        try{
          const result=await call('/clients/polls/send',{...params('clients',id),clientMessageId:root.crypto.randomUUID?root.crypto.randomUUID():String(Date.now()),kind:'poll',messageType:'poll',poll:{question,options:['Согласовано','Не согласовано']}},{silent:true});
          const data=result.data||result;if(data.message){cache[k]=mergeMessages(cache[k],[api.normalizeMessage(data.message,Date.now())]);void persistThread(k);}else await loadMessages(s,id,{refresh:true});
          options.closeSheet();toast('Опрос отправлен клиенту');
        }catch(e){errors[k]=e.message;toast(e.message,true);}finally{sending[k]=false;paint({bottom:true});}
      }
      if(action==='msg-poll-vote'){
        if(source!=='clients'||!selected)return;
        try{await call('/clients/polls/vote',{...params('clients',selected),messageRef:button.closest('.msg-bubble')?.dataset?.messageRef||'',option:button.dataset.value},{silent:true});await loadMessages('clients',selected,{refresh:true});toast('Ответ сохранён');}
        catch(e){toast(e.message,true);}
      }
      const target={type:'messenger',source,ref:selected,replyToMessageRef:replies[selectedKey()]?.messageRef||''};
      if(action==='msg-photo'||action==='msg-video'){
        if(options.media) options.media(target);
        else if(action==='msg-photo')photo({...target,kind:'photo'});
        else pickFile({...target,kind:'video'},'video/*');
      }
      if(action==='msg-file')pickFile({...target,kind:'file'},'*/*');
    }
    document.addEventListener('input',e=>{
      if(!visible)return;
      if(e.target.id==='msgDraft'){drafts[selectedKey()]=e.target.value;resizeDraft();}
      if(e.target.id==='msgSearch'){query=e.target.value;const list=document.querySelector('.msg-thread-list');if(list)list.innerHTML=listHtml();}
    });
    document.addEventListener('keydown',e=>{
      if(!visible||!selected||e.target?.id!=='msgDraft'||e.key!=='Enter'||e.ctrlKey||e.altKey||e.metaKey||e.shiftKey||e.repeat||e.isComposing||e.keyCode===229)return;
      e.preventDefault();void send();
    });
    async function openThread(threadSource, ref){
      if(!permitted(threadSource) || !ref)return false;
      selectionEpoch++;visible=true;source=threadSource;section='chats';query='';
      await loadList(source);
      if(!records[source].some(item=>item.ref===ref))return false;
      await open(ref);return true;
    }
    function refreshInternalThreadFromPush(ref){
      const id=String(ref||'').trim();
      if(!id||!isVisibleThread('staff',id))return false;
      const k=key('staff',id);
      if(busy[k]){refreshPending[k]=true;return true;}
      void loadMessages('staff',id,{refresh:true});
      return true;
    }
    function refreshVisibleInternalThread(){return refreshInternalThreadFromPush(source==='staff'?selected:'');}
    async function recoverVisibleReads(){
      if(!visible||document.hidden)return true;
      const generation=epoch,s=source,id=selected;
      if(listBusy[s]||(id&&busy[key(s,id)]))return false;
      await loadList(s,{recovery:true});
      if(generation!==epoch)return false;
      if(id&&selected===id)await loadMessages(s,id,{refresh:true,recovery:true});
      return true;
    }
    return {enter,paint,back,handle,openThread,upload:(file,target)=>send(file,target.kind,target),enqueueMediaBatch,enqueueForwardBatch,refreshOutbox,confirmedOutbox,
      refreshInternalThreadFromPush,refreshVisibleInternalThread,
      recoverVisibleReads,preferencesChanged:paintPreferences,
      leave(){closeActions();selectionEpoch++;visible=false;document.body.classList.remove('messenger-conversation');revokeMedia();},
      reset(){closeActions();clearTimeout(listRefreshTimer);listRefreshTimer=null;void clearPersistentCache();epoch++;selectionEpoch++;outboxRevision++;outboxItems=[];outboxRunning=null;outboxRerun=false;visible=false;document.body.classList.remove('messenger-conversation');revokeMedia();mediaMemory.clear();mediaLoading.clear();restored.clear();records={clients:[],staff:[]};contacts=[];contactsLoaded=false;loaded={};listBusy={};listError={};cache={};busy={};errors={};drafts={};replies={};reactionBusy.clear();reactionAttempts={};sending={};counts={};attempts={};refreshPending={};selected='';query='';},
      async notify(event){
        if(!['new_messages','internal_chat_message','message_reaction_changed'].includes(event.type))return;
        loaded.clients=false;loaded.staff=false;
        if(visible&&!selected&&!listBusy[source]&&!listRefreshTimer){
          const generation=epoch;
          listRefreshTimer=setTimeout(()=>{listRefreshTimer=null;if(generation===epoch&&visible&&!selected&&!listBusy[source])void loadList(source);},100);
        }
        else if(event.type==='message_reaction_changed'&&isVisibleThread('staff',String(event.groupRef||event.topicRef||''))){
          if(busy[selectedKey()])refreshPending[selectedKey()]=true;
          else await loadMessages('staff',selected,{refresh:true});
        }
      }
    };
  }
  root.ITUS_MESSENGER={create,safeUrl};
})(typeof window==='undefined'?globalThis:window);
