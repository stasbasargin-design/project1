(function () {
  'use strict';

  window.WebApp?.ready?.();
  window.WebApp?.expand?.();

  const API = window.ITUS_API;
  const FEATURES = window.ITUS_FEATURES;
  const ENVIRONMENTS=window.ITUS_ENVIRONMENTS;
  const AUTH_STORAGE = window.ITUS_REVIEW_MODE ? 'itus.review.maxUserId' : ENVIRONMENTS?.authKey||'itus.maxUserId';
  const cacheOwner=()=>ENVIRONMENTS?.cacheOwner(state.userId)||state.userId;
  const $ = id => document.getElementById(id);
  const CONFIG = {
    apiBase: window.ITUS_CONFIG?.ONE_C_API_BASE_URL || '/api/1c',
    publicBase: window.ITUS_CONFIG?.ONE_C_PUBLIC_BASE_URL || '',
    token: window.ITUS_CONFIG?.ONE_C_TOKEN || '',
    serviceBotId: window.ITUS_CONFIG?.MAX_SERVICE_BOT_ID || '',
    clientBotId: window.ITUS_CONFIG?.MAX_CLIENT_BOT_ID || '',
    miniAppId: window.ITUS_CONFIG?.MAX_MINI_APP_ID || '',
    timeoutMs: Number(window.ITUS_CONFIG?.REQUEST_TIMEOUT_MS || 35000),
    pollMs: Number(window.ITUS_CONFIG?.POLL_INTERVAL_MS || 60000),
    webPushPublicKey: String(window.ITUS_CONFIG?.WEB_PUSH_VAPID_PUBLIC_KEY || '').trim(),
    maxPhotoBytes: Number(window.ITUS_CONFIG?.MAX_PHOTO_UPLOAD_BYTES ?? 0),
    maxVideoBytes: 0, // No fixed video-size cap; transport uses a Blob instead of a Base64 string.
    maxDocumentBytes: Number(window.ITUS_CONFIG?.MAX_DOCUMENT_UPLOAD_BYTES ?? 0),
    enforceTabs: window.ITUS_CONFIG?.ENFORCE_SERVER_TABS === true,
    pingFallback: window.ITUS_CONFIG?.PING_FALLBACK_TO_AUTH !== false,
    version: 'i-max-3.0.3'
  };
  let buildCommit = '';
  async function loadBuildInfo() {
    if (!document.baseURI) return;
    try {
      const response = await fetch(new URL('./build-info.json',document.baseURI),{cache:'no-store'});
      if (!response.ok) return;
      const info = await response.json();
      if (/^[a-f0-9]{40}$/i.test(String(info.commit || ''))) buildCommit=info.commit;
    } catch {} // Metadata must never block login or queued work.
  }

  const ALL_VIEWS = {
    orders: 'ЗН', mp: 'МП', executor: 'Исп.', tech: 'ТЕХ',
    clients: 'B2B', chat: 'Чат'
  };
  const VIEW_TITLES = {
    orders: 'Заказ-наряды', mp: 'Мастер-приёмщик', executor: 'Исполнитель',
    tech: 'Технолог', clients: 'B2B: общение с клиентами', chat: 'Чат между отделами'
  };
  const NAV_ICONS = {
    orders: './assets/nav-icons/orders.svg', mp: './assets/nav-icons/mp.svg',
    executor: './assets/nav-icons/executor.svg', tech: './assets/nav-icons/tech.svg',
    chat: './assets/nav-icons/chat.svg'
  };

  const state = {
    view: 'orders', views: { ...ALL_VIEWS }, orders: [], selectedOrderId: '',
    user: null, userId: '', authMode: '', serviceBotId: '', clientBotId: '', loading: false, error: '', busy: false,
    unreadMessages:null, unreadRevision:0, lastUnreadMessages:null, seenEvents:new Set(), polling:false, notifications: [], notificationCursor: '', clientTopics: [], selectedClientTopic: '',
    clientMessages: {}, chatGroups: [], selectedChatGroup: '', chatMessages: {},
    search: '', pollTimer: null, initialized: false, failedOperationId: '', failedOperationReport: '', completionKey: '', completionStatus: null, queuedOperations: []
  };
  let pendingPushTarget = null;
  let interruptedDefectRead = null;
  const handledPushTargets = new Set();
  const activeCompletions = new Map();
  const pendingDefectVerifications = new Set();
  const pendingActionButtons = new WeakSet();
  const pendingActions = new Set();
  const sessionRequests = new Set();
  let sessionGeneration = 0;
  let loggingOut = false;
  let queueResumeTimer = null;
  let queueResumeAt = 0;
  let queueResumeJob = null;
  let orderQrScanner = null;
  let activeOrderQrSearch = null;
  let lastOrderQrValue = '';
  window.ITUS_DIAGNOSTICS_CLIENT=window.ITUS_DIAGNOSTICS?.create({context:()=>({
    userId:state.userId,generation:sessionGeneration,apiBase:CONFIG.apiBase,environment:ENVIRONMENTS?.id||'test',version:CONFIG.version,build:buildCommit,
    ready:state.initialized,uiBlocked:Boolean(state.error),queue:{pending:state.queuedOperations.filter(x=>['pending','sending'].includes(x.status)).length,failed:state.queuedOperations.filter(x=>['invalid','failed','uncertain'].includes(x.status)).length}
  })});
  window.ITUS_CONNECTION_CLIENT=window.ITUS_CONNECTION?.create({
    context:()=>({userId:state.userId,generation:sessionGeneration,scope:CONFIG.apiBase+'|'+state.userId}),
    recover:recoverConnectionReads,
    onNetwork:network=>window.ITUS_DIAGNOSTICS_CLIENT?.networkChanged(network),
    onRecovery:event=>window.ITUS_DIAGNOSTICS_CLIENT?.recovery(event)
  });
  const appUpdater=window.ITUS_APP_UPDATE_CLIENT=window.ITUS_APP_UPDATE?.create({
    shouldCheck:()=>Boolean(state.userId&&state.updateCheckReady),
    canPrompt:()=>Boolean(state.userId&&!state.loading&&!state.busy
      &&!pendingActions.size&&$('overlay').classList.contains('hidden')
      &&!document.querySelector('[data-process-input],[data-process-answer],#defectText')
      &&!['msgDraft','clientMessage','chatMessage'].some(id=>String($(id)?.value||'').trim())
      &&!document.activeElement?.matches?.('input,textarea,select,[contenteditable="true"]')),
    canInstall:async()=>{
      // Conservative gate: installation must not interrupt a request, pending
      // outbox operation or an editor. Never drain, replay, cancel or clear it.
      if(state.loading||state.busy||queueResumeJob||sessionRequests.size||pendingActions.size
        ||!$('overlay').classList.contains('hidden')
        ||document.querySelector('[data-process-input],[data-process-answer],#defectText')
        ||['msgDraft','clientMessage','chatMessage'].some(id=>String($(id)?.value||'').trim()))return false;
      if(state.userId&&operationQueue){
        try{const operations=await operationQueue.list(sessionSnapshot().scope);
          if(operations.some(item=>['pending','sending'].includes(item.status)))return false;
        }catch{return false;}
      }
      return !state.loading&&!state.busy&&!queueResumeJob&&!sessionRequests.size&&!pendingActions.size;
    }
  });
  window.ITUS_CHAT_PREFERENCES_CLIENT=window.ITUS_CHAT_PREFERENCES?.create({
    context:()=>({...sessionSnapshot(),userId:state.userId,apiBase:CONFIG.apiBase}),media:mediaClient,
    onChange:()=>messenger?.preferencesChanged?.()
  });
  const longRunningActions = new Set([
    'media-device-reconnect',
    'login', 'logout', 'switch-environment', 'submit-auth-qr', 'enable-system-notifications', 'enable-web-push', 'test-1c', 'retry-init', 'retry-failed-operation', 'open-operation-report', 'show-operation-queue',
    'refresh-orders', 'search-orders', 'select-order', 'load-order', 'submit-order-qr',
    'start-acceptance', 'complete-acceptance', 'choose-post', 'set-post', 'assign-executor', 'assign-other-executor', 'set-executor',
    'start-executor-work', 'complete-checklist', 'package-create', 'package-select', 'worktime-submit', 'package-start', 'package-pause', 'package-close',
    'start-quality', 'request-quality', 'complete-quality', 'service-history', 'open-defect-chat', 'send-defect-text', 'complete-defect-sheet',
    'load-client-topics', 'select-client-topic', 'refresh-client-messages', 'send-client-message',
    'load-chat-groups', 'select-chat-topic', 'refresh-chat-messages', 'send-chat-message',
    'msg-new-chat', 'msg-source', 'msg-section', 'msg-open', 'msg-refresh', 'msg-refresh-messages', 'msg-send', 'msg-media', 'msg-download', 'defect-download', 'msg-poll-send', 'msg-poll-vote', 'msg-outbox-show', 'msg-outbox-report', 'msg-outbox-retry'
  ]);
  let mediaPicker = null;
  let orderSelectionRevision=0,orderLoadingRef='';
  let sheetRevision = 0;
  let sheetOrder = null;
  window.ITUS_DOCUMENT_MEDIA_VIEWER_CLIENT=window.ITUS_DOCUMENT_MEDIA_VIEWER?.create();

  function sheetContext(order = currentOrder()) {
    return {revision:sheetRevision, session:sessionSnapshot(), order, ref:order?.orderRef || order?.id || ''};
  }
  function sheetCurrent(context) {
    return context.revision === sheetRevision && sessionCurrent(context.session)
      && context.ref === (currentOrder()?.orderRef || currentOrder()?.id || '');
  }

  window.ITUS_MESSAGE_MENU_CLIENT=window.ITUS_MESSAGE_ACTIONS?.create({valid:context=>context.valid?.()===true,toast});
  const messenger = window.ITUS_MESSENGER?.create({
    actionsMenu:()=>window.ITUS_MESSAGE_MENU_CLIENT,forwardSession:sessionSnapshot,
    forwardRecipients,forwardAttachment:prepareForwardAttachment,forwardValid:context=>sessionCurrent(context.session),
    api:API,call:call1C,user:()=>state.user,cacheOwner,
    chatCapabilities:()=>state.chatCapabilities||{},chatPreferences:()=>window.ITUS_CHAT_PREFERENCES_CLIENT,
    allowed:()=>[...(state.views.clients?['clients']:[]),...(state.views.chat?['staff']:[])],
    toast,pickFile:configureFilePicker,photo:choosePhoto,media:openMediaPicker,filePayload:fileToPayload,
    closeSheet,sheet:showSheet,settings:showNotificationSettings,onRead:messagesRead,
    attachment:async(route,payload,size)=>{
      const session=sessionSnapshot(),media=mediaClient(session);
      if(!media)return null;
      try{await media.connect();}catch(error){if(size>10*1024*1024||error.queuePaused||error.status===401||error.status===403)throw error;return null;}
      return media.attachment(route,{...authPayload(),max:maxContext(),miniApp:'ITUS',version:CONFIG.version,...payload,requestId:requestId(),timestamp:nowIso()},size);
    },
    outbox: {
      scope: () => queueScope(),
      prepareBatch: async definitions => {
        const session = sessionSnapshot(); assertSession(session, session.scope);
        const operations = await operationQueue.prepareBatch(definitions.map(item => ({...item,scope:session.scope,kind:'chat'})));
        assertSession(session, session.scope); await refreshQueuedOperations(); return operations;
      },
      list: async () => { const session=sessionSnapshot(); const items=await operationQueue.list(session.scope); assertSession(session,session.scope); return items.filter(item=>item.kind==='chat'); },
      run: async (id, options) => { const session=sessionSnapshot(); try { return await operationQueue.run(id,options); } finally { if(sessionCurrent(session)) await refreshQueuedOperations(); } },
      report: openOperationReport
    }
  });

  const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const escAttr = esc;
  const nowIso = () => new Date().toISOString();
  const requestId = () => crypto.randomUUID ? crypto.randomUUID() : `itus-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const currentOrder = () => state.orders.find(o => o.id === state.selectedOrderId) || state.orders[0] || null;
  const statusClass = value => /разреш|готов|заверш|закрыт|выполн/i.test(value) ? 'ok' : (/отклон|ошиб|нельзя/i.test(value) ? 'bad' : (/контрол|ожид|прием|приём|перерыв/i.test(value) ? 'warn' : ''));

  window.ITUS_DEFECT_FORWARD_CLIENT=window.ITUS_DEFECT_FORWARDING?.create({
    id:requestId,toast,
    context:()=>{
      const order=currentOrder(),sheet=order?._defectSheet;
      if(!['mp','executor','tech'].includes(state.view)||!(state.views.clients||state.views.chat)||!sheet?.documentRef)return null;
      return {session:sessionSnapshot(),orderRef:order.orderRef||order.id,orderNumber:order.num,documentRef:sheet.documentRef,entries:sheet.entries||[]};
    },
    valid:context=>sessionCurrent(context.session)&&['mp','executor','tech'].includes(state.view)&&Boolean(state.views.clients||state.views.chat)
      &&context.orderRef===(currentOrder()?.orderRef||currentOrder()?.id)&&context.documentRef===currentOrder()?._defectSheet?.documentRef,
    topics:forwardRecipients,attachment:prepareForwardAttachment,
    enqueue:async(context,items,target)=>{
      assertSession(context.session,context.session.scope);
      return messenger.enqueueForwardBatch(items,{source:target.source||'clients',ref:target.ref});
    }
  });

  async function forwardRecipients(context){
    const sources=[...(state.views.clients?['clients']:[]),...(state.views.chat?['staff']:[])];
    const results=await Promise.all(sources.map(async source=>{
      const response=await call1C(source==='clients'?'/clients/topics/list':'/internal-chat/groups/list',source==='clients'?{status:'active'}:{},{silent:true,session:context.session});
      assertSession(context.session,context.session.scope);
      return API.extractItems(response,[source==='clients'?'topics':'groups']).filter(value=>String(value.topicRef||value.topicId||value.groupRef||value.groupId||value.ref||value.id||'').trim()).map(API.normalizeTopic).map(topic=>({...topic,source}));
    }));
    return results.flat().filter(topic=>topic.source!==context.source||topic.ref!==context.ref);
  }
  const defectGestures=window.ITUS_MESSAGE_GESTURES?.create({selector:'.defect-history .entry[data-defect-entry]',
    resolve:node=>{
      if($('overlay').classList.contains('hidden')||!['mp','executor','tech'].includes(state.view))return null;
      const index=Number(node.dataset.defectEntry),entry=currentOrder()?._defectSheet?.entries?.[index],context=sheetContext();
      if(!entry||!window.ITUS_DEFECT_FORWARD_CLIENT?.eligible(entry))return null;
      return {index,preview:entry.text||entry.file?.fileName||'Запись дефектовки',valid:()=>sheetCurrent(context)&&!$('overlay').classList.contains('hidden')};
    },hold:context=>window.ITUS_MESSAGE_MENU_CLIENT?.open(context,[
      {id:'forward',label:'Переслать в чат',run:()=>window.ITUS_DEFECT_FORWARD_CLIENT?.openEntries([context.index])},
      ...(currentOrder()?._defectSheet?.entries?.[context.index]?.text?[{id:'copy',label:'Копировать текст',run:async()=>{
        if(!navigator.clipboard?.writeText)throw Error('Копирование недоступно в этом браузере');
        await navigator.clipboard.writeText(currentOrder()._defectSheet.entries[context.index].text);toast('Текст скопирован');
      }}]:[])
    ])});

  async function prepareForwardAttachment(context,entry,signal,clientFileId){
    assertSession(context.session,context.session.scope);
    const check=()=>{assertSession(context.session,context.session.scope);if(signal.aborted)throw new DOMException('Aborted','AbortError');};
    const file=entry.file;let blob=file.contentBlob,url='';check();
    if(context.source&&file.fileRef&&!blob&&!file.contentBase64&&!context.message?.hasServerMessageRef)throw Error('1С не вернула идентификатор сообщения для выбранного файла');
    if(!blob&&file.contentBase64){
      const raw=atob(String(file.contentBase64).replace(/^data:[^,]*,/,'').replace(/\s/g,''));
      blob=new Blob([Uint8Array.from(raw,c=>c.charCodeAt(0))],{type:file.mimeType||'image/jpeg'});
    }
    if(!blob){
      if(file.fileRef){
        const media=mediaClient(context.session);if(!media)throw Error('Подключение файлов недоступно');
        const chat=Boolean(context.source),route=chat?(context.source==='clients'?'/clients/messages/list':'/internal-chat/messages/list'):'/defects/start';
        const origin=chat?{...(context.source==='clients'?{topicRef:context.ref,topicId:context.ref}:{groupRef:context.ref,groupId:context.ref}),messageRef:context.messageRef,includeAttachmentContent:true}
          :{orderRef:context.orderRef,orderId:context.orderRef,documentRef:context.documentRef,existingDocumentRef:context.documentRef,entryRef:entry.entryRef||entry.id};
        const result=await media.attachment(route,{...authPayload(),max:maxContext(),miniApp:'ITUS',version:CONFIG.version,...origin,attachmentRef:file.fileRef,requestId:requestId()},file.sizeBytes);check();url=result.url;
      }else url=String(file.downloadUrl||'');
      if(!url)throw Error('1С не вернула ссылку или идентификатор выбранного файла');
      const parsed=new URL(url,location.href);if(!['https:','http:'].includes(parsed.protocol))throw Error('Недопустимая ссылка файла');
      const controller=new AbortController(),abort=()=>controller.abort();signal.addEventListener('abort',abort,{once:true});
      const timer=setTimeout(abort,20*60*1000);
      try{check();const response=await fetch(parsed.href,{signal:controller.signal,credentials:'omit'});if(!response.ok)throw Error(`Не удалось получить выбранное фото: HTTP ${response.status}`);blob=await response.blob();}
      finally{clearTimeout(timer);signal.removeEventListener('abort',abort);}
    }
    check();if(!blob?.size)throw Error('Выбранный файл пуст');
    // Forward the saved original bytes. Do not compress a document photo again.
    const payload={fileName:file.fileName||'Вложение',mimeType:file.mimeType||blob.type||'application/octet-stream',sizeBytes:blob.size,clientFileId};
    if(blob.size>10*1024*1024||/^video\//i.test(payload.mimeType))return {...payload,contentBlob:blob,transport:blob.size>10*1024*1024?'s3':'direct'};
    const data=await new Promise((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(reader.result);reader.onerror=reject;reader.readAsDataURL(blob);});
    check();return {...payload,contentBase64:String(data).split(',')[1]};
  }

  function toast(message, error = false) {
    const element = $('toast');
    element.textContent = message;
    element.classList.toggle('error', error);
    element.classList.remove('hidden');
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => element.classList.add('hidden'), 3200);
  }

  function showSheet(title, hint, html) {
    window.ITUS_DOCUMENT_MEDIA_VIEWER_CLIENT?.close({restorePosition:false});
    window.ITUS_MESSAGE_MENU_CLIENT?.close();defectGestures?.cancel();
    window.ITUS_DEFECT_FORWARD_CLIENT?.close();
    sheetRevision++;
    sheetOrder = currentOrder();
    $('sheetTitle').textContent = title;
    $('sheetHint').textContent = hint || '';
    $('sheetBody').innerHTML = html;
    $('overlay').classList.remove('hidden');
  }

  function closeSheet() {
    if (mediaPicker?.dismiss?.() === false) return false;
    window.ITUS_DOCUMENT_MEDIA_VIEWER_CLIENT?.close({restorePosition:false});
    window.ITUS_MESSAGE_MENU_CLIENT?.close();defectGestures?.cancel();
    window.ITUS_DEFECT_FORWARD_CLIENT?.close();
    sheetRevision++;
    sheetOrder = null;
    orderQrScanner?.stop?.();
    orderQrScanner = null;
    state.cameraStream?.getTracks().forEach(track => track.stop());
    state.cameraStream = null;
    $('overlay').classList.add('hidden');
    $('sheetBody').innerHTML = '';
    return true;
  }

  function readAuthFromContext() {
    const params = new URLSearchParams(location.search);
    const max = window.WebApp || {};
    const telegram = window.Telegram?.WebApp || {};
    const user = max.initDataUnsafe?.user || telegram.initDataUnsafe?.user || max.user || {};
    return String(user.id || params.get('max_user_id') || params.get('maxUserId') || params.get('userId') || params.get('id') || localStorage.getItem(AUTH_STORAGE) || ENVIRONMENTS?.initialUserId() || '').trim();
  }

  function setAuth(id, mode) {
    state.updateCheckReady=false;
    sessionGeneration++;
    interruptedDefectRead = null;
    orderSelectionRevision++;orderLoadingRef='';
    for (const controller of sessionRequests) controller.abort();
    sessionRequests.clear();
    clearTimeout(queueResumeTimer); queueResumeTimer = null; queueResumeAt = 0;
    activeCompletions.clear();
    state.failedOperationId = ''; state.failedOperationReport = '';
    state.completionKey = ''; state.completionStatus = null; state.queuedOperations = [];
    state.userId = /^\d+$/.test(String(id || '').trim()) ? String(id).trim() : '';
    state.authMode = mode || 'max';
    // Bot IDs belong to the authenticated session; never carry them across logins.
    state.clientBotId = '';
    state.serviceBotId = '';
    state.chatCapabilities = {replies:false,reactions:false};
    if (state.userId) localStorage.setItem(AUTH_STORAGE, state.userId);
    else localStorage.removeItem(AUTH_STORAGE);
    window.ITUS_DIAGNOSTICS_CLIENT?.activate();
    window.ITUS_CONNECTION_CLIENT?.activate();
  }

  function sessionSnapshot() {
    return { generation:sessionGeneration, userId:state.userId, scope:[String(CONFIG.apiBase || ''), String(CONFIG.publicBase || ''), String(state.userId || '')].join('|') };
  }
  function sessionCurrent(session) {
    return session?.generation === sessionGeneration && session.userId === state.userId;
  }
  function sessionError() {
    return Object.assign(new Error('Отправка приостановлена до входа владельца пакета'), {code:'SESSION_CHANGED', queuePaused:true});
  }
  function assertSession(session, scope = '') {
    if (!sessionCurrent(session) || (scope && (loggingOut || !state.userId || scope !== session.scope))) throw sessionError();
  }

  function authPayload() {
    return { userId: state.userId, maxUserId: state.userId, authId: state.userId, authMode: state.authMode || 'max', source: 'ITUS_MAX' };
  }

  function maxContext() {
    return {
      webAppData: window.WebApp?.initData || '', platform: window.WebApp?.platform || 'web',
      serviceBotId: state.serviceBotId, clientBotId: state.clientBotId,
      miniAppId: CONFIG.miniAppId, userId: state.userId, maxUserId: state.userId,
      authMode: state.authMode || 'max'
    };
  }

  let cachedMediaClient=null;
  function mediaClient(session=sessionSnapshot()) {
    if(window.ITUS_REVIEW_MODE)return null;
    if(cachedMediaClient?.generation===session.generation)return cachedMediaClient.client;
    const client=window.ITUS_MEDIA_BUFFER?.create({base:()=>CONFIG.apiBase,userId:()=>session.userId,auth:()=>({...authPayload(),max:maxContext(),miniApp:'ITUS',version:CONFIG.version}),guard:()=>assertSession(session,session.scope),progress:detail=>{
      if(!sessionCurrent(session))return;
      const operation=state.queuedOperations.find(item=>item.requestId===detail.requestId);
      if(operation)operation.progress=detail;
      const panel=document.querySelector?.(`[data-media-progress="${detail.requestId}"]`);
      if(panel)panel.textContent=detail.state==='uploading'?`В буфер: ${detail.percent}%`:detail.state==='confirmed'?'Сохранено в 1С':'Буфер принят · переносим в 1С…';
    }});
    cachedMediaClient={generation:session.generation,client};return client;
  }
  function operationEnvelope(operation) {
    return {...authPayload(),max:maxContext(),miniApp:'ITUS',version:CONFIG.version,...operation.envelopeContext,...operation.body,requestId:operation.requestId,timestamp:operation.createdAt};
  }

  function orderPayloadFor(order, extra = {}) {
    if (!order) throw new Error('Сначала выберите заказ-наряд');
    return {
      orderRef: order.orderRef || order.id, orderId: order.orderRef || order.id,
      orderNumber: order.num, vehicleRef: order.vehicleRef || '', vehiclePlate: order.plate,
      clientRef: order.clientRef || '', counterpartyName: order.client, ...extra
    };
  }
  function orderPayload(extra = {}) { return orderPayloadFor(currentOrder(), extra); }

  function connectionStatus(status, message) {
    const el = $('connectionStatus');
    if (!el) return;
    el.textContent = message;
    el.dataset.status = status;
  }

  function apiErrorMessage(value) {
    if (!value) return '';
    if (typeof value === 'string') return value.trim();
    if (Array.isArray(value)) {
      for (const item of value) {
        const message = apiErrorMessage(item);
        if (message) return message;
      }
      return '';
    }
    if (typeof value === 'object') {
      const direct = String(value.message || value.description || value.detail || '').trim();
      if (direct) return direct;
      for (const item of Object.values(value)) {
        const message = apiErrorMessage(item);
        if (message) return message;
      }
    }
    return '';
  }

  function diagnosticToken(value) {
    return String(value || '').trim().replace(/[^a-zA-Z0-9._:-]/g, '').slice(0, 160);
  }

  function needsWriteReconciliation(code) {
    return ['ONE_C_RESULT_UNCERTAIN','LEGACY_RESULT_UNCERTAIN','MEDIA_RECONCILIATION_REQUIRED'].includes(code);
  }

  function safeDiagnosticMessage(error, status) {
    if(error?.code==='DEVICE_REQUIRED')return 'Устройство не подключено. Откройте настройки крупных файлов и введите код администратора.';
    if(needsWriteReconciliation(error?.code))return '1С могла уже записать пакет. Повтор остановлен до сверки результата в 1С.';
    if(error?.code==='ONE_C_RESPONSE_TOO_LARGE')return '1С вернула содержимое файлов вместо лёгких данных. Передайте отчёт разработчику 1С.';
    if (status === 422) return '1С отклонила данные операции.';
    if (status) return `1С вернула HTTP ${status}.`;
    if (error?.code === 'TIMEOUT') return 'Истекло время ожидания ответа 1С.';
    return 'Не удалось подтвердить результат операции.';
  }

  function errorDiagnostic(error, {route = '', requestId: request = '', clientEntryId = '', attempt = 0, operationKind = '', attachmentType = ''} = {}) {
    const inherited = error?.diagnostic || {};
    const status = Number(inherited.status || error?.status || 0);
    const code = diagnosticToken(inherited.code || error?.code || 'ONE_C_ERROR') || 'ONE_C_ERROR';
    return {
      status, route: String(inherited.route || route || '').startsWith('/') ? String(inherited.route || route) : '',
      requestId: diagnosticToken(inherited.requestId || request), clientEntryId: diagnosticToken(clientEntryId),
      time: String(inherited.time || nowIso()), attempt: Number(attempt || 0), code,
      operationKind: diagnosticToken(inherited.operationKind || operationKind),
      attachmentType: diagnosticToken(inherited.attachmentType || attachmentType),
      message: safeDiagnosticMessage(error, status)
    };
  }

  function diagnosticReport(diagnostic) {
    return [
      'I-MAX: отчёт об ошибке отправки',
      `Версия: ${CONFIG.version}`,
      `Сборка: ${buildCommit || 'не определена'}`,
      `HTTP status: ${diagnostic.status || 'нет ответа'}`,
      `Маршрут: ${diagnostic.route || 'не определён'}`,
      `requestId: ${diagnostic.requestId || 'не определён'}`,
      `clientEntryId: ${diagnostic.clientEntryId || 'не определён'}`,
      `Время: ${diagnostic.time}`,
      `Попытка: ${diagnostic.attempt || 'не определена'}`,
      `Код: ${diagnostic.code}`,
      `Операция: ${diagnostic.operationKind || 'не определена'}`,
      `Тип вложения: ${diagnostic.attachmentType || 'нет'}`,
      `Результат в 1С: не подтверждён клиентом; требуется сверка по requestId`,
      `Сообщение: ${diagnostic.message}`
    ].join('\n');
  }

  async function readApiResponse(response,method,payload) {
    const metadata=/\/(messages\/list|orders\/(list|get)|defects\/start)$/.test(method)&&payload.includeAttachmentContent!==true;
    const limit=(metadata?4:16)*1024*1024;
    if(!response.body?.getReader)return response.text();
    const reader=response.body.getReader(),chunks=[];let length=0;
    try{
      for(;;){const part=await reader.read();if(part.done)break;length+=part.value.length;if(length>limit){await reader.cancel();throw Object.assign(new Error('1С вернула слишком большой JSON. Нужен ответ без содержимого вложений.'),{code:'ONE_C_RESPONSE_TOO_LARGE',status:413});}chunks.push(part.value);}
      const result=new Uint8Array(length);let offset=0;for(const chunk of chunks){result.set(chunk,offset);offset+=chunk.length;}return new TextDecoder().decode(result);
    }finally{reader.releaseLock();}
  }

  const confirmedWriteRoutes = new Set([
    '/acceptance/complete', '/defects/complete', '/defects/entries/add',
    '/clients/messages/send', '/clients/files/send', '/internal-chat/messages/send', '/internal-chat/files/send'
  ]);
  function unconfirmedWrite(status) {
    return Object.assign(new Error('Результат записи не подтверждён. Требуется сверка в 1С по requestId.'), {
      code:'ONE_C_RESULT_UNCERTAIN', status
    });
  }

  async function call1C(method, payload = {}, options = {}) {
    const session = options.session || sessionSnapshot();
    assertSession(session);
    const diagnosticRequest=window.ITUS_DIAGNOSTICS_CLIENT?.start(method);
    const diagnosticSuccess=(data,status=200)=>{window.ITUS_DIAGNOSTICS_CLIENT?.success(diagnosticRequest,status);return data;};
    window.ITUS_WORKTIME?.validateRequest(method, payload);
    const base = String(CONFIG.apiBase || '').replace(/\/+$/, '');
    if (!base) throw new Error('Не заполнен ONE_C_API_BASE_URL');
    const controller = new AbortController();
    sessionRequests.add(controller);
    let timer;
    const needsConfirmation = confirmedWriteRoutes.has(method);
    let awaitingWriteReply = false;
    let responseStatus = 0;
    const headers = { 'Content-Type': 'application/json; charset=utf-8', 'X-ITUS-Request-Id': options.requestId || requestId() };
    if (CONFIG.token) headers['X-ITUS-Token'] = CONFIG.token;
    if(options.manual)headers['X-ITUS-Retry']='checked';
    const envelope = {
      ...authPayload(), max: maxContext(), miniApp: 'ITUS', version: CONFIG.version,
      ...options.envelopeContext, ...payload,
      requestId: headers['X-ITUS-Request-Id'], timestamp: options.timestamp || nowIso()
    };
    try {
      window.ITUS_WORKTIME?.record(method, payload);
      const media=mediaClient(session),file=envelope.entry?.file||envelope.file;
      if(options.envelopeContext&&media&&/\/(acceptance|defects)\/complete$/.test(method))await media.connect();
      if(file?.transport==='s3'){
        if(!media)throw Object.assign(new Error('Обновите приложение для отправки крупных файлов'),{code:'MEDIA_CLIENT_MISSING',status:503});
        return diagnosticSuccess(await media.send(method,envelope,{signal:controller.signal,manual:options.manual}));
      }
      if(options.envelopeContext && /\/(acceptance|defects)\/complete$/.test(method) && media?.connected()){
        const job=await media.completion(method,envelope,[],controller.signal);
        return diagnosticSuccess(await media.wait(job,{signal:controller.signal,manual:options.manual}));
      }
      if(options.envelopeContext && media?.connected())Object.assign(headers,media.headers());
      const video=window.ITUS_VIDEO_TRANSPORT?.encode(method,{clientBotId:state.clientBotId,serviceBotId:state.serviceBotId,...envelope});
      if((envelope.file?.contentBlob || envelope.entry?.file?.contentBlob) && !video)throw Object.assign(new Error('Обновите приложение: транспорт видео ещё не загружен'),{code:'VIDEO_TRANSPORT_UNAVAILABLE',status:400});
      timer=setTimeout(()=>controller.abort(),video?20*60*1000:CONFIG.timeoutMs);
      if(video)headers['Content-Type']=video.contentType;
      const requestOptions={method:'POST',headers,body:video?.body||JSON.stringify(envelope),signal:controller.signal};
      const connection=window.ITUS_CONNECTION_CLIENT;
      if(needsConfirmation && navigator.onLine === false)throw Object.assign(new Error('Нет подключения к интернету'),{code:'OFFLINE'});
      awaitingWriteReply = needsConfirmation;
      const response = await (connection?.supports(method)&&!video?connection.request(method,base+method,requestOptions):fetch(base+method,requestOptions));
      responseStatus = response.status;
      awaitingWriteReply = needsConfirmation && (response.ok || response.status >= 500 || response.status === 408);
      const raw = (await readApiResponse(response,method,payload)).replace(/^\uFEFF/, '');
      assertSession(session);
      let data;
      try { data = raw ? JSON.parse(raw) : {}; }
      catch { throw Object.assign(new Error(response.status === 404 ? `Метод ${method} не найден на сервере 1С (404). Файл не отправлен.` : '1С вернула не JSON'), { code: 'BAD_JSON', status: response.status }); }
      if (awaitingWriteReply && (typeof data?.success !== 'boolean' || (response.status !== 200 && data.success))) throw unconfirmedWrite(responseStatus);
      awaitingWriteReply = false;
      if (!response.ok || data?.success === false) {
        const err = data?.error || {};
        if(response.status===401&&err?.code==='DEVICE_REQUIRED'&&media&&!options.mediaRenewed){
          await media.connect({force:true});assertSession(session);
          return call1C(method,payload,{...options,session,requestId:headers['X-ITUS-Request-Id'],timestamp:envelope.timestamp,mediaRenewed:true});
        }
        const message = apiErrorMessage(err) || apiErrorMessage(data?.message)
          || (response.status === 404 ? `Метод ${method} не найден в 1С (404)` : `HTTP ${response.status}`);
        const code = typeof err === 'object' && !Array.isArray(err) ? err.code : '';
        throw Object.assign(new Error(message), { code: code || 'ONE_C_ERROR', status: response.status, details: err?.details });
      }
      connectionStatus('ok', window.ITUS_REVIEW_MODE ? 'Проверочный режим · без соединения с 1С' : `1С доступна · ${new Date().toLocaleTimeString('ru-RU', {hour:'2-digit', minute:'2-digit'})}`);
      if(method==='/auth/max')window.ITUS_DIAGNOSTICS_CLIENT?.acceptToken(response.headers?.get?.('X-ITUS-Diagnostics-Token'));
      return diagnosticSuccess(data,response.status);
    } catch (error) {
      if (!sessionCurrent(session)) throw sessionError();
      if (awaitingWriteReply) error = unconfirmedWrite(responseStatus);
      if (error.name === 'AbortError') error = Object.assign(new Error('Истекло время ожидания ответа 1С'), { code: 'TIMEOUT' });
      error.diagnostic = errorDiagnostic(error, { route:method, requestId:headers['X-ITUS-Request-Id'] });
      window.ITUS_DIAGNOSTICS_CLIENT?.failure(diagnosticRequest,error);
      window.ITUS_CONNECTION_CLIENT?.failed(method,error);
      if(needsWriteReconciliation(error.code))connectionStatus(error.status>0?'ok':'error','Результат записи в 1С требует сверки');
      else if(error.status>0)connectionStatus('ok',`1С ответила · ошибка операции HTTP ${error.status}`);
      else connectionStatus('error', navigator.onLine === false ? 'Нет подключения к интернету' : 'Последний запрос к 1С не выполнен');
      if (!options.silent) toast(`1С: ${error.message}`, true);
      throw error;
    } finally {
      clearTimeout(timer);
      sessionRequests.delete(controller);
    }
  }

  function mergeOrder(mapped) {
    const index = state.orders.findIndex(o => o.id === mapped.id || o.orderRef === mapped.orderRef);
    if (index < 0) state.orders.push(mapped);
    else {
      const local = state.orders[index];
      state.orders[index] = { ...local, ...mapped,
        _acceptance: local._acceptance, _checklist: local._checklist,
        _defectSheet: local._defectSheet, _quality: local._quality };
    }
  }

  async function initialize({readOnlyRecovery=false}={}) {
    if (!state.userId) return render();
    const session = sessionSnapshot();
    state.loading = true; state.error = ''; render();
    try {
      if(ENVIRONMENTS)await ENVIRONMENTS.load();
      assertSession(session);
      const auth = await call1C('/auth/max', authPayload(), {silent:true,session});
      assertSession(session);
      // Альфа-Авто может вернуть data как массив блоков: [{user:[...]},{availableTabs:[...]}].
      // Сначала объединяем эти блоки, чтобы имя, роль и вкладки не терялись.
      const authData = Array.isArray(auth.data)
        ? Object.assign({}, ...auth.data.filter(item => item && typeof item === 'object' && !Array.isArray(item)))
        : (auth.data || {});
      // Идентификаторы ботов являются частью авторизации и приходят из 1С.
      // Не используем константы приложения: новая авторизация всегда заменяет значения сессии.
      const botSources = [authData, auth, authData.max, auth.max].filter(item => item && typeof item === 'object');
      state.clientBotId = String(botSources.map(item => item.clientBotId).find(value => value != null) || '').trim();
      state.serviceBotId = String(botSources.map(item => item.serviceBotId).find(value => value != null) || '').trim();
      state.user = API.normalizeUser(auth.user || authData.user || authData.profile || authData.employee || auth.employee || authData || auth);
      const identity = [authData.user,auth.user,authData.profile,authData.employee,auth.employee,authData,auth]
        .map(API.normalizeUser).find(candidate => candidate?.name);
      if (identity?.name) state.user = {...state.user, name:identity.name};
      const tabs = auth.availableTabs || authData.availableTabs || auth.data?.find?.(item => Array.isArray(item?.availableTabs))?.availableTabs;
      const roleCode = String(state.user?.roleName || '').trim().toLowerCase();
      const roleLabel = String(state.user?.role || '').trim().toLowerCase();
      const isAdmin = roleCode === 'admin' || roleCode === 'administrator'
        || (!roleCode && ['admin','administrator','администратор'].includes(roleLabel));
      // 1C explicitly grants administrators every section and may return [] for tabs.
      if (isAdmin) state.views = { ...ALL_VIEWS };
      else if (CONFIG.enforceTabs) {
        state.views = Object.fromEntries(Object.entries(ALL_VIEWS).filter(([key]) => Array.isArray(tabs) && tabs.includes(key)));
      } else state.views = { ...ALL_VIEWS };
      state.chatCapabilities={replies:authData.chatCapabilities?.internal?.replies===true,reactions:API.reactionCodesSupported(authData.chatCapabilities?.internal),reactionEncoding:authData.chatCapabilities?.internal?.reactionEncoding||''};
      state.updateCheckReady=true;
      void appUpdater?.check({login:!readOnlyRecovery});
      void window.ITUS_CHAT_PREFERENCES_CLIENT?.load();
      if (!Object.keys(state.views).length) { state.initialized = true; return; }
      void mediaClient(session)?.connect().catch(error=>{if(sessionCurrent(session))console.warn('Media session:',error.code||'MEDIA_UNAVAILABLE');});
      await loadOrders(false);
      await refreshQueuedOperations();
      assertSession(session);
      state.initialized = true;
      if(!readOnlyRecovery)scheduleQueueResume();
      startPolling();
      void startNativePush();
      void syncExistingWebPush();
      if (!readOnlyRecovery || pendingPushTarget?.type === 'defect_complete') await applyPendingPushTarget();
    } catch (error) {
      if (sessionCurrent(session)) {if(!error.diagnostic)window.ITUS_DIAGNOSTICS_CLIENT?.appFailure(error,'initialize');state.error = `Не удалось подключиться к 1С: ${error.message}`;}
    } finally {
      if (sessionCurrent(session)) {
        state.loading=false;
        if(readOnlyRecovery&&!state.error&&state.view==='chat'&&messenger){renderUser();renderTabs();renderNotifications();await messenger.recoverVisibleReads();}
        else render();
      }
    }
  }

  async function resumeInterruptedDefectRead() {
    const saved = interruptedDefectRead;
    interruptedDefectRead = null;
    if (!saved || !saved.current()) return false;
    await openPushTarget(saved.target);
    if (interruptedDefectRead) throw Object.assign(new Error('Ожидаем подключения для открытия дефектовки'),{code:'NETWORK_RECOVERY_PENDING'});
    return true;
  }

  async function recoverConnectionReads() {
    if(!state.userId||state.loading)return false;
    const session=sessionSnapshot();
    if(!state.initialized||state.error){
      await initialize({readOnlyRecovery:true});assertSession(session);
      if(state.error||!state.initialized)throw Object.assign(new Error('Ожидаем восстановления подключения'),{code:'NETWORK_RECOVERY_PENDING'});
      await resumeInterruptedDefectRead();
      return true;
    }
    if(interruptedDefectRead){
      if(state.busy)return false;
      if(await resumeInterruptedDefectRead())return true;
    }
    if(!$('overlay').classList.contains('hidden')||state.busy){
      await call1C('/orders/list',{status:'active'},{silent:true});assertSession(session);return true;
    }
    await loadOrders(false);assertSession(session);
    if(state.view==='chat')return messenger?.recoverVisibleReads?.();
    const editing=document.activeElement?.matches?.('input,textarea,select,[contenteditable="true"]');
    if($('overlay').classList.contains('hidden')&&!editing&&!state.busy)render();
    return true;
  }

  async function loadOrders(notify = true) {
    const response = await call1C('/orders/list', { status: 'active' }, { silent: !notify });
    const old = state.orders;
    state.orders = API.extractOrders(response).map(API.mapOrder).filter(o => o.id);
    state.orders = state.orders.map(order => {
      const local = old.find(x => x.id === order.id || x.orderRef === order.orderRef);
      return local ? { ...local, ...order, _acceptance: local._acceptance, _checklist: local._checklist, _defectSheet: local._defectSheet, _quality: local._quality } : order;
    });
    if (!state.orders.some(o => o.id === state.selectedOrderId)) state.selectedOrderId = state.orders[0]?.id || '';
    if (notify) toast('Список заказ-нарядов обновлён');
  }

  async function readOrder(orderRef, session) {
    const response = await call1C('/orders/get', {orderRef,orderId:orderRef}, {silent:true,session});
    return API.mapOrder(response.order || response.data?.order || response.data || response);
  }

  async function loadSingleOrder(orderRef, {select = true} = {}) {
    const selection=select?++orderSelectionRevision:null;
    if(select){orderLoadingRef=String(orderRef);const known=state.orders.find(item=>String(item.orderRef||item.id)===String(orderRef));if(known)state.selectedOrderId=known.id;render();}
    try{
    const mapped = await readOrder(orderRef, sessionSnapshot());
    if (mapped.id) { mergeOrder(mapped); if (select&&selection===orderSelectionRevision) state.selectedOrderId = mapped.id; }
    return mapped;
    }finally{if(select&&selection===orderSelectionRevision){orderLoadingRef='';render();}}
  }

  const visibleOrderRefresh=window.ITUS_ORDER_READ_REFRESH?.create({
    current:()=>({ref:currentOrder()?.orderRef||currentOrder()?.id,scope:state.userId?sessionSnapshot().scope+'|'+sessionSnapshot().generation:''}),
    allowed:()=>Boolean(state.userId&&state.initialized&&!state.loading&&!state.busy&&!document.hidden&&['mp','executor','tech'].includes(state.view)&&$('overlay').classList.contains('hidden')&&!document.activeElement?.matches?.('input,textarea,select,[contenteditable="true"]')),
    load:ref=>loadSingleOrder(ref,{select:false}),paint:()=>render()
  });
  document.addEventListener('visibilitychange',()=>{if(!document.hidden)void visibleOrderRefresh?.refresh();});
  window.addEventListener('focus',()=>{void visibleOrderRefresh?.refresh();});

  function renderAuth() {
    if ($('botUnread')) $('botUnread').hidden = true;
    $('tabs').innerHTML = '';
    $('notifications').innerHTML = '';
    $('userPanel').innerHTML = '<div class="avatar">ID</div><div class="user-meta"><div class="user-name">Вход</div><div class="user-role">MAX ID или QR</div></div>';
    $('app').innerHTML = `<div class="card"><h2>Вход в I-MAX</h2><p class="muted">ID пользователя MAX передаётся в каждом JSON-запросе и используется 1С для проверки прав и записи автора действия.</p><label for="authUserId">ID пользователя MAX</label><input id="authUserId" inputmode="numeric" autocomplete="off" placeholder="Только цифры"><div class="grid two"><button class="primary" data-action="login">Войти по ID</button><button data-action="scan-auth-qr">Считать QR-код</button></div></div>`;
  }

  function renderUser() {
    const badge = $('botUnread');
    const unread = Number(state.unreadMessages);
    if (badge) {
      badge.hidden = !Number.isFinite(unread) || unread <= 0;
      badge.textContent = Number.isFinite(unread) ? String(unread) : '';
      badge.setAttribute('aria-label', 'Непрочитанные сообщения: ' + (Number.isFinite(unread) ? unread : 0));
    }
    // После успешной авторизации в шапке показываем имя из ответа 1С.
    // Идентификатор нужен только для обмена и не должен занимать место имени.
    const name = state.user?.name || 'Сотрудник';
    const roleLabels = {master:'Мастер-приёмщик',executor:'Исполнитель',tech:'Технолог',admin:'Администратор'};
    const roleCode = String(state.user?.roleName || '').toLowerCase();
    const role = (state.user?.role && !/^[a-z0-9_-]+$/i.test(String(state.user.role)))
      ? state.user.role
      : (roleLabels[roleCode] || state.user?.role || (state.loading ? 'Подключение к 1С' : 'Авторизованный пользователь'));
    $('userPanel').innerHTML = `<div class="avatar">${esc((name || 'И').slice(0,1).toUpperCase())}</div><div class="user-meta"><div class="user-name">${esc(name)}</div><div class="user-role">${esc(role)}</div></div>`;
  }

  function renderTabs() {
    const badge=$('environmentBadge');if(badge)badge.textContent=ENVIRONMENTS?.label||'';
    const keys=Object.keys(state.views).filter(k=>k!=='clients'&&k!=='chat');
    if(state.views.clients||state.views.chat)keys.push('chat');
    $('tabs').innerHTML = keys.map(key => `<button class="tab ${state.view === key ? 'active' : ''}" data-action="view" data-view="${key}" title="${escAttr(VIEW_TITLES[key])}" aria-label="${escAttr(VIEW_TITLES[key])}"><img class="nav-icon" src="${NAV_ICONS[key]}" alt="" aria-hidden="true">${key === 'chat' ? `<span id="botUnread" class="chat-unread-dot" aria-label="Непрочитанные сообщения: ${Number(state.unreadMessages) || 0}" ${Number(state.unreadMessages) > 0 ? '' : 'hidden'}>${Number(state.unreadMessages) || ''}</span>` : ''}</button>`).join('');
  }

  function renderNotifications() {
    const events = state.notifications.filter(event => event.type !== 'new_messages');
    $('notifications').innerHTML = events.map(event => `<div class="notice" role="status"><strong>${esc(event.title)}</strong>${event.message ? `<div>${esc(event.message)}</div>` : ''}<div class="notice-actions"><button data-action="open-notification" data-event="${escAttr(event.eventId)}">Открыть</button><button class="secondary" data-action="dismiss-notification" data-event="${escAttr(event.eventId)}">Закрыть</button></div></div>`).join('');
  }

  function normalizedNotificationType(value) {
    const compact = String(value || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
    const aliases = {
      'executor_assigned': 'executor_assigned',
      'executorassigned': 'executor_assigned',
      'назначен_исполнитель': 'executor_assigned',
      'назначение_исполнителя': 'executor_assigned',
      'new_message': 'new_messages',
      'new_messages': 'new_messages',
      'new_message': 'new_messages',
      'executor_changed': 'executor_changed',
      'task_assigned': 'task_assigned',
      'quality_control_requested': 'quality_control_requested'
    };
    return aliases[compact] || compact;
  }

  function viewForCurrentUser() {
    const role = String(state.user?.roleName || state.user?.role || '').trim().toLowerCase();
    const candidates = role.includes('исполн') || role === 'executor' ? ['executor', 'orders']
      : role.includes('техн') || role === 'tech' ? ['tech', 'orders']
      : role.includes('мастер') || role.includes('прием') || role === 'master' || role === 'mp' ? ['mp', 'orders']
      : ['orders'];
    return candidates.find(view => state.views[view]) || 'orders';
  }

  function messagesRead({previousUnread, remainingUnread, totalUnread}) {
    state.unreadRevision++;
    if (typeof totalUnread === 'number' && Number.isFinite(totalUnread) && totalUnread >= 0) state.unreadMessages = totalUnread;
    else if (state.unreadMessages !== null) state.unreadMessages = Math.max(0, state.unreadMessages - Math.max(0, previousUnread - remainingUnread));
    state.notifications = state.notifications.filter(e => e.type !== 'new_messages');
    renderUser(); renderNotifications();
    // An older in-flight poll cannot restore the count from before this read receipt.
    if (!state.polling) void pollNotifications();
  }

  function render() {
    const badge=$('environmentBadge');if(badge)badge.textContent=ENVIRONMENTS?.label||'';
    document.body?.classList.toggle('messenger-view', state.view === 'chat' && Boolean(state.userId));
    if (state.view !== 'chat') messenger?.leave();
    if (!state.userId) return renderAuth();
    renderUser(); renderTabs(); renderNotifications();
    if (state.loading) return $('app').innerHTML = '<div class="card loading"><span class="spinner"></span><div><h2>Подключение к 1С</h2><span class="tiny">Получаем пользователя и доступные заказ-наряды</span></div></div>';
    if (state.error) return $('app').innerHTML = `<div class="card"><h2>Нет подключения к 1С</h2><p class="muted">${esc(state.error)}</p><div class="grid two"><button data-action="retry-init">Повторить</button><button data-action="settings">Настройки</button></div></div>`;
    if (!Object.keys(state.views).length) return $('app').innerHTML = '<div class="card"><h2>Нет доступных разделов</h2><p>Обратитесь к администратору 1С для назначения прав.</p><button data-action="logout">Выйти</button></div>';
    if (state.view === 'chat' && messenger) { messenger.enter(); return; }
    if(orderLoadingRef&&['mp','executor','tech'].includes(state.view))return $('app').innerHTML='<div class="card loading"><span class="spinner"></span>Загружаем выбранный заказ-наряд…</div>';
    const renderers = { orders: renderOrdersView, mp: renderMpView, executor: renderExecutorView, tech: renderTechView, clients: renderClientsView, chat: renderChatView };
    $('app').innerHTML = (renderers[state.view] || renderOrdersView)();
  }

  function orderCard(order) {
    const act = knownAcceptance(order);
    const indicator = act.exists === true ? 'present' : act.exists === false ? 'absent' : 'unknown';
    const label = act.exists === true ? (act.completed ? 'Акт приёма: завершён' : 'Акт приёма: создан') : act.exists === false ? 'Акт приёма: не создан' : 'Акт приёма: статус не передан 1С';
    return `<button class="order ${state.selectedOrderId === order.id ? 'active' : ''}" data-action="select-order" data-ref="${escAttr(order.orderRef || order.id)}"><div class="row"><b>ЗН ${esc(order.num)} · ${esc(order.plate)}</b><span class="badge ${statusClass(order.status)}">${esc(order.status)}</span></div><div class="tiny">${esc(order.car)} · ${esc(order.client)}</div><div class="tiny">Исполнитель: ${esc(order.executor)} · дефекты: ${Number(order.counters?.defects || order.defects?.length || 0)}</div><div class="tiny">${label}</div><span class="order-act-dot ${indicator}" title="${label}" aria-label="${label}"></span></button>`;
  }

  function acceptanceEvidenceKey(order) {
    return ['itus.acceptance.v1',CONFIG.apiBase,state.userId,order?.orderRef || order?.id || ''].join('|');
  }
  function knownAcceptance(order) {
    let saved = {};
    try { saved = JSON.parse(localStorage.getItem(acceptanceEvidenceKey(order)) || '{}'); } catch {}
    const completed = typeof order?.acceptanceCompleted === 'boolean' ? order.acceptanceCompleted : (order?.acceptanceExists===false ? false : saved.completed === true);
    const documentRef = order?.acceptanceDocumentRef || order?._acceptance?.documentRef || (order?.acceptanceExists===false ? '' : saved.documentRef) || '';
    const exists = completed || documentRef ? true : (typeof order?.acceptanceExists === 'boolean' ? order.acceptanceExists : (saved.exists === true ? true : null));
    return {exists,completed,documentRef};
  }
  function rememberAcceptance(order, patch) {
    if (!order) return;
    const evidence = {...knownAcceptance(order),...patch};
    if(typeof evidence.exists==='boolean') order.acceptanceExists=evidence.exists;
    if(typeof evidence.completed==='boolean') order.acceptanceCompleted=evidence.completed;
    if(evidence.documentRef) order.acceptanceDocumentRef=evidence.documentRef;
    try { localStorage.setItem(acceptanceEvidenceKey(order),JSON.stringify(evidence)); } catch {}
  }

  const operationQueue = window.ITUS_OPERATION_QUEUE?.create({
    context: sessionSnapshot,
    snapshot: () => ({...authPayload(),max:maxContext(),miniApp:'ITUS',version:CONFIG.version,clientBotId:state.clientBotId,serviceBotId:state.serviceBotId}),
    guard: (operation, session) => assertSession(session, operation.scope),
    sender: (operation, session, options) => call1C(operation.method, operation.body, { silent:true, requestId:operation.requestId, timestamp:operation.createdAt, envelopeContext:operation.envelopeContext, session,manual:options?.manual })
  });
  const queueScope = () => [String(CONFIG.apiBase || ''), String(CONFIG.publicBase || ''), String(state.userId || '')].join('|');

  async function refreshQueuedOperations() {
    if (!operationQueue || !state.userId) return;
    const session = sessionSnapshot();
    try {
      const items = await operationQueue.list(session.scope);
      assertSession(session, session.scope);
      state.queuedOperations = items.map(operation => ({
        id:operation.id, requestId:operation.requestId, kind:operation.kind, status:operation.status, error:operation.error, documentKey:operation.documentKey,
        orderRef:String(operation.body?.orderRef || operation.body?.orderId || '')
      }));
      void messenger?.refreshOutbox?.();
    } catch { if (sessionCurrent(session)) state.queuedOperations = []; }
  }

  function queuedOperationsStatus(order) {
    const refs = new Set([order?.id, order?.orderRef].filter(Boolean).map(String));
    const operations = state.queuedOperations.filter(operation => refs.has(operation.orderRef));
    if (!operations.length) return '';
    const rejected = operations.find(operation => operation.status === 'invalid' || operation.status === 'failed');
    const attachments = operations.filter(operation => operation.kind === 'entry').length;
    const detail = rejected ? 'Ошибка отправки — откройте технический отчёт' : `Ожидание подтверждения 1С: вложений ${attachments}`;
    return `<div class="notice" role="status"><strong>Сохранённая очередь</strong><div>${esc(detail)}</div><button data-action="show-operation-queue">Открыть очередь</button></div>`;
  }

  async function showOperationQueue() {
    await refreshQueuedOperations();
    const items = state.queuedOperations;
    const rows = items.map(item => {
      const needsReport = ['failed','invalid'].includes(item.status);
      const uncertain = needsWriteReconciliation(item.error);
      const status = uncertain ? 'Требуется сверка в 1С' : needsReport ? 'Требуется проверка' : 'Ожидает подтверждения 1С';
      return `<div class="entry"><strong>${item.kind==='complete' ? 'Завершение документа' : item.kind==='chat' ? 'Сообщение чата' : 'Запись или вложение'}</strong><div data-media-progress="${escAttr(item.requestId)}">${status}</div>${needsReport ? `<button data-action="open-operation-report" data-operation-id="${escAttr(item.id)}">${uncertain ? 'Отчёт для сверки' : 'Отчёт и повтор'}</button>` : ''}</div>`;
    }).join('');
    showSheet('Неотправленные операции', `Сохранено на устройстве: ${items.length}`, rows || '<p>Все операции подтверждены.</p>');
    scheduleQueueResume();
  }

  async function openOperationReport(id) {
    const session=sessionSnapshot(), operation=await operationQueue.get(id);
    assertSession(session, operation?.scope);
    if (!operation || operation.scope!==session.scope) return toast('Сохранённый пакет не найден',true);
    showQueuedOperationError({operation,queueStatus:operation.status,code:operation.error,diagnostic:operation.diagnostic,status:operation.diagnostic?.status},{open:true});
  }

  function showQueuedOperationError(error,{open=false}={}) {
    if (error?.queuePaused) return;
    if (error?.code === 'QUEUE_BUSY') { scheduleQueueResume(Math.max(1000, Number(error.leaseUntil || Date.now()+1000)-Date.now()+100)); return; }
    const operation = error?.operation;
    if (!operation) throw error;
    state.failedOperationId = operation.id;
    state.failedOperationReport = diagnosticReport(errorDiagnostic(error, {
      route:operation.method, requestId:operation.requestId, clientEntryId:operation.clientEntryId, attempt:operation.attempts,
      operationKind:operation.kind, attachmentType:operation.body?.entry?.type
    }));
    if(!open){toast('Отправка не подтверждена. Пакет сохранён; отчёт доступен в очереди.',true);return;}
    const report = `<details><summary>Технический отчёт без данных вложения</summary><pre>${esc(state.failedOperationReport)}</pre></details><button data-action="copy-operation-report">Скопировать отчёт</button>`;
    if(needsWriteReconciliation(error.code||operation.error)){
      showSheet('Нужна сверка с 1С','Пакет сохранён. Повтор может создать дубль, поэтому отправка остановлена до проверки результата.',report);return;
    }
    if (error.queueStatus === 'invalid') {
      showSheet('Проверьте данные', '1С отклонила пакет с кодом HTTP 422. Автоматический повтор остановлен.', `${report}<button class="primary" data-action="retry-failed-operation">Повторить после проверки данных</button>`);
      return;
    }
    showSheet('Не удалось подтвердить отправку', 'Пакет сохранён на устройстве. Автоматические попытки остановлены.', `${report}<button class="primary" data-action="retry-failed-operation">Повторить</button>`);
  }

  async function copyOperationReport() {
    if (!state.failedOperationReport) return toast('Отчёт об ошибке не найден', true);
    try {
      if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(state.failedOperationReport);
      else {
        const area = document.createElement('textarea'); area.value = state.failedOperationReport;
        area.setAttribute('readonly', ''); area.style.position = 'fixed'; area.style.opacity = '0'; document.body.append(area);
        area.select(); document.execCommand('copy'); area.remove();
      }
      toast('Отчёт скопирован');
    } catch { toast('Не удалось скопировать отчёт', true); }
  }

  async function sendQueuedOperation(definition, { manual = false } = {}) {
    if (!operationQueue) throw new Error('Очередь отправки недоступна');
    const operation = await operationQueue.prepare(definition);
    await refreshQueuedOperations();
    try { return await operationQueue.run(operation.id, { manual }); }
    catch (error) { showQueuedOperationError(error); throw error; }
    finally { await refreshQueuedOperations(); }
  }

  async function retryFailedOperation() {
    const session = sessionSnapshot();
    const id = state.failedOperationId;
    if (!id || !operationQueue) return toast('Сохранённый пакет не найден', true);
    try {
      const operation = await operationQueue.get(id); assertSession(session,operation?.scope);
      if (!operation || operation.scope!==session.scope) throw sessionError();
      if (operation.kind === 'complete') {
        if (!await runQueuedDocumentCompletion(operation.documentKey,operation,{manual:true})) return;
      } else {
        const response=await operationQueue.run(id, { manual:true }); assertSession(session,session.scope);
        if(operation.kind==='chat') await messenger?.confirmedOutbox?.(operation,response);
      }
      assertSession(session,session.scope);
      state.failedOperationId = ''; state.failedOperationReport = '';
      closeSheet();
      await resumeSavedOperations(); assertSession(session,session.scope);
      const orderRef=operation.body?.orderRef || operation.body?.orderId;
      if (orderRef) await loadSingleOrder(orderRef,{select:false});
      render(); toast('Отправка подтверждена');
    } catch (error) {
      showQueuedOperationError(error);
    }
  }

  async function resumeSavedOperations() {
    if (!operationQueue || !state.userId || loggingOut || navigator.onLine===false) return;
    const session=sessionSnapshot();
    if (queueResumeJob?.session.generation===session.generation) return queueResumeJob.promise;
    const promise = (async () => {
    const operations = await operationQueue.list(session.scope); assertSession(session,session.scope);
    const ordered = operations.slice().sort((a, b) => Number(a.kind === 'complete') - Number(b.kind === 'complete'));
    const resumeOne = async operation => {
      assertSession(session,session.scope);
      if (!['entry','complete','chat'].includes(operation.kind) || !['pending','sending'].includes(operation.status)) return;
      if (operation.kind === 'complete' && (await operationQueue.list(session.scope)).some(item => item.kind === 'entry' && item.documentKey === operation.documentKey)) return;
      try {
        if (operation.kind==='complete') await runQueuedDocumentCompletion(operation.documentKey,operation);
        else {
          const response=await operationQueue.run(operation.id);
          assertSession(session,session.scope);
          if(operation.kind==='chat') await messenger?.confirmedOutbox?.(operation,response);
        }
        assertSession(session,session.scope);
      } catch (error) { if (error.queuePaused) throw error; if(error.code!=='QUEUE_NOT_FOUND') showQueuedOperationError(error); }
    };
    await Promise.all(ordered.filter(operation=>operation.kind!=='complete').map(resumeOne));
    for(const operation of ordered.filter(operation=>operation.kind==='complete')) await resumeOne(operation);
    assertSession(session,session.scope);
    await refreshQueuedOperations();
    })().catch(error => {
      if(sessionCurrent(session)) {
        if(error.queuePaused) scheduleQueueResume(250);
        else console.warn('Queue resume:',error.code || 'QUEUE_ERROR');
      }
    }).finally(()=>{ if(queueResumeJob?.promise===promise) queueResumeJob=null; });
    queueResumeJob={session,promise}; return promise;
  }

  function scheduleQueueResume(delay=0) {
    if (!state.userId || loggingOut || navigator.onLine===false) return;
    const at=Date.now()+Math.max(0,delay);
    if(queueResumeTimer && queueResumeAt<=at) return;
    clearTimeout(queueResumeTimer); queueResumeAt=at;
    const session=sessionSnapshot();
    queueResumeTimer=setTimeout(()=>{queueResumeTimer=null;queueResumeAt=0;if(sessionCurrent(session)) void resumeSavedOperations();},Math.max(0,delay));
  }

  function orderSearchText(order) {
    return [order.num, order.plate, order.car, order.client, order.status].join(' ').toLowerCase();
  }

  function filterRenderedOrderList(value = state.search) {
    const query = String(value || '').toLowerCase().trim();
    const rows = document.querySelectorAll?.('[data-order-search-text]') || [];
    let matches = 0;
    rows.forEach(row => {
      const visible = !query || String(row.dataset.orderSearchText || '').includes(query);
      row.hidden = !visible;
      if (visible) matches += 1;
    });
    const empty = $('orderSearchEmpty');
    if (empty) empty.hidden = matches > 0;
  }

  function renderOrderList() {
    const query = state.search.toLowerCase().trim();
    const orders = state.orders;
    const matching = orders.filter(order => !query || orderSearchText(order).includes(query));
    const rows = orders.map(order => `<div data-order-search-text="${escAttr(orderSearchText(order))}"${!query || orderSearchText(order).includes(query) ? '' : ' hidden'}>${orderCard(order)}</div>`).join('');
    return `<div class="card"><label for="orderSearch">Поиск заказ-наряда</label><input id="orderSearch" value="${escAttr(state.search)}" placeholder="Номер ЗН, госномер или контрагент"><div class="grid two"><button data-action="search-orders">Найти в 1С</button><button data-action="scan-order-qr">Сканировать QR</button><button data-action="refresh-orders">Обновить из 1С</button></div></div>${orders.length ? `${rows}<div id="orderSearchEmpty" class="card empty"${matching.length ? ' hidden' : ''}>По указанному запросу заказ-наряды не найдены.</div>` : '<div class="card empty">1С не вернула доступные заказ-наряды.</div>'}`;
  }

  function renderSelectedCard() {
    if(orderLoadingRef)return '<div class="card loading"><span class="spinner"></span>Загружаем выбранный заказ-наряд…</div>';
    const order = currentOrder();
    if (!order) return '<div class="card empty">Выберите заказ-наряд для продолжения.</div>';
    const defectRef = order.defectDocumentRef || order._defectSheet?.documentRef;
    const defectCell = defectRef
      ? `<button class="stat stat-button" data-action="open-defect-chat" title="Открыть историю дефектовки"><span class="stat-label">Дефектовка</span><span class="stat-state is-present">✓ Создана</span><span class="stat-action-label">Открыть историю <span aria-hidden="true">›</span></span></button>`
      : `<div class="stat stat-information"><span class="stat-label">Дефектовка</span><b>Не создана</b><span class="stat-note">История появится после создания</span></div>`;
    const packageLabel = order.packageNumber ? `${order.packageNumber} · ${order.packageStatus}` : order.packageStatus;
    const mileage = order.mileage ? ` · Пробег: ${esc(order.mileage)} км` : '';
    return `<div class="card"><div class="row"><h2>ЗН ${esc(order.num)}</h2><span class="badge ${statusClass(order.status)}">${esc(order.status)}</span></div><p><b>${esc(order.car)}</b> · ${esc(order.plate)}${mileage}</p><p class="tiny">${esc(order.client)}${order.contact ? ` / ${esc(order.contact)}` : ''}</p>${order.reason ? `<p class="reason"><b>Причина обращения:</b><br>${esc(order.reason)}</p>` : ''}<div class="summary"><div class="stat stat-information"><span class="stat-label">Пост</span><b>${esc(order.post)}</b><span class="stat-note">Сведения из 1С</span></div><div class="stat stat-information"><span class="stat-label">Исполнитель</span><b>${esc(order.executor)}</b><span class="stat-note">Сведения из 1С</span></div><button class="stat stat-button" data-action="package-select" title="Посмотреть открытые пакеты и их состав"><span class="stat-label">Пакет УРВ</span><b>${esc(packageLabel)}</b><span class="stat-action-label">Смотреть пакеты <span aria-hidden="true">›</span></span></button>${defectCell}</div>${queuedOperationsStatus(order)}</div>`;
  }

  function renderOrdersView() {
    return renderOrderList() + renderSelectedCard() + (currentOrder() ? `<div class="card"><h2>Меню заказ-наряда</h2><div class="grid two"><button data-action="view" data-view="mp">Раздел МП</button><button data-action="view" data-view="executor">Исполнитель</button><button data-action="view" data-view="tech">Технолог</button><button data-action="view" data-view="clients">B2B с клиентом</button><button data-action="view" data-view="chat">Чат отделов</button><button data-action="load-order">Обновить карточку</button></div></div>` : '');
  }

  function acceptanceHasPhoto(order = currentOrder()) {
    const acceptanceEntries = order?._acceptance?.entries || [];
    return acceptanceEntries.some(entry => entry.type === 'photo' && entry.file);
  }

  function documentCompletionLocked(documentRef) {
    const ref=String(documentRef || '');
    if(!ref) return false;
    return state.queuedOperations.some(item=>item.kind==='complete' && item.documentKey===ref)
      || ['acceptance:'+ref,'defects:'+ref].includes(state.completionStatus?.key);
  }

  async function assertDocumentEditable(documentRef, session=sessionSnapshot()) {
    const operations=await operationQueue.list(session.scope); assertSession(session,session.scope);
    if(documentCompletionLocked(documentRef) || operations.some(item=>item.kind==='complete' && item.documentKey===String(documentRef))) {
      throw Object.assign(new Error('Завершение уже сохранено. Изменение документа недоступно; статус и отчёт находятся в очереди.'),{code:'DOCUMENT_COMPLETION_PENDING'});
    }
  }

  function processProgress(process, processKey) {
    if (processKey === '_acceptance') {
      const fields = (process.form?.fields || []).filter(field => field.required && /mileage|odometer|пробег/i.test(field.id));
      const questions = (process.survey?.questions || []).filter(question => question.required);
      const photoRequired = process.photo?.required !== false;
      const total = fields.length + questions.length + Number(photoRequired);
      const done = fields.filter(field => answered(process.values?.[field.id])).length
        + questions.filter(question => answered(process.answers?.[question.id])).length
        + Number(photoRequired && acceptanceHasPhoto());
      return { done, total, pct: total ? Math.round(done / total * 100) : 0 };
    }
    const fields = (process.form?.fields || []).filter(field => field.required);
    const questions = (process.survey?.questions || []).filter(question => question.required);
    const total = fields.length + questions.length;
    const fieldDone = fields.filter(field => answered(process.values?.[field.id])).length;
    const questionDone = questions.filter(question => answered(process.answers?.[question.id])).length;
    return { done: fieldDone + questionDone, total, pct: total ? Math.round((fieldDone + questionDone) / total * 100) : 0 };
  }

  function answered(value) {
    if (Array.isArray(value)) return value.length > 0;
    return value !== undefined && value !== null && String(value).trim() !== '';
  }

    function renderField(processKey, field, process) {
        const disabled=documentCompletionLocked(process.documentRef)?' disabled':'';
        const value = process.values?.[field.id] ?? field.value ?? '';

        const isEmpty =
            value == null ||
            value === false ||
            String(value).trim() === '';

        const error = Boolean(
            field.required && (isEmpty || process.errors?.has(`field:${field.id}`))
        );

        const label = `${esc(field.label)}${field.required ? ' <span class="required">*</span>' : ''}${field.unit ? `, ${esc(field.unit)}` : ''}`;

        if (field.type === 'select') {
            return `<label>${label}</label><select class="${error ? 'field-error' : ''}" data-process-input="${processKey}" data-field="${escAttr(field.id)}"${disabled}><option value="">Выберите значение</option>${(field.options || []).map(option => `<option value="${escAttr(option.value)}" ${String(value) === String(option.value) ? 'selected' : ''}>${esc(option.label)}</option>`).join('')}</select>${error ? '<div class="error-text">Поле обязательно</div>' : ''}`;
        }

        const tag = field.type === 'textarea' ? 'textarea' : 'input';
        const type = (field.type === 'textarea' ? '' : ` type="${field.type}"`) + disabled;
        const inputId = `field-${processKey}-${field.id}`;
        const textControl = tag === 'textarea'
            ? `<textarea id="${inputId}"${type} class="${error ? 'field-error' : ''}" data-process-input="${processKey}" data-field="${escAttr(field.id)}" placeholder="${escAttr(field.placeholder ?? '')}">${esc(String(value ?? ''))}</textarea>`
            : `<input id="${inputId}"${type} class="${error ? 'field-error' : ''}" data-process-input="${processKey}" data-field="${escAttr(field.id)}" placeholder="${escAttr(field.placeholder ?? '')}" value="${escAttr(String(value ?? ''))}">`;

        return `<label>${label}</label>${textControl}${error ? '<div class="error-text">Поле обязательно</div>' : ''}`;
    }

  function renderQuestion(processKey, question, process) {
    const disabled=documentCompletionLocked(process.documentRef)?' disabled':'';
    const value = process.answers?.[question.id];
    const done = answered(value);
    const error = process.errors?.has(`question:${question.id}`);
    const heading = `<div class="question-title">${esc(question.text)}${question.required ? ' <span class="required">*</span>' : ''}</div>${question.hint ? `<div class="tiny">${esc(question.hint)}</div>` : ''}`;
    if (['text','textarea','number'].includes(question.type)) {
      const tag = question.type === 'textarea' ? 'textarea' : 'input';
      const type = (question.type === 'textarea' ? '' : ` type="${question.type}"`) + disabled;
      const inputId = `question-${processKey}-${question.id}`;
      const textControl = tag === 'textarea'
        ? `<textarea id="${inputId}"${type} data-process-answer="${processKey}" data-question="${escAttr(question.id)}">${esc(value || '')}</textarea>`
        : `<input id="${inputId}"${type} data-process-answer="${processKey}" data-question="${escAttr(question.id)}" value="${escAttr(value || '')}">`;
      return `<div class="question ${done ? 'done' : ''} ${error ? 'field-error' : ''}">${heading}${textControl}${error ? '<div class="error-text">Ответ обязателен</div>' : ''}</div>`;
    }
    const options = question.type === 'boolean' && !question.options.length ? [{value:'true',label:'Да'},{value:'false',label:'Нет'}] : question.options;
    if (question.type === 'select') return `<div class="question ${done ? 'done' : ''} ${error ? 'field-error' : ''}">${heading}<select data-process-answer="${processKey}" data-question="${escAttr(question.id)}"${disabled}><option value="">Выберите ответ</option>${options.map(option => `<option value="${escAttr(option.value)}" ${String(value) === String(option.value) ? 'selected' : ''}>${esc(option.label)}</option>`).join('')}</select>${error ? '<div class="error-text">Ответ обязателен</div>' : ''}</div>`;
    return `<div class="question ${done ? 'done' : ''} ${error ? 'field-error' : ''}">${heading}<div class="answers">${options.map(option => { const selected = Array.isArray(value) ? value.includes(option.value) : String(value ?? '') === String(option.value); return `<button class="answer ${selected ? 'selected' : ''}" data-action="answer-option" data-process="${processKey}" data-question="${escAttr(question.id)}" data-value="${escAttr(option.value)}" data-type="${question.type}"${disabled}>${selected ? '✓ ' : ''}${esc(option.label)}</button>`; }).join('')}</div>${error ? '<div class="error-text">Ответ обязателен</div>' : ''}</div>`;
  }

  function renderProcess(processKey, process, completeAction, completeLabel) {
    if (!process?.active) return '';
    const progress = processProgress(process, processKey);
    const hasContent = (process.form?.fields?.length || 0) + (process.survey?.questions?.length || 0) > 0;
    const completionKey = processKey === '_acceptance' ? `acceptance:${process.documentRef || ''}` : '';
    const completing = Boolean(completionKey) && state.completionKey === completionKey;
    const savedCompletion=state.queuedOperations.find(item=>item.kind==='complete' && item.documentKey===String(process.documentRef));
    const completionStatus = state.completionStatus?.key === completionKey ? state.completionStatus : savedCompletion ? {key:completionKey,stage:['failed','invalid'].includes(savedCompletion.status)?'error':'waiting'} : null;
    const completionText = completionStatus?.stage === 'saving' ? 'Сохраняем завершение…'
      : completionStatus?.stage === 'sending' ? `Отправка ${completionStatus.sent}/${completionStatus.total}…`
      : completionStatus?.stage === 'waiting' ? 'Ожидание отправки файлов…'
      : completionStatus?.stage === 'completing' ? 'Завершение…'
      : completionStatus?.stage === 'error' ? 'Ошибка отправки — откройте отчёт'
      : completing ? 'Подтверждаем отправку…' : '';
    const completionBusy = Boolean(completionStatus) && completionStatus.stage !== 'error';
    const completion = processKey === '_quality'
      ? `<div class="grid two quality-decision-actions"><button class="success" data-action="complete-quality" data-result="passed" ${!hasContent || state.busy ? 'disabled' : ''}>Выезд разрешен</button><button class="danger" data-action="complete-quality" data-result="failed" ${!hasContent || state.busy ? 'disabled' : ''}>Выезд запрещен</button></div>`
      : `<button class="primary" data-action="${completeAction}" ${!hasContent || state.busy || completionStatus || documentCompletionLocked(process.documentRef) ? 'disabled' : ''} aria-busy="${completionBusy || completing}">${completionText ? `${completionBusy || completing ? '<span class="spinner"></span> ' : ''}${esc(completionText)}` : esc(completeLabel)}</button>`;
    return `<div class="card" data-process-card="${processKey}"><div class="section-title"><div><h2>${esc(process.survey?.title || process.form?.title || 'Форма из 1С')}</h2><div class="tiny">Документ 1С: ${esc(process.documentRef || 'ссылка не возвращена')}</div></div><span data-process-progress class="badge ${progress.done === progress.total && progress.total ? 'ok' : 'warn'}">${progress.done}/${progress.total}</span></div>${process.form?.hint ? `<p class="muted">${esc(process.form.hint)}</p>` : ''}${process.survey?.hint ? `<p class="muted">${esc(process.survey.hint)}</p>` : ''}<div class="progress"><span data-process-bar style="width:${progress.pct}%"></span></div>${hasContent ? (process.form.fields.map(field => renderField(processKey, field, process)).join('') + process.survey.questions.map(question => renderQuestion(processKey, question, process)).join('')) : '<div class="empty">1С создала документ, но не вернула схему полей и вопросов. Продолжение заблокировано.</div>'}${processKey === '_acceptance' ? renderAcceptancePhoto(process) : ''}${completion}</div>`;
  }

  function renderAcceptancePhoto(process) {
    const done = acceptanceHasPhoto();
    const required = process.photo?.required !== false;
    return `<div class="question ${done ? 'done' : ''} ${!done && process.errors?.has('photo') ? 'field-error' : ''}"><div class="question-title">Фотография автомобиля${required ? ' <span class="required">*</span>' : ''}</div><p class="tiny">${done ? 'Фотография отправлена в 1С' : 'Добавьте фотографию или видео.'}</p><button data-action="open-acceptance-photo"${documentCompletionLocked(process.documentRef)?' disabled':''}>Добавить фото/видео</button>${!done && process.errors?.has('photo') ? '<div class="error-text">Отправьте хотя бы одну фотографию</div>' : ''}</div>`;
  }

  function updateProcessProgress(processKey) {
    if (processKey !== '_acceptance') return;
    const process = currentOrder()?.[processKey];
    if (!process) return;
    const card = document.querySelector(`[data-process-card="${processKey}"]`);
    if (!card) return;
    const progress = processProgress(process, processKey);
    const badge = card.querySelector('[data-process-progress]');
    badge.textContent = `${progress.done}/${progress.total}`;
    badge.classList.toggle('ok', progress.total > 0 && progress.done === progress.total);
    badge.classList.toggle('warn', !progress.total || progress.done !== progress.total);
    card.querySelector('[data-process-bar]').style.width = `${progress.pct}%`;
  }

  function renderMpView() {
    const order = currentOrder();
    if (!order) return renderSelectedCard();
    const act=knownAcceptance(order), locked=documentCompletionLocked(order._acceptance?.documentRef || act.documentRef);
    return renderSelectedCard() + `<div class="card"><h2>Действия МП</h2><div class="grid two"><button data-action="start-acceptance"${act.completed || locked ? ' disabled' : ''}>${act.completed ? 'Приём завершён' : locked ? 'Завершение приёма…' : 'Приём автомобиля'}</button><button data-action="open-defect-chat">Добавить дефект / фото / видео</button><button data-action="choose-post">Выбрать пост</button><button data-action="assign-executor">Назначить исполнителя</button><button data-action="request-quality">Запросить контроль качества</button></div></div>` + (act.completed ? '' : renderProcess('_acceptance', order._acceptance, 'complete-acceptance', 'Завершить приём'));
  }

  function renderExecutorView() {
    const order = currentOrder();
    if (!order) return renderSelectedCard();
    const packageReady = Boolean(order.packageRef) && !/закрыт|closed/i.test(order.packageStatus);
    const packageRunning = /в работе|работает|started|running/i.test(order.packageStatus);
    return renderSelectedCard() + `<div class="card"><h2>Действия исполнителя</h2><div class="grid two"><button data-action="start-executor-work">Начать работу</button><button data-action="open-defect-chat">Добавить дефект</button><button data-action="package-create">Создать пакет УРВ</button><button data-action="package-start" ${!packageReady || packageRunning ? 'disabled' : ''}>Старт</button><button data-action="package-pause" ${!packageReady || !packageRunning ? 'disabled' : ''}>Пауза</button><button data-action="package-close" ${!packageReady ? 'disabled' : ''}>Закрыть</button><button data-action="production">Выработка</button></div></div>` + renderProcess('_checklist', order._checklist, 'complete-checklist', 'Завершить контрольный лист');
  }

  function renderTechView() {
    const order = currentOrder();
    if (!order) return renderSelectedCard();
    return renderSelectedCard() + `<div class="card"><h2>Действия технолога</h2><div class="grid"><button data-action="start-quality">Выходной контроль</button><button data-action="service-history">История обслуживания</button></div></div>` + renderProcess('_quality', order._quality, 'complete-quality', 'Завершить выходной контроль');
  }

  function topicButton(topic, selected, type) {
    return `<button class="topic ${selected === topic.ref ? 'active' : ''} ${topic.common ? 'common' : ''}" data-action="select-${type}-topic" data-ref="${escAttr(topic.ref)}"><div class="topic-title"><span>${esc(topic.title)}${topic.common ? '<span class="topic-common-badge">Общий чат</span>' : ''}</span>${topic.unread ? `<span class="badge bad">${topic.unread}</span>` : ''}</div><div class="topic-preview">${esc(topic.subtitle || topic.lastMessage || 'Нет сообщений')}</div>${topic.orderNumber || topic.vehiclePlate ? `<div class="topic-preview">ЗН ${esc(topic.orderNumber)} · ${esc(topic.vehiclePlate)}</div>` : ''}</button>`;
  }

  function attachmentImageSource(file) {
    if (!file || !/^image\//i.test(file.mimeType || '')) return '';
    if (file.previewUrl || file.downloadUrl) return file.previewUrl || file.downloadUrl;
    if (!file.contentBase64) return '';
    return String(file.contentBase64).startsWith('data:')
      ? file.contentBase64
      : `data:${file.mimeType};base64,${file.contentBase64}`;
  }

  function renderAttachment(file) {
    const source = attachmentImageSource(file);
    const preview = source ? `<img class="attachment-preview" src="${escAttr(source)}" alt="${escAttr(file.fileName)}" loading="lazy">` : '';
    return `<div class="attachment">${preview}<span>📎 ${esc(file.fileName)}</span></div>`;
  }

  function renderMessages(messages) {
    if (!messages?.length) return '<div class="empty">Сообщений пока нет.</div>';
    return `<div class="chat">${messages.map(message => `<div class="message ${message.side}"><span class="message-meta">${esc(message.author || 'Отправитель не указан')} · ${esc(FEATURES.dateTime(message.createdAt))}</span>${esc(message.text)}${message.attachments?.length ? `<div class="attachments">${message.attachments.map(renderAttachment).join('')}</div>` : ''}</div>`).join('')}</div>`;
  }

  function renderClientsView() {
    const topic = state.clientTopics.find(item => item.ref === state.selectedClientTopic);
    const messages = topic ? (state.clientMessages[topic.ref] || []) : [];
    return `<div class="card"><div class="section-title"><h2>B2B: клиенты</h2><button class="button" data-action="load-client-topics">Обновить</button></div><p class="muted">Все исходящие и входящие сообщения проходят через 1С.</p><div class="topic-list">${state.clientTopics.length ? state.clientTopics.map(item => topicButton(item, state.selectedClientTopic, 'client')).join('') : '<div class="empty">Темы не загружены или отсутствуют.</div>'}</div></div>${topic ? `<div class="card"><div class="section-title"><div><h2>${esc(topic.title)}</h2><div class="tiny">${esc(topic.subtitle)}</div></div><button class="button" data-action="refresh-client-messages">Обновить</button></div>${renderMessages(messages)}<label for="clientMessage">Сообщение клиенту</label><textarea id="clientMessage" placeholder="Введите сообщение"></textarea><button class="primary" data-action="send-client-message">Отправить через 1С</button><div class="grid two" style="margin-top:8px"><button data-action="client-photo">Фото и видео</button><button data-action="client-file">Файл</button></div></div>` : ''}`;
  }

  function renderChatView() {
    const group = state.chatGroups.find(item => item.ref === state.selectedChatGroup);
    const messages = group ? (state.chatMessages[group.ref] || []) : [];
    return `<div class="card"><div class="section-title"><h2>Чат между отделами</h2><button class="button" data-action="load-chat-groups">Обновить</button></div><p class="muted">Состав групп, права и история переписки загружаются из 1С.</p><div class="topic-list">${state.chatGroups.length ? state.chatGroups.map(item => topicButton(item, state.selectedChatGroup, 'chat')).join('') : '<div class="empty">Группы не загружены или отсутствуют.</div>'}</div></div>${group ? `<div class="card"><div class="section-title"><div><h2>${esc(group.title)}</h2><div class="tiny">${esc(group.subtitle)}</div></div><button class="button" data-action="refresh-chat-messages">Обновить</button></div>${renderMessages(messages)}<label for="chatMessage">Сообщение в группу</label><textarea id="chatMessage" placeholder="Введите сообщение"></textarea><button class="primary" data-action="send-chat-message">Отправить через 1С</button><div class="grid two" style="margin-top:8px"><button data-action="chat-photo">Фото и видео</button><button data-action="chat-file">Файл</button></div></div>` : ''}`;
  }

  function validateProcess(process, allRequired = true) {
    process.errors = new Set();
    for (const field of process.form?.fields || []) if ((allRequired || field.required) && !answered(process.values?.[field.id])) process.errors.add(`field:${field.id}`);
    for (const question of process.survey?.questions || []) if ((allRequired || question.required) && !answered(process.answers?.[question.id])) process.errors.add(`question:${question.id}`);
    return process.errors.size === 0;
  }

  async function startAcceptance() {
    const order = currentOrder(); if (!order || state.busy) return;
    const session=sessionSnapshot();
    const act=knownAcceptance(order);
    if (act.completed || documentCompletionLocked(order._acceptance?.documentRef || act.documentRef)) return render();
    if (order._acceptance?.active) return render();
    state.busy = true; toast('Создаём акт приёма в 1С…');
    try {
      const response = await call1C('/acceptance/start', orderPayloadFor(order), {silent:true});
      assertSession(session);
      order._acceptance = API.normalizeProcess(response, 'acceptance');
      const completed=/^(completed|complete|closed|posted|заверш[её]н|провед[её]н)$/i.test(order._acceptance.status);
      rememberAcceptance(order,{exists:true,completed,documentRef:order._acceptance.documentRef});
      if(completed){order._acceptance=null;render();return;}
      // Use values already displayed from the 1C form in both validation and submission.
      for (const field of order._acceptance.form.fields) {
        if (order._acceptance.values[field.id] === undefined) order._acceptance.values[field.id] = field.value;
      }
      render(); toast('Акт приёма создан, анкета загружена из 1С');
    } catch(error) {
      if(sessionCurrent(session) && (error.code==='ACCEPTANCE_ALREADY_COMPLETED' || /^При[её]м автомобиля заверш[её]н[.!]?$/i.test(String(error.message).trim()))) {
        rememberAcceptance(order,{exists:true,completed:true}); order._acceptance=null;
        connectionStatus('ok','1С доступна · приём уже завершён');
        toast('Приём уже завершён. Повторное создание отключено.');
        return;
      }
      throw error;
    } finally { state.busy = false; render(); }
  }

  async function completeAcceptance() {
    const session = sessionSnapshot();
    const order = currentOrder(), process = order?._acceptance; if (!process) return;
    const key = `acceptance:${process.documentRef || ''}`;
    if (activeCompletions.has(key) || documentCompletionLocked(process.documentRef)) return;
    if (state.busy) return;
    validateProcess(process, false);
    if (process.photo?.required !== false && !acceptanceHasPhoto(order)) process.errors.add('photo');
    if (process.errors.size) { render(); toast('Заполните обязательные поля, ответы и отправьте фотографию, если она обязательна', true); return; }
    const scope = queueScope();
    state.completionKey=key;state.completionStatus={key,stage:'saving'};render();
    let queuedCompletion;
    try { queuedCompletion = await operationQueue.prepare({
      id:`${scope}:complete:acceptance:${process.documentRef}`, scope, method:'/acceptance/complete',
      body:orderPayload({ documentRef: process.documentRef, formValues: process.values, surveyRef: process.survey.surveyRef, surveyVersion: process.survey.version, answers: process.answers }),
      documentKey:String(process.documentRef || ''), requestId:requestId(), kind:'complete'
    }); } catch(error) {
      if(sessionCurrent(session)) {state.completionKey='';state.completionStatus=null;render();}
      throw error;
    }
    assertSession(session,scope);
    state.completionKey = key; state.completionStatus = {key, stage:'waiting'};
    await refreshQueuedOperations(); render();
    return runQueuedAcceptanceCompletion(String(process.documentRef || ''), queuedCompletion);
  }

  async function choosePost() {
    showSheet('Выбор поста', 'Получаем посты согласно правам пользователя', '<div class="loading"><span class="spinner"></span>Загрузка из 1С…</div>');
    const context=sheetContext();
    try {
      const response = await call1C('/resources/posts/list', orderPayloadFor(context.order));
      if (!sheetCurrent(context)) return;
      const items = API.extractItems(response, ['posts']).map(API.normalizeResource);
      $('sheetBody').innerHTML = items.length ? `<div class="grid">${items.map(item => `<button data-action="set-post" data-ref="${escAttr(item.ref)}" data-name="${escAttr(item.name)}" ${item.available ? '' : 'disabled'}><b>${esc(item.name)}</b>${item.description ? `<br><span class="tiny">${esc(item.description)}</span>` : ''}</button>`).join('')}</div>` : '<div class="empty">1С не вернула доступные посты.</div>';
    } catch (error) { if(sheetCurrent(context)) $('sheetBody').innerHTML = `<div class="empty">${esc(error.message)}</div>`; }
  }

  async function setPost(ref, name) {
    const context=sheetContext(sheetOrder),order=context.order;
    if (!order || !sheetCurrent(context)) return;
    await call1C('/resources/posts/assign', orderPayloadFor(order,{ postRef: ref }));
    order.postRef = ref; order.post = name;
    if(sheetCurrent(context)){closeSheet(); render(); toast('Пост назначен');}
  }

  async function assignExecutor(other = false) {
    showSheet('Назначить исполнителя', other ? 'Все доступные сотрудники согласно правам пользователя' : 'В первую очередь показаны запланированные ресурсы', '<div class="loading"><span class="spinner"></span>Загрузка из 1С…</div>');
    const context=sheetContext();
    try {
      const method = other ? '/resources/executors/list' : '/resources/executors/planned/list';
      const response = await call1C(method, orderPayloadFor(context.order,{ postRef: context.order?.postRef || '' }));
      if (!sheetCurrent(context)) return;
      const items = API.extractItems(response, ['executors','employees','plannedExecutors']).map(API.normalizeResource);
      $('sheetBody').innerHTML = `${items.length ? `<div class="grid">${items.map(item => `<button data-action="set-executor" data-ref="${escAttr(item.ref)}" data-name="${escAttr(item.name)}" ${item.available ? '' : 'disabled'}><b>${esc(item.name)}</b>${item.description ? `<br><span class="tiny">${esc(item.description)}</span>` : ''}</button>`).join('')}</div>` : '<div class="empty">Исполнители не найдены.</div>'}${other ? '' : '<button class="secondary" style="margin-top:10px" data-action="assign-other-executor">Выбрать другого исполнителя</button>'}`;
    } catch (error) { if(sheetCurrent(context)) $('sheetBody').innerHTML = `<div class="empty">${esc(error.message)}</div>`; }
  }

  async function setExecutor(ref, name) {
    const context=sheetContext(sheetOrder),order=context.order;
    if (!order || !sheetCurrent(context)) return;
    await call1C('/executor/assign', orderPayloadFor(order,{ employeeRef: ref, executorRef: ref, postRef: order.postRef || '', notifyExecutor: true }));
    order.executorRef = ref; order.executor = name;
    if(sheetCurrent(context)){closeSheet(); render(); toast('Исполнитель назначен и уведомлён через 1С');}
  }

  async function startExecutorWork() {
    const order = currentOrder(); if (!order) return;
    const session=sessionSnapshot();
    state.busy = true;
    try {
      const response = await call1C('/workshop/work/start', orderPayload({ executorRef: order.executorRef || state.user?.employeeRef || '' }));
      order._checklist = API.normalizeProcess(response, 'checklist');
      const packageData = response.package || response.data?.package;
      if (packageData) { order.packageRef = String(packageData.packageRef || packageData.ref || order.packageRef || ''); order.packageStatus = String(packageData.status || order.packageStatus); }
      render(); toast('Работа начата, контрольный лист загружен из 1С');
    } finally { if(sessionCurrent(session)){state.busy = false; render();} }
  }

  async function completeChecklist() {
    const order = currentOrder(), process = order?._checklist; if (!process) return;
    if (!validateProcess(process, true)) { render(); toast('Заполните все вопросы контрольного листа', true); return; }
    state.busy = true; render();
    try {
      await call1C('/checklist/complete', orderPayload({ documentRef: process.documentRef, surveyRef: process.survey.surveyRef, surveyVersion: process.survey.version, answers: process.answers, formValues: process.values }));
      order._checklist = null; render(); toast('Контрольный лист завершён и скрыт');
    } finally { state.busy = false; render(); }
  }

  let worktimeDraft = null;

  function renderWorktimeStep() {
    const d = worktimeDraft; if (!d) return;
    const button = (action, text) => `<button class="primary" data-action="${action}">${text}</button>`;
    let body = '';
    if (d.step === 'works') {
      body = `<h3>Работы без активных пакетов</h3>${d.works.length ? d.works.map(x => `<label class="setting-row"><input type="checkbox" data-worktime-work="${escAttr(x.ref)}" ${d.workRefs.includes(x.ref) ? 'checked' : ''}>${esc(x.name)}</label>`).join('') : '<p>В этом ЗН нет доступных работ без активных пакетов.</p>'}${d.works.length ? button('worktime-works-next','Подтвердить работы') : ''}`;
    } else if (d.step === 'employees') {
      const self = d.employees.find(x => x.ref === state.user?.employeeRef);
      body = `${self ? button('worktime-self','Делаю сам') : '<p>1С не вернула вас в списке доступных исполнителей.</p>'}<h3>Другие исполнители цеха</h3><p>Выберите исполнителей. Чтобы участвовать вместе с коллегами, отметьте «Я участвую».</p>${self ? `<label class="setting-row"><input type="checkbox" data-worktime-employee="${escAttr(self.ref)}" ${d.employeeRefs.includes(self.ref) ? 'checked' : ''}>Я участвую</label>` : ''}${d.employees.filter(x => x.ref !== self?.ref).map(x => `<label class="setting-row"><input type="checkbox" data-worktime-employee="${escAttr(x.ref)}" ${d.employeeRefs.includes(x.ref) ? 'checked' : ''}>${esc(x.name)}</label>`).join('')}${button('worktime-employees-next','Подтвердить исполнителей')}${button('worktime-back-works','Назад к работам')}`;
    } else if (d.step === 'shares') {
      body = `<h3>Распределение участия</h3><p>Сумма долей должна быть ровно 100%.</p>${d.employeeRefs.map(ref => `<label>${esc(d.employees.find(x => x.ref === ref)?.name)} — участие, %<input type="number" min="0.01" max="100" step="0.01" data-worktime-percent="${escAttr(ref)}" value="${escAttr(d.participants.find(p => p.employeeRef === ref)?.percent ?? '')}"></label>`).join('')}<button class="secondary worktime-equal-button" data-action="worktime-shares-equal">Распределить % поровну</button>${button('worktime-shares-next','Подтвердить распределение')}${button('worktime-back-employees','Назад к исполнителям')}`;
    } else {
      body = `<h3>Подтверждение пакета</h3><h4>Работы</h4><ul>${d.workRefs.map(ref => `<li>${esc(d.works.find(x => x.ref === ref)?.name)}</li>`).join('')}</ul><h4>Исполнители</h4><ul>${d.participants.map(p => `<li>${esc(d.employees.find(x => x.ref === p.employeeRef)?.name)} — ${p.percent}%</li>`).join('')}</ul>${button('worktime-submit','Подтвердить и создать пакет')}${!d.sent ? button('worktime-back-employees','Изменить исполнителей') : '<p>При повторе отправляется тот же состав с тем же идентификатором.</p>'}`;
    }
    showSheet('Создание пакета УРВ', ({works:'Шаг 1 · работы ЗН',employees:'Шаг 2 · исполнители',shares:'Шаг 3 · проценты',confirm:'Проверьте состав перед отправкой в 1С'})[d.step], body + '<p id="worktimeError" role="alert"></p>');
  }

  async function preparePackage() {
    if (!currentOrder() || state.busy) return;
    // Preserve an uncertain creation attempt rather than issuing a new ID.
    if (worktimeDraft?.sent && worktimeDraft.context.orderRef === (currentOrder().orderRef || currentOrder().id)) return renderWorktimeStep();
    state.busy = true;
    const context = orderPayload();
    worktimeDraft = null;
    showSheet('Создание пакета УРВ', 'Получаем работы без активных пакетов', '<p>Загрузка…</p>');
    const sheet=sheetContext();
    try {
      const response = await call1C('/worktime/orders/works', {...context, withoutActivePackages:true});
      if(!sheetCurrent(sheet))return;
      const data = response.data || response;
      const workshopRef = String(data.workshopRef || currentOrder()?.workshopRef || state.user?.workshopRef || '');
      if (!workshopRef) throw new Error('1С не вернула цех для заказ-наряда');
      const works = API.extractItems(response, ['works']).filter(x => x.available !== false && x.hasActivePackage !== true && !x.activePackageRef && !(x.activePackages?.length)).map(x => ({ref:String(x.workRef || x.ref || ''),name:String(x.name || x.title || x.workRef || ''),available:true})).filter(x => x.ref);
      worktimeDraft = {context,workshopRef,works,employees:[],workRefs:[],employeeRefs:[],participants:[],step:'works',clientPackageId:requestId(),busy:false,sent:false};
      renderWorktimeStep();
    } catch(error) { if(sheetCurrent(sheet)) $('sheetBody').innerHTML = `<p role="alert">${esc(error.message)}</p><button data-action="package-create">Повторить загрузку</button>`; }
    finally { if(sessionCurrent(sheet.session))state.busy = false; }
  }

  async function worktimeStep(action) {
    const d = worktimeDraft; if (!d || d.busy || state.busy || d.sent) return;
    try {
      if ((currentOrder()?.orderRef || currentOrder()?.id) !== d.context.orderRef) throw new Error('Заказ-наряд изменился. Откройте форму заново');
      if (action === 'worktime-works-next') {
        d.workRefs = [...$('sheetBody').querySelectorAll('[data-worktime-work]:checked')].map(el => el.dataset.worktimeWork);
        if (!d.workRefs.length) throw new Error('Выберите хотя бы одну работу');
        if (d.workRefs.some(ref => !d.works.some(x => x.ref === ref))) throw new Error('Выбрана недоступная работа');
        d.busy = true; state.busy = true;
        const response = await call1C('/worktime/executors/list', {...d.context,workshopRef:d.workshopRef});
        d.employees = API.extractItems(response,['executors','employees']).filter(x => x.available !== false && (!x.workshopRef || String(x.workshopRef) === d.workshopRef)).map(x => ({ref:String(x.employeeRef || x.ref || ''),name:String(x.name || x.fullName || x.employeeRef || '')})).filter(x => x.ref);
        d.employeeRefs = d.employeeRefs.filter(ref => d.employees.some(x => x.ref === ref));
        d.step = 'employees';
      } else if (action === 'worktime-self' || action === 'worktime-employees-next') {
        d.employeeRefs = action === 'worktime-self' ? [state.user?.employeeRef] : [...$('sheetBody').querySelectorAll('[data-worktime-employee]:checked')].map(el => el.dataset.worktimeEmployee);
        if (!d.employeeRefs.length || d.employeeRefs.some(ref => !d.employees.some(x => x.ref === ref))) throw new Error('Выберите доступных исполнителей');
        d.participants = d.employeeRefs.length === 1 ? [{employeeRef:d.employeeRefs[0],percent:100}] : d.participants.filter(p => d.employeeRefs.includes(p.employeeRef));
        d.step = d.employeeRefs.length === 1 ? 'confirm' : 'shares';
      } else if (action === 'worktime-shares-equal') {
        const totalCents = 10000, count = d.employeeRefs.length;
        const base = Math.floor(totalCents / count), remainder = totalCents - base * count;
        d.participants = d.employeeRefs.map((employeeRef, index) => ({employeeRef, percent:(base + (index < remainder ? 1 : 0)) / 100}));
      } else if (action === 'worktime-shares-next') {
        const values = new Map([...$('sheetBody').querySelectorAll('[data-worktime-percent]')].map(el => [el.dataset.worktimePercent,Number(el.value)]));
        d.participants = window.ITUS_WORKTIME.participation(d.employeeRefs.map(employeeRef => ({employeeRef,percent:values.get(employeeRef)})));
        d.step = 'confirm';
      } else if (action === 'worktime-back-works') d.step = 'works';
      else if (action === 'worktime-back-employees') d.step = 'employees';
      renderWorktimeStep();
    } catch(error) { $('worktimeError').textContent = error.message; }
    finally { d.busy = false; state.busy = false; }
  }

  function normalizeWorktimePackage(item) {
    const status = item?.status?.title || item?.status?.name || item?.statusTitle || (typeof item?.status === 'string' ? item.status : '') || item?.status?.code || 'Не стартовал';
    return { packageRef:String(item?.packageRef || item?.ref || item?.id || ''), number:String(item?.packageNumber || item?.number || item?.name || ''), status:String(status),
      works:Array.isArray(item?.works) ? item.works : null, participants:Array.isArray(item?.participants) ? item.participants : null };
  }

  function availablePackages(order, remote = []) {
    const current = order.packageRef ? [{packageRef:order.packageRef, packageNumber:order.packageNumber, status:order.packageStatus}] : [];
    return [...remote, ...(order.worktimePackages || []), ...current].map(normalizeWorktimePackage)
      .filter((item, index, all) => item.packageRef && !/закрыт|closed/i.test(item.status) && all.findIndex(x => x.packageRef === item.packageRef) === index);
  }

  const packageNumberFormat = new Intl.NumberFormat('ru-RU', {maximumFractionDigits:2});
  function packageDetails(item) {
    const {works, participants} = item;
    const validHours = hours => Number.isFinite(hours) && hours >= 0;
    const hoursText = hours => validHours(hours) ? packageNumberFormat.format(hours) + ' н·ч' : 'Не указано';
    const total = works && works.every(work => validHours(work?.normHours))
      ? works.reduce((sum, work) => sum + work.normHours, 0) : null;
    const workList = works?.length ? `<ul class="urv-works">${works.map(work => `<li><span>${esc(work?.name || 'Название не указано')}</span><span>${hoursText(work?.normHours)}</span></li>`).join('')}</ul>`
      : `<p class="tiny">${works ? 'В пакете нет работ.' : 'Состав пока не получен из 1С.'}</p>`;
    const rows = participants?.map(person => {
      const share = person?.percent;
      const validShare = Number.isFinite(share) && share >= 0 && share <= 100;
      return `<tr><th scope="row">${esc(person?.name || 'Имя не указано')}</th><td>${validShare ? packageNumberFormat.format(share) + ' %' : '—'}</td><td>${validShare && validHours(total) ? packageNumberFormat.format(total * share / 100) : '—'}</td></tr>`;
    }).join('');
    const team = rows ? `<table class="urv-team"><caption>Исполнители пакета</caption><thead><tr><th scope="col">Сотрудник</th><th scope="col">Доля</th><th scope="col">Нормо-часы</th></tr></thead><tbody>${rows}</tbody></table>`
      : `<p class="tiny">${participants ? 'Исполнители пакета не назначены.' : 'Сведения об исполнителях пока не получены из 1С.'}</p>`;
    return `<details class="urv-details"><summary>Состав пакета${works ? ` · ${works.length}` : ''}</summary>${workList}<p class="urv-total"><b>Норма пакета</b><b>${hoursText(total)}</b></p>${team}</details>`;
  }

  function renderPackageChoices(packages, selectedRef, warning = '') {
    const cards = packages.map(item => {
      const selected = item.packageRef === selectedRef;
      const label = esc(item.number || 'Пакет УРВ');
      const choose = selected ? '' : `<button data-action="package-use" data-ref="${escAttr(item.packageRef)}" data-number="${escAttr(item.number)}" data-status="${escAttr(item.status)}">Выбрать пакет${item.number ? ' ' + label : ''}</button>`;
      return `<article class="urv-package"><header><b>${label}</b>${selected ? '<span class="badge">✓ Выбран</span>' : ''}</header><div class="tiny">${esc(item.status)}</div>${packageDetails(item)}${choose}</article>`;
    }).join('');
    $('sheetBody').innerHTML = (warning ? `<p class="tiny">${esc(warning)}</p>` : '') + (cards || '<div class="empty">У этого ЗН нет незакрытых пакетов работ.</div>');
  }

  async function selectPackage() {
    const order = currentOrder(); if (!order || state.busy) return;
    showSheet('Пакеты работ', `Незакрытые пакеты ЗН ${order.num}`, '<div class="loading"><span class="spinner"></span>Загрузка из 1С…</div>');
    const context=sheetContext(order);
    try {
      const response = await call1C('/worktime/packages/list', orderPayloadFor(order,{onlyOpen:true}));
      if(!sheetCurrent(context))return;
      const remote = API.extractItems(response, ['packages','worktimePackages']);
      renderPackageChoices(availablePackages(order, remote), order.packageRef);
    } catch (error) {
      if(!sheetCurrent(context))return;
      const embedded = availablePackages(order);
      if (embedded.length) renderPackageChoices(embedded, order.packageRef, 'Показаны пакеты из карточки ЗН. Обновить полный список из 1С не удалось.');
      else $('sheetBody').innerHTML = `<div class="empty">${esc(error.message)}</div><button data-action="package-select">Повторить</button>`;
    }
  }

  function usePackage(ref, number, status) {
    const context=sheetContext(sheetOrder),order=context.order; if (!order || !ref || !sheetCurrent(context)) return;
    order.packageRef = ref; order.packageNumber = number || ''; order.packageStatus = status || 'Не стартовал';
    closeSheet(); render(); toast('Пакет УРВ выбран');
  }

  async function submitPackage() {
    const d = worktimeDraft; if (!d || d.step !== 'confirm' || d.busy || state.busy) return;
    try {
      if ((currentOrder()?.orderRef || currentOrder()?.id) !== d.context.orderRef) throw new Error('Заказ-наряд изменился. Откройте форму заново');
      const payload = {...d.context,workshopRef:d.workshopRef,workRefs:d.workRefs,participants:d.participants,clientPackageId:d.clientPackageId};
      window.ITUS_WORKTIME.validateRequest('/worktime/packages/create',payload);
      d.busy = true; state.busy = true;
      $('sheetBody').querySelectorAll('button').forEach(el => el.disabled = true);
      const checked = await call1C('/worktime/participation/validate',payload);
      if ((checked.data || checked).valid !== true) throw new Error('1С не подтвердила распределение участия');
      d.sent = true;
      const response = await call1C('/worktime/packages/create',payload);
      const data = response.package || response.data?.package;
      if (!data?.packageRef) throw new Error('1С не вернула ссылку пакета. Повторите подтверждение с тем же составом');
      const order = state.orders.find(x => (x.orderRef || x.id) === d.context.orderRef);
      if (order) { order.packageRef = String(data.packageRef); order.packageStatus = String(data.status || 'Создан'); }
      worktimeDraft = null; closeSheet(); render(); toast('Пакет создан из выбранных работ');
    } catch(error) { renderWorktimeStep(); $('worktimeError').textContent = error.message; }
    finally { d.busy = false; state.busy = false; }
  }

  async function packageAction(action) {
    const order = currentOrder(); if (!order || state.busy) return;
    const map = { start: '/worktime/packages/start', pause: '/worktime/packages/pause', close: '/worktime/packages/close' };
    if (!map[action]) throw new Error('Неизвестное действие пакета');
    const payload = orderPayload({ packageRef: order.packageRef || '' });
    window.ITUS_WORKTIME.validateRequest(map[action], payload);
    state.busy = true;
    try {
      const response = await call1C(map[action], payload);
      const data = response.package || response.data?.package || response.data || response;
      order.packageRef = String(data.packageRef || data.ref || order.packageRef);
      order.packageStatus = String(data.status || ({start:'В работе',pause:'Перерыв',close:'Закрыт'}[action]));
      render(); toast('Пакет УРВ: ' + order.packageStatus);
    } finally { state.busy = false; }
  }

  async function showProduction() {
    showSheet('Выработка', 'Количество закрытых часов текущего пользователя', '<div class="loading"><span class="spinner"></span>Получаем данные из 1С…</div>');
    const context=sheetContext();
    try {
      const response = await call1C('/worktime/production', { employeeRef: state.user?.employeeRef || '', period: 'today' });
      if(!sheetCurrent(context))return;
      const data = response.production || response.data?.production || response.data || response;
      const grades = Array.isArray(data.grades) ? data.grades : [];
      const total = grades.reduce((sum, item) => sum + (Number.isFinite(Number(item.closedHours)) ? Number(item.closedHours) : 0), 0);
      const rows = grades.length
        ? grades.map(item => `<tr><td>${esc(item.grade)}</td><td>${esc(item.closedHours)}</td></tr>`).join('')
        : '<tr><td colspan="2">Нет закрытых н/ч</td></tr>';
      $('sheetBody').innerHTML = `<div class="table-wrap"><table class="production-table"><thead><tr><th>Разряд</th><th>Количество закрытых н/ч</th></tr></thead><tbody>${rows}</tbody><tfoot><tr><th>Итого</th><th>${esc(total)}</th></tr></tfoot></table></div><button class="primary" data-action="close-sheet">Закрыть</button>`;
    } catch (error) { if(sheetCurrent(context)) $('sheetBody').innerHTML = `<div class="empty">${esc(error.message)}</div><button class="primary" data-action="close-sheet">Закрыть</button>`; }
  }

  async function startQuality(source = 'manual') {
    const order = currentOrder(); if (!order) return;
    const session=sessionSnapshot();
    state.busy = true;
    try {
      const response = await call1C('/quality/start', orderPayload({ source }));
      order._quality = API.normalizeProcess(response, 'qualityControl');
      render(); toast('Документ контроля качества создан, анкета загружена');
    } finally { if(sessionCurrent(session)){state.busy = false; render();} }
  }

  async function completeQuality(result = '') {
    const order = currentOrder(), process = order?._quality; if (!process) return;
    if (result) process.answers = { ...process.answers, result };
    if (!validateProcess(process, false)) { render(); toast('Заполните обязательные поля выходного контроля', true); return; }
    state.busy = true; render();
    try {
      await call1C('/quality/complete', orderPayload({ documentRef: process.documentRef, surveyRef: process.survey.surveyRef, surveyVersion: process.survey.version, result: result || process.answers?.result || '', answers: process.answers, formValues: process.values }));
      order._quality = null; render(); toast('Выходной контроль завершён и скрыт');
    } finally { state.busy = false; render(); }
  }

  async function showCurrentAppeal() {
    showSheet('Текущее обращение', 'Причина обращения загружается из 1С', '<div class="loading"><span class="spinner"></span>Загрузка…</div>');
    const context=sheetContext();
    try {
      const response = await call1C('/quality/current-appeal', orderPayloadFor(context.order));
      if (!sheetCurrent(context)) return;
      const appeal = response.appeal || response.data?.appeal || response.data || {};
      $('sheetBody').innerHTML = `<div class="reason"><b>Причина обращения:</b><br>${esc(appeal.reason || appeal.text || currentOrder()?.reason || 'Не заполнена')}</div>${appeal.createdAt ? `<p class="tiny">Создано: ${esc(FEATURES.dateTime(appeal.createdAt))}</p>` : ''}<button class="primary" data-action="close-sheet">Закрыть</button>`;
    } catch (error) { if(sheetCurrent(context)) $('sheetBody').innerHTML = `<div class="empty">${esc(error.message)}</div>`; }
  }

  async function openServiceHistory() {
    showSheet('История обслуживания', 'Загружаем предыдущие заезды автомобиля из 1С', '<div class="loading"><span class="spinner"></span>Загрузка…</div>');
    const context=sheetContext();
    try {
      const order = context.order;
      const mileage = String(order?.mileage ?? '').trim();
      const response = await call1C('/quality/service-history', orderPayloadFor(order,/^\d+$/.test(mileage) ? { mileage: Number(mileage) } : {}));
      if (!sheetCurrent(context)) return;
      const data = response.data || response;
      const visits = API.extractItems(response, ['visits','history','items']);
      if (!visits.length) { $('sheetBody').innerHTML = '<div class="empty">1С не вернула историю обслуживания по этому автомобилю.</div>'; return; }
      $('sheetBody').innerHTML = `<div class="service-history">${visits.map((visit, index) => {
        const number = visit.orderNumber || visit.number || visit.orderNum || `Заезд ${index + 1}`;
        const reason = visit.reason || visit.appeal || visit.description || 'Не указана';
        const goods = Array.isArray(visit.goods) ? visit.goods : (Array.isArray(visit.products) ? visit.products : []);
        const works = Array.isArray(visit.works) ? visit.works : [];
        const recommendations = visit.recommendations || visit.recommendation || 'Нет';
        const mileageLabel = visit.mileage ?? visit.odometer;
        return `<article class="entry"><div class="entry-head"><b>ЗН ${esc(number)}</b><span>${esc(FEATURES.dateTime(visit.closedAt || visit.date || visit.createdAt))}</span></div>${mileageLabel !== undefined && mileageLabel !== null && mileageLabel !== '' ? `<p><b>Пробег:</b> ${esc(mileageLabel)} км</p>` : ''}<p><b>Причина обращения:</b> ${esc(reason)}</p>${goods.length ? `<p><b>Товары:</b> ${goods.map(item => esc(typeof item === 'string' ? item : item.name || item.title || item.description || '')).filter(Boolean).join(', ')}</p>` : ''}${works.length ? `<p><b>Работы:</b> ${works.map(item => esc(typeof item === 'string' ? item : item.name || item.title || item.description || '')).filter(Boolean).join(', ')}</p>` : ''}<p><b>Рекомендации:</b> ${esc(recommendations)}</p></article>`;
      }).join('')}</div><button class="secondary" data-action="close-sheet">Закрыть</button>`;
    } catch (error) { if(sheetCurrent(context)) $('sheetBody').innerHTML = `<div class="empty">${esc(error.message)}</div><button class="primary" data-action="close-sheet">Закрыть</button>`; }
  }

  async function requestQualityControl() {
    const order = currentOrder(); if (!order || state.busy) return;
    state.busy = true;
    try {
      await call1C('/quality/request', orderPayload());
      toast('Запрос на контроль качества отправлен технологу');
    } finally { state.busy = false; }
  }

  async function searchOrders() {
    const search = String(state.search || '').trim();
    if (!search) return toast('Введите номер ЗН, госномер или контрагента', true);
    const response = await call1C('/orders/search', { search, searchBy: ['orderNumber','vehiclePlate','counterparty'] });
    const items = API.extractOrders(response).map(API.mapOrder);
    if (!items.length) return toast('Заказ-наряд не найден', true);
    items.forEach(mergeOrder); state.selectedOrderId = items[0].id; state.view = viewForCurrentUser(); render();
  }

  function showOrderQrManual(message = '') {
    orderQrScanner?.stop?.();
    orderQrScanner = null;
    const note = message ? `<div class="empty">${esc(message)}</div>` : '';
    showSheet('QR-код заказ-наряда', 'Введите ровно пять символов из QR', `${note}<label for="orderQr">Последние пять символов номера ЗН</label><input id="orderQr" maxlength="5" autocomplete="off" autocapitalize="characters" spellcheck="false"><button class="primary" data-action="submit-order-qr">Найти в 1С</button>`);
  }

  function showOrderQrChoices(items, suffix) {
    showSheet('Выберите заказ-наряд', `Найдено совпадений: ${items.length}`, items.map(order =>
      `<button class="order-qr-choice" data-action="select-order-qr" data-ref="${escAttr(order.orderRef || order.id)}"><b>ЗН ${esc(order.num)}</b><span>${esc(order.car)} · ${esc(order.plate)}</span></button>`
    ).join('') + `<button class="secondary" data-action="manual-order-qr">Искать другой код</button><p class="tiny">Совпадение по последним пяти символам: ${esc(suffix)}</p>`);
  }

  async function searchOrderQr(rawValue) {
    let suffix;
    try { suffix = window.ITUS_ORDER_QR.normalize(rawValue); }
    catch (error) { showOrderQrManual(error.message); return; }
    if (activeOrderQrSearch?.suffix === suffix) return activeOrderQrSearch.promise;
    lastOrderQrValue = suffix;
    showSheet('Поиск заказ-наряда', `Код: ${suffix}`, '<div class="loading"><span class="spinner"></span>Поиск в 1С…</div>');
    const promise = (async () => {
      try {
        // /orders/search is queried explicitly: QR search must not be limited to the locally loaded order list.
        // The server must search order numbers available to the authenticated user; the client enforces exact suffix matching.
        const response = await call1C('/orders/search', { search: suffix, searchBy: ['orderNumber'] });
        const items = window.ITUS_ORDER_QR.filterMatches(API.extractOrders(response).map(API.mapOrder), suffix);
        items.forEach(mergeOrder);
        if (!items.length) {
          showOrderQrManual(`Заказ-наряд, номер которого оканчивается на «${suffix}», не найден. Проверьте код или используйте ручной поиск.`);
          return;
        }
        if (items.length > 1) { showOrderQrChoices(items, suffix); return; }
        state.selectedOrderId = items[0].id;
        state.view = viewForCurrentUser();
        closeSheet();
        render();
      } catch (error) {
        showOrderQrManual(error.message || 'Не удалось выполнить поиск в 1С');
      }
    })().finally(() => {
      if (activeOrderQrSearch?.promise === promise) activeOrderQrSearch = null;
    });
    activeOrderQrSearch = { suffix, promise };
    return promise;
  }

  function openOrderQrScanner() {
    orderQrScanner?.stop?.();
    showSheet('Сканирование QR заказ-наряда', 'Наведите заднюю камеру на QR-код из пяти символов', '<video id="orderQrVideo" class="order-qr-video" autoplay muted playsinline></video><div class="order-qr-actions"><button class="secondary" data-action="manual-order-qr">Ввести вручную</button><button class="secondary" data-action="close-sheet">Отмена</button></div>');
    const video = $('orderQrVideo');
    orderQrScanner = window.ITUS_ORDER_QR.createScanner({
      onStream(stream) { state.cameraStream = stream; },
      onResult(value) {
        if (value === lastOrderQrValue && activeOrderQrSearch) return activeOrderQrSearch.promise;
        return searchOrderQr(value);
      },
      onFailure(error) { showOrderQrManual(`Не удалось открыть камеру: ${error.message || 'доступ запрещён'}. Доступен ручной ввод.`); }
    });
    void orderQrScanner.start(video);
  }

  function downloadFile(file) {
    if (file.downloadUrl) {
      const link = document.createElement('a'); link.href = file.downloadUrl; link.target = '_blank'; link.rel = 'noopener'; link.download = file.fileName || ''; link.click(); return;
    }
    if (!file.contentBase64) return toast('Файл не содержит данных для скачивания', true);
    const bytes = Uint8Array.from(atob(file.contentBase64), char => char.charCodeAt(0));
    const url = URL.createObjectURL(new Blob([bytes], { type: file.mimeType || 'application/octet-stream' }));
    const link = document.createElement('a'); link.href = url; link.download = file.fileName || 'document.pdf'; link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  const pendingDefectSheets = new Map();
  const pendingDefectEntries = new Map();
  const activeEntrySubmissions = new Map();

  function defectEntryKey(order, documentRef, kind, value) {
    const identity = typeof value === 'string'
      ? value.trim()
      : [value?.name || '', value?.size || 0, value?.lastModified || 0, value?.type || ''].join(':');
    return [order?.orderRef || order?.id || '', documentRef || '', kind, identity].join('|');
  }

  function defectEntryId(key) {
    const existing = pendingDefectEntries.get(key);
    if (existing) return existing;
    const id = requestId();
    pendingDefectEntries.set(key, id);
    return id;
  }

  function finishDefectEntry(key, id) {
    if (pendingDefectEntries.get(key) === id) pendingDefectEntries.delete(key);
  }

  async function sendQueuedEntry(attemptKey, method, body) {
    const session = sessionSnapshot();
    const scope = queueScope();
    const queueId = `${scope}:entry:${attemptKey}`;
    if (activeEntrySubmissions.has(queueId)) return activeEntrySubmissions.get(queueId);
    const submission = (async () => {
      const existing = await operationQueue.get(queueId); assertSession(session,scope);
      const proposedId = existing?.clientEntryId || defectEntryId(attemptKey);
      const operation = await operationQueue.prepare({
        id: queueId, scope, method, clientEntryId: proposedId,
        documentKey: String(body.documentRef || ''),
        body: { ...body, clientEntryId: proposedId, entry: { ...body.entry, clientEntryId: proposedId } },
        requestId: requestId(), kind: 'entry'
      });
      try {
        assertSession(session,scope);
        const response = await operationQueue.run(operation.id, {manual:operation.status==='failed'}); assertSession(session,scope);
        finishDefectEntry(attemptKey, operation.clientEntryId);
        return { response, operation };
      } catch (error) {
        showQueuedOperationError(error);
        throw error;
      }
    })();
    activeEntrySubmissions.set(queueId, submission);
    try { return await submission; }
    finally { activeEntrySubmissions.delete(queueId); }
  }

  function appendQueuedEntry(process, response, operation, fallback) {
    const raw = response.entry || response.data?.entry || { ...fallback, id: operation.clientEntryId };
    const entry = API.normalizeProcess({ entries:[raw] }, 'x').entries[0];
    entry.clientEntryId=operation.clientEntryId;
    const localFile=fallback?.file || operation.body?.entry?.file;
    if(localFile)entry.file={...localFile,...entry.file,...(response.mediaReceipt?{bufferJobId:response.mediaReceipt.jobId}:{})};
    process.entries = Array.isArray(process.entries) ? process.entries : [];
    const index=process.entries.findIndex(item=>String(item.id||'')===String(entry.id||operation.clientEntryId)||item.id===operation.clientEntryId||item.clientEntryId===operation.clientEntryId);
    if(index<0)process.entries.push(entry);else process.entries[index]={...process.entries[index],...entry};
    return entry;
  }

  async function runPreparedOperations(operations, {stopOnError = false, onProgress} = {}) {
    const session = sessionSnapshot();
    let sent = 0;
    for (const operation of operations) {
      assertSession(session,operation.scope);
      onProgress?.({sent, total:operations.length});
      try {
        const response=await operationQueue.run(operation.id);
        assertSession(session,operation.scope);
        const owner=state.orders.find(item=>String(item.orderRef||item.id)===String(operation.body?.orderRef));
        const process=[owner?._acceptance,owner?._defectSheet].find(item=>item?.documentRef===operation.documentKey);
        if(process)appendQueuedEntry(process,response,operation,{...operation.body.entry,createdAt:operation.createdAt});
        sent++;
        onProgress?.({sent, total:operations.length});
      } catch (error) {
        if (error.queuePaused) throw error;
        showQueuedOperationError(error);
        if (stopOnError) throw error;
      } finally { await refreshQueuedOperations(); }
    }
  }

  async function waitForDocumentEntries(documentKey, onProgress) {
    const session=sessionSnapshot();
    const pending = (await operationQueue.list(session.scope)).filter(item => item.kind === 'entry' && item.documentKey === documentKey);
    assertSession(session,session.scope);
    if (pending.length) await runPreparedOperations(pending, {stopOnError:true, onProgress});
    const remaining = (await operationQueue.list(session.scope)).filter(item => item.kind === 'entry' && item.documentKey === documentKey);
    assertSession(session,session.scope);
    if (remaining.length) throw new Error('Завершение недоступно: не все записи и вложения подтверждены 1С');
  }

  function acceptanceForDocument(documentKey) {
    const order = state.orders.find(item => String(item._acceptance?.documentRef || '') === String(documentKey));
    return order ? {order, process:order._acceptance} : {order:null, process:null};
  }

  async function runQueuedAcceptanceCompletion(documentKey, queuedCompletion = null) {
    return runQueuedDocumentCompletion(documentKey,queuedCompletion);
  }

  async function runQueuedDocumentCompletion(documentKey, queuedCompletion = null, {manual=false} = {}) {
    const session=sessionSnapshot();
    const operations = await operationQueue.list(session.scope); assertSession(session,session.scope);
    const operation = queuedCompletion ? operations.find(item => item.id === queuedCompletion.id) :
      operations.find(item => item.kind === 'complete' && item.documentKey === documentKey);
    if (!operation) return;
    assertSession(session,operation.scope);
    const acceptance = operation.method === '/acceptance/complete';
    const key = `${acceptance?'acceptance':'defects'}:${documentKey}`;
    if (activeCompletions.has(key)) return activeCompletions.get(key);
    if (needsWriteReconciliation(operation.error)) {
      state.completionKey = key;
      state.completionStatus = {key, stage:'error'};
      render();
      showQueuedOperationError({operation,code:operation.error,status:409,diagnostic:operation.diagnostic},{open:true});
      return false;
    }
    const orderRef = String(operation.body?.orderRef || operation.body?.orderId || '');
    const order = state.orders.find(item=>String(item.orderRef || item.id)===orderRef);
    const process = order?.[acceptance?'_acceptance':'_defectSheet'];
    const pendingEntries = operations.filter(item => item.kind === 'entry' && item.documentKey === documentKey);
    const media=mediaClient(session);
    if(media){
      try{await media.connect();await media.completion(operation.method,operationEnvelope(operation),pendingEntries.map(item=>item.requestId));assertSession(session,session.scope);}
      catch(error){if(error.queuePaused)throw error;toast('Команда завершения сохранена на устройстве. Сервер пока недоступен.',true);scheduleQueueResume(5000);}
    }
    if (pendingEntries.length) {
      const failed = pendingEntries.some(item => item.status === 'invalid' || item.status === 'failed');
      state.completionKey = key;
      state.completionStatus = {key, stage:failed ? 'error' : 'waiting'};
      render();
      return;
    }
    const completion = (async () => {
      state.completionKey = key; state.completionStatus = {key, stage:'completing'}; render();
      try {
        await operationQueue.run(operation.id,{manual});
        assertSession(session,session.scope);
        const fields=process?.form?.fields || [], values=operation.body?.formValues || {};
        const mileageField = fields.find(field => /mileage|пробег/i.test(field.id));
        const hoursField = fields.find(field => /engineHours|hours|моточас/i.test(field.id));
        const reasonField = fields.find(field => /reason|appeal|причин/i.test(field.id));
        if (mileageField) order.mileage = String(values[mileageField.id] || '');
        if (hoursField) order.engineHours = String(values[hoursField.id] || '');
        if (reasonField) order.reason = String(values[reasonField.id] || '');
        state.completionStatus = {key, stage:'completed'};
        if(acceptance && order) rememberAcceptance(order,{exists:true,completed:true,documentRef:documentKey});
        if(order) order[acceptance?'_acceptance':'_defectSheet'] = null;
        if(orderRef) await loadSingleOrder(orderRef,{select:false});
        assertSession(session,session.scope);
        toast(acceptance?'Приём завершён, данные сохранены в 1С':'Дефектовка завершена');
        return true;
      } catch (error) {
        if(error.queuePaused) throw error;
        state.completionStatus = {key, stage:'error'};
        showQueuedOperationError(error);
        return false;
      } finally {
        if(activeCompletions.get(key)===completion) activeCompletions.delete(key);
        if(sessionCurrent(session)) {
          if(state.completionKey===key) state.completionKey = '';
          await refreshQueuedOperations();
          if (state.completionStatus?.key === key && state.completionStatus.stage === 'completed') state.completionStatus = null;
          render();
        }
      }
    })();
    activeCompletions.set(key, completion);
    return completion;
  }
  const hasDocumentRef = ref => Boolean(String(ref || '').trim()) && !/^0{8}-0{4}-0{4}-0{4}-0{12}$/.test(String(ref));
  async function loadDefectProcess(fresh, existingDocumentRef, session) {
    const ref = fresh.orderRef || fresh.id;
    const started = await call1C('/defects/start', {orderRef:ref,orderId:ref,existingDocumentRef,includeAttachmentContent:false}, {session});
    const process = API.normalizeProcess(started, 'defectSheet');
    if (!process.entries.length && Array.isArray(fresh.defects)) process.entries = API.normalizeProcess({entries:fresh.defects}, 'defectSheet').entries;
    return process;
  }
  async function retainPendingDefectEntries(process, localSheet, session) {
    if (localSheet?.documentRef !== process.documentRef || !localSheet.entries?.length) return;
    const pending = await operationQueue.list(session.scope);
    assertSession(session,session.scope);
    const ids = new Set(pending.filter(item => item.kind === 'entry' && item.documentKey === process.documentRef).map(item => item.clientEntryId));
    for (const local of localSheet.entries) {
      if (ids.has(local.clientEntryId || local.id) && !process.entries.some(item => item.id === local.id || item.clientEntryId && item.clientEntryId === local.clientEntryId)) process.entries.push(local);
    }
  }
  async function ensureDefectSheet(order = currentOrder(), {refreshExisting = false} = {}) {
    if (!order) throw new Error('Выберите заказ-наряд');
    const session=sessionSnapshot();
    if (!refreshExisting && hasDocumentRef(order._defectSheet?.documentRef)) return order._defectSheet;
    const ref = order.orderRef || order.id;
    if (pendingDefectSheets.has(ref)) return pendingDefectSheets.get(ref);
    const attach = process => {
      assertSession(session);
      if (!hasDocumentRef(process.documentRef)) throw new Error('1С не вернула ссылку на дефектовочную ведомость. Файл не отправлен.');
      for (const item of [order, ...state.orders.filter(item => (item.orderRef || item.id) === ref)]) {
        item._defectSheet = process; item.defectDocumentRef = process.documentRef;
      }
      return process;
    };
    const existing = (documentRef, entries) => attach(API.normalizeProcess({documentRef, entries:entries || []}, 'defectSheet'));
    if (!refreshExisting && hasDocumentRef(order._defectSheet?.documentRef)) return order._defectSheet;
    if (!refreshExisting && hasDocumentRef(order.defectDocumentRef)) return existing(order.defectDocumentRef, order.defects);
    const pending = (async () => {
      // Read the current order first; a stale list must not trigger creation.
      const fresh = await readOrder(ref,session);
      if ((fresh.orderRef || fresh.id) !== ref) throw new Error('Не удалось проверить действующий документ выбранного ЗН');
      const existingRef = fresh.defectDocumentRef || order.defectDocumentRef || order._defectSheet?.documentRef || '';
      if (!refreshExisting && hasDocumentRef(existingRef)) return existing(existingRef, fresh.defects || order.defects);
      const process = await loadDefectProcess(fresh,existingRef,session);
      await retainPendingDefectEntries(process,order._defectSheet,session);
      return attach(process);
    })();
    pendingDefectSheets.set(ref,pending);
    try { return await pending; } finally { pendingDefectSheets.delete(ref); }
  }

  function defectImageSource(file) {
    const direct = String(file?.previewUrl || file?.downloadUrl || '').trim();
    if (/^https?:\/\//i.test(direct) || direct.startsWith('/')) return direct;
    const base64 = String(file?.contentBase64 || '').replace(/^data:[^,]*,/, '');
    return base64 ? `data:${file?.mimeType || 'image/jpeg'};base64,${base64}` : '';
  }

  function renderDefectSheet() {
    const order = currentOrder(), sheet = order?._defectSheet;
    if (!sheet) return;
    const entries = sheet.entries || [];
    const forwarding=['mp','executor','tech'].includes(state.view)&&(state.views.clients||state.views.chat)?window.ITUS_DEFECT_FORWARD_CLIENT:null;
    const entryHtml = entries.length ? entries.map((entry, index) => {
      const file = entry.file;
      const imageSource = entry.type === 'photo' || /^image\//i.test(file?.mimeType || '') ? defectImageSource(file) : '';
      const fileButton = imageSource
        ? `<button class="defect-photo-preview" data-action="defect-media" data-index="${index}" aria-label="${escAttr(file.fileName || 'Фото дефекта')}"><img src="${escAttr(imageSource)}" alt="${escAttr(file.fileName || 'Фото дефекта')}" loading="lazy"><span>${esc(file.fileName || 'Фото дефекта')}</span></button>`
        : file ? (/^(image|video)\//i.test(file.mimeType||'') ? `<button class="entry-file" data-action="defect-media" data-index="${index}"><span class="file-icon">${entry.type === 'video' ? '🎥' : '📷'}</span><span><b>${esc(file.fileName)}</b></span></button>` : `<span>${esc(file.fileName)}</span>`) : '';
      const saveButton=file?`<button type="button" class="button" data-action="defect-download" data-index="${index}" aria-label="Скачать ${escAttr(file.fileName)}">Скачать</button>`:'';
      const verification = state.view === 'tech'
        ? `<label class="setting-row defect-entry-verification"><input type="checkbox" data-action="verify-defect-entry" data-index="${index}" ${entry.verified ? 'checked disabled' : ''}${entry.hasServerEntryRef ? '' : ' disabled'}>Проверено</label>`
        : '';
      const selection=state.view==='mp'&&forwarding?.eligible(entry)?`<label class="defect-forward-choice"><input type="checkbox" data-action="select-defect-forward" data-index="${index}"${forwarding.isSelected(index)?' checked':''}>Выбрать для пересылки</label>`:'';
      return `<div class="entry" data-defect-entry="${index}" tabindex="0" aria-keyshortcuts="Shift+F10"><div class="entry-head"><span>${esc(entry.author || 'Сотрудник')}</span><span>${esc(FEATURES.dateTime(entry.createdAt))}</span></div>${entry.text ? `<div>${esc(entry.text)}</div>` : ''}${fileButton}${saveButton}${verification}${selection}</div>`;
    }).join('') : '<div class="empty">По этому ЗН ранее добавленных дефектов нет.</div>';
    const completionKey = `defects:${sheet.documentRef || ''}`;
    const completing = state.completionKey === completionKey && state.completionStatus?.stage !== 'error';
    const disabled=documentCompletionLocked(sheet.documentRef)?' disabled':'';
    const forwardToolbar=state.view==='mp'&&forwarding?`<div class="defect-forward-toolbar"><span data-defect-forward-count>Выбрано записей: ${forwarding.count()}</span><button class="primary" data-action="defect-forward"${forwarding.count()?'':' disabled'}>Переслать в чат</button></div>`:'';
    showSheet(`Дефектовочная ведомость · ЗН ${order.num}`, `Все записи по этому ЗН · документ 1С: ${sheet.documentRef || 'не указан'}`, `<div class="defect-history">${entryHtml}</div>${forwardToolbar}<label for="defectText">Новая запись</label><textarea id="defectText"${disabled} placeholder="Опишите выявленный дефект"></textarea><div class="grid two" style="margin-top:8px"><button data-action="defect-photo"${disabled}>Фото и видео</button><button data-action="send-defect-text"${disabled}>Добавить текст</button></div><button class="secondary" style="margin-top:8px" data-action="complete-defect-sheet" ${state.busy || disabled ? 'disabled' : ''} aria-busy="${completing}">${completing ? '<span class="spinner"></span> Подтверждаем отправку…' : 'Завершить дефектовку'}</button>`);
  }

  async function openDefectSheet() {
    showSheet('Дефектовочная ведомость', 'Проверяем документ в 1С', '<div class="loading"><span class="spinner"></span>Загрузка…</div>');
    const context=sheetContext();
    try { await ensureDefectSheet(context.order, {refreshExisting:true}); if(!sheetCurrent(context))return; if (state.view === 'mp' && context.order?._acceptance?.active) render(); renderDefectSheet(); }
    catch (error) { if(sheetCurrent(context)) $('sheetBody').innerHTML = `<div class="empty">${esc(error.message)}</div>`; }
  }

  async function verifyDefectEntry(index, control) {
    if (state.view !== 'tech') throw new Error('Проверка строк доступна только технологу');
    const context=sheetContext(),order=context.order,sheet=order?._defectSheet,entry=sheet?.entries?.[index];
    const entryRef=String(entry?.entryRef || (entry?.hasServerEntryRef ? entry.id : '') || '').trim();
    if (!sheet?.documentRef || !entryRef) throw new Error('1С не вернула идентификатор строки дефектовки');
    if (entry.verified) return true;
    const key=`${sheet.documentRef}:${entryRef}`;
    if (pendingDefectVerifications.has(key)) return false;
    pendingDefectVerifications.add(key);
    if(control){control.checked=true;control.disabled=true;control.setAttribute?.('aria-busy','true');}
    try {
      const response=await call1C('/defects/entries/verify',{...orderPayloadFor(order),documentRef:sheet.documentRef,entryRef,verified:true},{session:context.session});
      if(!sheetCurrent(context)||state.view!=='tech')return false;
      const result=response?.data?.entry || response?.entry || response?.data || response || {};
      if(result.verified!==true && result.checked!==true)throw new Error('1С не подтвердила проверку строки дефектовки');
      for(const item of sheet.entries)if(String(item.entryRef || '')===entryRef)item.verified=true;
      renderDefectSheet();toast('Строка дефектовки проверена');return true;
    } catch(error) {
      if(sheetCurrent(context)&&control?.isConnected!==false){control.checked=false;control.disabled=false;control.removeAttribute?.('aria-busy');}
      throw error;
    } finally { pendingDefectVerifications.delete(key); }
  }

  async function defectAttachment(context,entry,preferTicket) {
    const file=entry.file;
    if(!(preferTicket&&file.fileRef&&file.sizeBytes>10*1024*1024)){
      if(file.contentBlob)return {blob:file.contentBlob};
      if(file.contentBase64)return {base64:file.contentBase64};
    }
    if(file.downloadUrl&&(!file.fileRef||!preferTicket))return {url:file.downloadUrl};
    if(!file.fileRef)throw Error('1С не передала ссылку или содержимое файла');
    const media=mediaClient(context.session);
    if(!media)throw Error('Подключение файлов недоступно');
    const documentRef=context.order._defectSheet.documentRef;
    try {
      const result=await media.attachment('/defects/start',{...authPayload(),max:maxContext(),miniApp:'ITUS',version:CONFIG.version,...orderPayloadFor(context.order),
        documentRef,existingDocumentRef:documentRef,attachmentRef:file.fileRef,entryRef:entry.entryRef||entry.id,requestId:requestId()},file.sizeBytes);
      return {url:result.url,ticket:true,expires:Date.now()+9*60*1000};
    } catch(error) {
      const link=preferTicket&&sheetCurrent(context)&&context.order._defectSheet.documentRef===documentRef
        &&context.order._defectSheet.entries.includes(entry)&&window.ITUS_ATTACHMENT_SAVE.selectedLinkOnMismatch(error,file);
      if(link)return {url:link};
      throw error;
    }
  }

  async function openDefectMedia(index,returnFocus,download=false) {
    const context=sheetContext(),entry=context.order?._defectSheet?.entries?.[index],file=entry?.file;
    if(!file)return;
    const mimeType=file.mimeType||'application/octet-stream',fileName=file.fileName;
    const saving=download||!/^(image|video)\//.test(mimeType);
    const record=await defectAttachment(context,entry,saving);
    if(!sheetCurrent(context))return;
    const save=async(viewerCurrent=()=>true)=>{
      const active=()=>viewerCurrent()&&sheetCurrent(context);
      if(!active())return;
      const refresh=record.ticket ? record.expires<=Date.now() : !saving&&file.fileRef&&(record.url||file.sizeBytes>10*1024*1024);
      const source=refresh?await defectAttachment(context,entry,true):record;
      return window.ITUS_ATTACHMENT_SAVE.save({fileName,mimeType,...source},active);
    };
    if(saving)return save();
    const blob=record.blob||(record.base64&&window.ITUS_ATTACHMENT_SAVE.asBlob(record.base64,mimeType));
    const url=blob?URL.createObjectURL(blob):record.url;
    window.ITUS_DOCUMENT_MEDIA_VIEWER_CLIENT.open({url,mimeType,fileName,ownedUrl:Boolean(blob),returnFocus,onDownload:save});
  }

  async function openAcceptancePhotoSheet() {
    const order = currentOrder();
    const process = order?._acceptance;
    if (!process?.documentRef) {
      toast('Сначала создайте акт приёма', true);
      return;
    }
    if(documentCompletionLocked(process.documentRef)) return toast('Завершение уже сохранено. Статус доступен в очереди.',true);
    if (!window.ITUS_MEDIA_PICKER?.create) {
      showSheet('Приём автомобиля', `Документ 1С: ${process.documentRef || 'не указан'}`, '<div class="grid two"><button class="primary" data-action="acceptance-photo">Фото</button><button class="secondary" data-action="acceptance-video">Видео</button></div>');
      return;
    }
    openMediaPicker({ type:'acceptance' });
  }

  async function uploadAcceptanceFile(file, kind) {
    const session=sessionSnapshot();
    const order = currentOrder();
    const process = order?._acceptance;
    if (!process?.documentRef) throw new Error('Сначала создайте акт приёма');
    await assertDocumentEditable(process.documentRef,session);
    toast('Подготавливаем файл для акта приёма…');
    const payload = await fileToPayload(file, kind);
    assertSession(session,session.scope);
    await assertDocumentEditable(process.documentRef,session);
    const attemptKey = defectEntryKey(order, process.documentRef, kind, file);
    const requestBody = { ...orderPayloadFor(order), documentRef: process.documentRef, entry: { type: kind, file: payload } };
    let response, operation;
    try { ({response, operation} = await sendQueuedEntry(attemptKey, '/defects/entries/add', requestBody)); }
    catch (error) {
      if (error.status === 404) throw new Error('Фото получено, но метод /defects/entries/add отсутствует в 1С. Попросите администратора 1С добавить метод; файл не сохранён.');
      throw error;
    }
    appendQueuedEntry(process, response, operation, { type:kind, file:operation.body.entry.file, createdAt:nowIso(), author:state.user?.name || '' });
    render(); toast('Файл добавлен в акт приёма');
  }

  async function sendDefectText() {
    const session=sessionSnapshot(), order=currentOrder();
    const text = String($('defectText')?.value || '').trim();
    if (!text) return toast('Введите описание дефекта', true);
    const sheet = await ensureDefectSheet(order); assertSession(session,session.scope);
    await assertDocumentEditable(sheet.documentRef,session);
    const attemptKey = defectEntryKey(order, sheet.documentRef, 'text', text);
    const {response, operation} = await sendQueuedEntry(attemptKey, '/defects/entries/add', {...orderPayloadFor(order),documentRef:sheet.documentRef,entry:{type:'text',text}});
    appendQueuedEntry(sheet, response, operation, { type:'text', text, createdAt:nowIso(), author:state.user?.name || '' });
    renderDefectSheet(); toast('Запись добавлена в дефектовку');
  }

  function choosePhoto(target) {
    openMediaPicker(target);
  }

  function openMediaPicker(target) {
    const targetOrder=currentOrder(),targetSession=sessionSnapshot();
    const process=target.type==='acceptance'?currentOrder()?._acceptance:target.type==='defect'?currentOrder()?._defectSheet:null;
    if(documentCompletionLocked(process?.documentRef)) return toast('Завершение уже сохранено. Статус доступен в очереди.',true);
    if (!mediaPicker && window.ITUS_MEDIA_PICKER?.create) {
      mediaPicker = window.ITUS_MEDIA_PICKER.create({ showSheet, closeSheet, toast, limits: { photo:CONFIG.maxPhotoBytes, video:CONFIG.maxVideoBytes } });
    }
    if (!mediaPicker) return configureFilePicker(target, 'image/*,video/*', null, true);
    const labels = { acceptance: 'акт приёма', defect: 'дефектовку', client: 'чат с клиентом', chat: 'внутренний чат', messenger: 'чат' };
    const queueTarget = target.type === 'acceptance' || target.type === 'defect';
    mediaPicker.open({
      hint: `Файлы будут отправлены в ${labels[target.type] || 'текущий раздел'} по одному действию.`,
      onCommit: queueTarget ? files => {assertSession(targetSession);return commitMediaBatch(target.type, files,targetOrder);} : target.type==='messenger' ? files => messenger.enqueueMediaBatch(files,target) : null,
      onSend: async (file, kind, uploadId) => {
        toast(`Загрузка файла «${file.name || 'вложения'}»…`);
        if (target.type === 'messenger') return messenger.upload(file, { ...target, kind });
        if (target.type === 'acceptance') return uploadAcceptanceFile(file, kind);
        if (target.type === 'defect') return uploadDefectFile(file, kind);
        if (target.type === 'client') return sendClientFile(file, kind, uploadId);
        if (target.type === 'chat') return sendChatFile(file, kind, uploadId);
        throw new Error('Не определено место прикрепления файла');
      }
    });
  }

  async function commitMediaBatch(type, files, targetOrder = currentOrder()) {
    const session=sessionSnapshot();
    if (!operationQueue || !files.length) throw new Error('Очередь отправки недоступна');
    const order = targetOrder;
    if (!order) throw new Error('Сначала выберите заказ-наряд');
    const orderData = orderPayloadFor(order);
    const process = type === 'acceptance' ? order._acceptance : await ensureDefectSheet(order);
    assertSession(session,session.scope);
    if (!process?.documentRef) throw new Error(type === 'acceptance' ? 'Сначала создайте акт приёма' : 'Не найден документ дефектовки');
    const documentKey = String(process.documentRef);
    const scope = queueScope();
    await assertDocumentEditable(documentKey,session);
    // Finish every conversion before opening the atomic IndexedDB transaction.
    const preparedFiles = [];
    for(const item of files) { assertSession(session,scope); preparedFiles.push({...item,payload:await fileToPayload(item.file,item.kind)}); }
    assertSession(session,scope);
    const definitions = preparedFiles.map(item => {
      const attemptKey = [orderData.orderRef, documentKey, item.kind, item.uploadId].join('|');
      const clientEntryId = item.uploadId;
      const body = { ...orderData, documentRef:documentKey, clientEntryId, entry:{ type:item.kind, file:item.payload, clientEntryId } };
      return { id:`${scope}:entry:${attemptKey}`, scope, method:'/defects/entries/add', documentKey, clientEntryId, body, requestId:requestId(), kind:'entry' };
    });
    await assertDocumentEditable(documentKey,session);
    const operations = await operationQueue.prepareBatch(definitions);
    assertSession(session,scope);
    await refreshQueuedOperations();
    process.entries = Array.isArray(process.entries) ? process.entries : [];
    for (const [index, operation] of operations.entries()) {
      if (!process.entries.some(entry => entry.id === operation.clientEntryId)) {
        const item = preparedFiles[index];
        process.entries.push(API.normalizeProcess({entries:[{id:operation.clientEntryId,type:item.kind,file:item.payload,createdAt:nowIso(),author:state.user?.name || ''}]}, 'x').entries[0]);
      }
    }
    // The picker may now close; transport no longer references its File objects or DOM.
    void runPreparedOperations(operations).then(async () => {
      assertSession(session,scope);
      await runQueuedDocumentCompletion(documentKey);
      render();
    }).catch(error=>{if(!error.queuePaused && sessionCurrent(session)) showQueuedOperationError(error);});
    return operations;
  }

  function configureFilePicker(target, accept, capture, multiple = false) {
    const input = $('filePicker');
    state.fileTarget = {...target,orderRef:currentOrder()?.orderRef||currentOrder()?.id,session:sessionSnapshot()}; input.value = ''; input.accept = accept || '*/*'; input.multiple = multiple;
    if (capture) input.setAttribute?.('capture', capture); else input.removeAttribute?.('capture');
    input.click?.();
  }

  async function fileToPayload(file, kind) {
    if(window.ITUS_VIDEO_TRANSPORT?.isVideo(file) || /^video\//i.test(file.type || ''))kind='video';
    let blob = file;
    if (kind === 'photo' && /^image\//.test(file.type)) blob = await compressImage(file);
    const limit = kind === 'photo' ? CONFIG.maxPhotoBytes : (kind === 'video' ? CONFIG.maxVideoBytes : CONFIG.maxDocumentBytes);
    if (limit > 0 && blob.size > limit) {
      const actualMb = (blob.size / 1024 / 1024).toFixed(1);
      const limitMb = (limit / 1024 / 1024).toFixed(0);
      throw new Error(`Размер файла ${actualMb} МБ превышает допустимый предел ${limitMb} МБ`);
    }
    if(kind==='video' || blob.size>10*1024*1024) {
      if(!blob.size)throw new Error('Файл пуст');
      return {fileName:file.name || `${kind}-${Date.now()}`,mimeType:kind==='video'?(window.ITUS_VIDEO_TRANSPORT?.mime(file) || blob.type || 'video/mp4'):(blob.type || file.type || 'application/octet-stream'),sizeBytes:blob.size,contentBlob:blob,clientFileId:requestId(),transport:blob.size>10*1024*1024?'s3':'direct'};
    }
    const dataUrl = await new Promise((resolve, reject) => { const reader = new FileReader(); reader.onload = () => resolve(reader.result); reader.onerror = reject; reader.readAsDataURL(blob); });
    const mimeType = blob.type || file.type || 'application/octet-stream';
    const originalName = file.name || `${kind}-${Date.now()}`;
    const imageExtension = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' }[mimeType];
    const fileName = kind === 'photo' && imageExtension
      ? `${originalName.replace(/\.[^.]*$/, '') || `photo-${Date.now()}`}.${imageExtension}`
      : originalName;
    return { fileName, mimeType, sizeBytes: blob.size, contentBase64: String(dataUrl).split(',')[1], clientFileId: requestId() };
  }

  async function compressImage(file) {
    if (file.size < 900 * 1024) return file;
    let image;
    try {
      if (typeof createImageBitmap === 'function') image = await createImageBitmap(file);
      else {
        const url = URL.createObjectURL(file);
        try { image = await new Promise((resolve,reject) => {
          const img = new Image(); img.onload=()=>resolve(img); img.onerror=reject; img.src=url;
        }); } finally { URL.revokeObjectURL(url); }
      }
    } catch { return file; } // Unsupported phone format: retain original file and size checks.
    const max = 1600, scale = Math.min(1, max / Math.max(image.width, image.height));
    const canvas = document.createElement('canvas'); canvas.width = Math.round(image.width * scale); canvas.height = Math.round(image.height * scale);
    canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', .82));
    image.close?.(); return blob || file;
  }

  async function uploadDefectFile(file, kind) {
    const session=sessionSnapshot();
    const order = currentOrder();
    const targetOrder = orderPayload();
    const sheet = await ensureDefectSheet(order);
    await assertDocumentEditable(sheet.documentRef,session);
    toast('Подготавливаем файл…');
    const payload = await fileToPayload(file, kind);
    assertSession(session,session.scope);
    await assertDocumentEditable(sheet.documentRef,session);
    const attemptKey = defectEntryKey(order, sheet.documentRef, kind, file);
    const {response, operation} = await sendQueuedEntry(attemptKey, '/defects/entries/add', { ...targetOrder, documentRef: sheet.documentRef, entry: { type: kind, file: payload } });
    appendQueuedEntry(sheet, response, operation, { type:kind, file:operation.body.entry.file, createdAt:nowIso(), author:state.user?.name || '' });
    render(); if (!$('overlay').classList.contains('hidden')) renderDefectSheet(); toast('Файл добавлен в дефектовку');
  }

  async function completeDefectSheet() {
    const session=sessionSnapshot(), order=currentOrder(), sheet = order?._defectSheet; if (!sheet) return;
    const key = `defects:${sheet.documentRef || ''}`;
    if (activeCompletions.has(key)) return activeCompletions.get(key);
    if (state.busy) return;
    const scope=session.scope;
    const completion=await operationQueue.prepare({id:`${scope}:complete:defects:${sheet.documentRef}`,scope,method:'/defects/complete',body:{...orderPayloadFor(order),documentRef:sheet.documentRef},documentKey:String(sheet.documentRef),requestId:requestId(),kind:'complete'});
    assertSession(session,scope); state.completionKey=key;state.completionStatus={key,stage:'waiting'};
    closeSheet(); await refreshQueuedOperations();
    await runQueuedDocumentCompletion(String(sheet.documentRef),completion);
    scheduleQueueResume();
  }

  async function loadClientTopics() {
    const response = await call1C('/clients/topics/list', { status: 'active' });
    state.clientTopics = API.extractItems(response, ['topics']).map(API.normalizeTopic);
    if (!state.clientTopics.some(item => item.ref === state.selectedClientTopic)) state.selectedClientTopic = state.clientTopics[0]?.ref || '';
    if (state.selectedClientTopic) await loadClientMessages(state.selectedClientTopic, true);
    render();
  }

  async function loadClientMessages(ref, silent = false) {
    const response = await call1C('/clients/messages/list', { topicRef: ref, topicId: ref }, { silent });
    state.clientMessages[ref] = API.extractItems(response, ['messages']).map(API.normalizeMessage);
  }

  async function sendClientMessage() {
    const text = String($('clientMessage')?.value || '').trim(); if (!text) return toast('Введите сообщение клиенту', true);
    const ref = state.selectedClientTopic;
    await call1C('/clients/messages/send', { topicRef: ref, topicId: ref, clientMessageId: requestId(), text });
    await loadClientMessages(ref); render(); toast('Сообщение отправлено клиенту через 1С');
  }

  async function sendClientFile(file, kind, clientMessageId = requestId()) {
    const payload = await fileToPayload(file, kind);
    const ref = state.selectedClientTopic;
    await call1C('/clients/files/send', { topicRef: ref, topicId: ref, clientMessageId, file: payload, kind });
    await loadClientMessages(ref); render(); toast('Вложение отправлено клиенту через 1С');
  }

  async function loadChatGroups() {
    const response = await call1C('/internal-chat/groups/list', {});
    state.chatGroups = API.extractItems(response, ['groups']).map(API.normalizeTopic)
      .sort((a, b) => Number(Boolean(b.common)) - Number(Boolean(a.common)));
    if (!state.chatGroups.some(item => item.ref === state.selectedChatGroup)) state.selectedChatGroup = state.chatGroups[0]?.ref || '';
    if (state.selectedChatGroup) await loadChatMessages(state.selectedChatGroup, true);
    render();
  }

  async function loadChatMessages(ref, silent = false) {
    const response = await call1C('/internal-chat/messages/list', { groupRef: ref, groupId: ref }, { silent });
    state.chatMessages[ref] = API.extractItems(response, ['messages']).map(API.normalizeMessage);
  }

  async function sendChatMessage() {
    const text = String($('chatMessage')?.value || '').trim(); if (!text) return toast('Введите сообщение', true);
    const ref = state.selectedChatGroup;
    await call1C('/internal-chat/messages/send', { groupRef: ref, groupId: ref, clientMessageId: requestId(), text });
    await loadChatMessages(ref); render(); toast('Сообщение отправлено в группу через 1С');
  }

  async function sendChatFile(file, kind, clientMessageId = requestId()) {
    const payload = await fileToPayload(file, kind);
    const ref = state.selectedChatGroup;
    await call1C('/internal-chat/files/send', { groupRef: ref, groupId: ref, clientMessageId, file: payload, kind });
    await loadChatMessages(ref); render(); toast('Вложение отправлено в группу через 1С');
  }

  function startPolling() {
    clearInterval(state.pollTimer);
    if (CONFIG.pollMs < 2000) return;
    pollNotifications();
    state.pollTimer = setInterval(pollNotifications, Math.max(60000, CONFIG.pollMs));
  }

  async function notificationRegistration() {
    if (!('serviceWorker' in navigator)) return null;
    await navigator.serviceWorker.register(new URL('./notification-sw.js', document.baseURI), {scope:new URL('./', document.baseURI).pathname});
    return navigator.serviceWorker.ready;
  }

  function webPushSupported() {
    return Boolean(window.ITUS_WEB_PUSH?.ready());
  }
  function base64UrlBytes(value) {
    const text = String(value || '').replace(/-/g,'+').replace(/_/g,'/');
    const raw = atob(text + '='.repeat((4 - text.length % 4) % 4));
    return Uint8Array.from(raw, char => char.charCodeAt(0));
  }
  function pushPayload(subscription) {
    const json = subscription.toJSON();
    return { subscription:{endpoint:json.endpoint,keys:{p256dh:json.keys?.p256dh || '',auth:json.keys?.auth || ''}},
      clientInstanceId:pushClientInstanceId(),
      platform:'web', userId:state.userId };
  }
  function pushClientInstanceId() {
    const stored = localStorage.getItem('itus.push.instance');
    if (stored) return stored;
    const id = requestId(); localStorage.setItem('itus.push.instance', id); return id;
  }
  let webPushRegistered = false;
  async function syncExistingWebPush() {
    if (window.ITUS_NATIVE_PUSH?.supported?.() || !window.ITUS_WEB_PUSH) return;
    const owner = state.userId;
    try {
      const subscription = await window.ITUS_WEB_PUSH.existing();
      if (!subscription || !owner || state.userId !== owner) return;
      if(ENVIRONMENTS)await ENVIRONMENTS.begin(mediaClient(),{subscription:subscription.toJSON()});
      const response = await call1C('/notifications/push/subscribe', pushPayload(subscription), {silent:true});
      if(response?.data?.registered===true&&state.userId===owner&&ENVIRONMENTS)await ENVIRONMENTS.bind(mediaClient(),{subscription:subscription.toJSON()});
      if (state.userId === owner) webPushRegistered = response?.data?.registered === true;
    } catch { console.warn('Не удалось подтвердить Web Push в 1С; повторите подключение в настройках уведомлений.'); }
  }
  async function registerWebPush() {
    const owner = state.userId;
    if (!webPushSupported()) {
      await window.ITUS_WEB_PUSH?.prepare();
      showNotificationSettings();
      throw new Error(window.ITUS_WEB_PUSH?.reason() || 'Настройки загружены. Нажмите «Подключить Push» ещё раз.');
    }
    const subscription = await window.ITUS_WEB_PUSH.subscribe();
    if (!owner || state.userId !== owner) throw new Error('Пользователь изменился. Повторите подключение Push.');
    if(ENVIRONMENTS)await ENVIRONMENTS.begin(mediaClient(),{subscription:subscription.toJSON()});
    const response = await call1C('/notifications/push/subscribe', pushPayload(subscription), {silent:true});
    if (response?.data?.registered !== true) throw new Error('1С не подтвердила регистрацию Web Push');
    webPushRegistered = true;
    if(ENVIRONMENTS)await ENVIRONMENTS.bind(mediaClient(),{subscription:subscription.toJSON()});
    enableSystemPreference();
    return subscription;
  }
  async function unregisterWebPush({destroy=true}={}) {
    webPushRegistered = false;
    if (!('serviceWorker' in navigator)) return;
    let subscription;
    try {
      const registration = await navigator.serviceWorker.getRegistration(new URL('./',document.baseURI).pathname);
      subscription = await registration?.pushManager?.getSubscription();
      if (subscription && state.userId) await call1C('/notifications/push/unsubscribe', pushPayload(subscription), {silent:true});
    } catch (error) { console.warn('Push unsubscribe:',error.message); }
    finally { if(destroy)try { await subscription?.unsubscribe(); } catch {} }
  }
  async function startNativePush() {
    const session=sessionSnapshot();
    const nativePush = window.ITUS_NATIVE_PUSH;
    if (!nativePush?.supported?.() || !state.userId) return;
    try {
      return await nativePush.start({
        onToken: async token => {
          if (!token) return;
          assertSession(session,session.scope);
          if(ENVIRONMENTS)await ENVIRONMENTS.begin(mediaClient(session),{token});
          const response=await call1C('/notifications/push/subscribe', {platform:'android',token,userId:session.userId,
            clientInstanceId:pushClientInstanceId()}, {silent:true,session});
          if(response?.data?.registered!==true) throw new Error('1С не подтвердила регистрацию Android Push');
          assertSession(session,session.scope);
          if(ENVIRONMENTS)await ENVIRONMENTS.bind(mediaClient(session),{token});
          return true;
        }
      });
    } catch (error) { console.warn('Native push start:',error.message); return false; }
  }
  function normalizePushTarget(data) {
    const payload = data?.data && typeof data.data === 'object' ? data.data : data;
    const type = String(payload?.type || '').trim();
    if(type==='app_update_available')return /^\d+\.\d+\.\d+$/.test(payload.version||'')&&/^\d{1,10}$/.test(String(payload.versionCode||''))&&Number(payload.versionCode)>0&&Number(payload.versionCode)<=2100000000?{type,eventId:String(payload.eventId||'app-update-'+payload.versionCode)}:null;
    const orderRef = String(payload?.orderRef || payload?.orderId || '').trim();
    const topicRef = String(payload?.topicRef || payload?.topicId || '').trim();
    if (type === 'defect_complete') {
      const documentRef = String(payload.documentRef || payload.payload?.documentRef || '').trim();
      return hasDocumentRef(orderRef) && hasDocumentRef(documentRef)
        ? {type,orderRef,documentRef,eventId:String(payload.eventId || payload.notificationId || '')} : null;
    }
    if (type === 'internal_chat_message') return topicRef ? {type,topicRef,eventId:String(payload?.eventId || payload?.notificationId || payload?.messageId || '')} : null;
    if (type === 'quality_control_requested') return orderRef ? {type,orderRef,payload:payload?.payload,message:payload?.message,eventId:String(payload?.eventId || payload?.notificationId || '')} : null;
    if (type === 'new_messages') return topicRef ? {type,topicRef,eventId:String(payload?.eventId || payload?.notificationId || payload?.messageId || '')} : null;
    if (orderRef) return {type,orderRef,eventId:String(payload?.eventId || payload?.notificationId || '')};
    return null;
  }
  function refreshOpenInternalChatFromPush(data) {
    const target = normalizePushTarget(data);
    return target?.type === 'internal_chat_message' ? Boolean(messenger?.refreshInternalThreadFromPush?.(target.topicRef)) : false;
  }
  function pushTargetKey(target) { return target.eventId || `${target.type}:${target.topicRef || target.orderRef || ''}:${target.documentRef || ''}`; }
  async function openQualityPushTarget(target) {
    if (!state.views.tech) throw new Error('Выходной контроль недоступен для вашей роли');
    await loadSingleOrder(target.orderRef);
    state.view = 'tech';
    const order = currentOrder();
    if (target.payload?.survey) order._quality = API.normalizeProcess({ qualityControl: target.payload }, 'qualityControl');
    else await startQuality('notification');
    render();
    toast(target.message || 'Открыт запрос выходного контроля');
  }
  async function openCompletedDefectPushTarget(target) {
    const allowed = ['orders','mp','executor','tech'];
    const view = [state.view === 'orders' ? viewForCurrentUser() : state.view, viewForCurrentUser(), ...allowed]
      .find(candidate => allowed.includes(candidate) && state.views[candidate]);
    if (!view) throw new Error('Заказ-наряды недоступны для вашей роли');
    const session = sessionSnapshot(), context = sheetContext(), previousView = state.view;
    const selection = ++orderSelectionRevision;
    orderLoadingRef = '';
    const current = () => selection === orderSelectionRevision && sheetCurrent(context) && state.view === previousView
      && (!target.activationId || ENVIRONMENTS?.accepts(target, state.userId));
    let order;
    try {
      order = await readOrder(target.orderRef,session);
    } catch (error) {
      // Only a failed order lookup can be resumed. Business operations use their own queues.
      const lostConnection = ['TIMEOUT','NETWORK_TIMEOUT','NETWORK_CONNECT','NETWORK_IO','NETWORK_OFFLINE',
        'NETWORK_CHANGED','NETWORK_DNS','NETWORK_BUSY'].includes(error?.code);
      if (lostConnection && current()) interruptedDefectRead = {target,current};
      throw error;
    }
    if (!current()) return false;
    if ((order.orderRef || order.id) !== target.orderRef) throw new Error('Заказ-наряд не найден или недоступен');
    if (order.defectDocumentRef !== target.documentRef) throw new Error('Дефектовка не найдена или не соответствует заказ-наряду');
    const process = await loadDefectProcess(order,target.documentRef,session);
    if (!current()) return false;
    if (process.documentRef !== target.documentRef) throw new Error('1С вернула другую дефектовочную ведомость');
    const localOrder = state.orders.find(item => (item.orderRef || item.id) === target.orderRef);
    await retainPendingDefectEntries(process,localOrder?._defectSheet,session);
    if (!current()) return false;
    mergeOrder(order);
    state.selectedOrderId = order.id;
    currentOrder()._defectSheet = process;
    state.view = view;
    render(); renderDefectSheet();
    return true;
  }
  async function applyPushTarget(target) {
    if (target.type === 'defect_complete') return openCompletedDefectPushTarget(target);
    if(target.type==='app_update_available'){appUpdater?.show();return;}
    if (target.type === 'internal_chat_message') {
      if (!state.views.chat) throw new Error('Внутренние чаты недоступны для вашей роли');
      await setView('chat');
      if (!await messenger?.openThread?.('staff', target.topicRef)) throw new Error('Чат не найден или недоступен');
      return;
    }
    if (target.type === 'quality_control_requested') return openQualityPushTarget(target);
    if (target.type === 'new_messages') {
      if (!state.views.clients) throw new Error('Чаты с клиентами недоступны для вашей роли');
      await setView('clients');
      if (!await messenger?.openThread?.('clients', target.topicRef)) throw new Error('Чат не найден или недоступен');
      return;
    }
    await loadSingleOrder(target.orderRef);
    state.view = target.type === 'executor_assigned' ? 'executor' : 'orders';
    render();
  }
  async function applyPendingPushTarget() {
    if (!pendingPushTarget || !state.initialized || !state.userId) return false;
    const target = pendingPushTarget; pendingPushTarget = null;
    return openPushTarget(target, {alreadyQueued:true});
  }
  async function openPushTarget(data, {alreadyQueued=false} = {}) {
    const payload = data?.data || data;
    if (ENVIRONMENTS && !ENVIRONMENTS.accepts(payload, state.userId)) return false;
    const target = alreadyQueued ? data : normalizePushTarget(payload);
    if (!target) { toast('В Push-уведомлении нет корректной цели', true); return false; }
    if (ENVIRONMENTS) Object.assign(target,{environment:payload.environment,activationId:payload.activationId});
    if (!state.userId || !state.initialized) {
      pendingPushTarget = target;
      if (!state.userId) toast('Войдите в приложение, чтобы открыть Push-уведомление');
      return false;
    }
    const key = pushTargetKey(target);
    if (handledPushTargets.has(key)) return true;
    interruptedDefectRead = null;
    handledPushTargets.add(key);
    if (handledPushTargets.size > 100) handledPushTargets.delete(handledPushTargets.values().next().value);
    try {
      if (await applyPushTarget(target) === false) { handledPushTargets.delete(key); return false; }
      return true;
    }
    catch (error) { handledPushTargets.delete(key); toast(error.message || 'Не удалось открыть Push-уведомление', true); return false; }
  }
  function localPushTarget(data){
    if(!ENVIRONMENTS)return data;
    return {...data,environment:ENVIRONMENTS.id,activationId:ENVIRONMENTS.activationId()};
  }

  const nativeNotifications = window.ITUSNativeNotifications;
  const nativePush = () => window.ITUS_NATIVE_PUSH?.supported?.() ? window.ITUS_NATIVE_PUSH : null;
  function notificationPermission() {
    if (nativePush()) return nativePush().permission();
    if (nativeNotifications) return nativeNotifications.permission();
    return 'Notification' in window ? Notification.permission : 'не поддерживается';
  }
  function enableSystemPreference() {
    if (notificationPermission() !== 'granted') return false;
    localStorage.setItem('itus.notifications.'+cacheOwner(),
      JSON.stringify({...FEATURES.preferences(cacheOwner()),system:true}));
    showNotificationSettings();
    toast('Уведомления разрешены');
    return true;
  }
  window.addEventListener('itus-notification-permission', () => {
    if (!enableSystemPreference()) {showNotificationSettings();toast('Разрешение не получено',true);}
  });

  function showNotificationSettings() {
    const prefs = FEATURES.preferences(cacheOwner());
    const labels = {new_messages:'Новые сообщения бота',defect_complete:'Завершение дефектовки',executor_assigned:'Назначение исполнителем',executor_changed:'Изменение исполнителя',task_assigned:'Новая задача',quality_control_requested:'Запрос выходного контроля'};
    const types = FEATURES.typesFor(state.user);
    const native = nativePush();
    const deviceButton = native
      ? '<button data-action="enable-system-notifications">Подключить Push на устройстве</button>'
      : '<button data-action="enable-web-push">Подключить Push</button>';
    showSheet('Уведомления', 'Настройки этого пользователя на этом устройстве',
      types.map(type => '<label class="setting-row"><input type="checkbox" data-notification-pref="'+type+'" '+(prefs[type]?'checked':'')+'>'+labels[type]+'</label>').join('') +
      (!types.length ? '<p>1С не передала известную роль. Уведомления не запрашиваются.</p>' : '') +
      '<label class="setting-row"><input type="checkbox" data-notification-pref="system" '+(prefs.system?'checked':'')+'>Показывать системные уведомления</label>' +
      '<p>Разрешение устройства: '+esc(notificationPermission())+'</p>' +
      (!native ? '<p>'+esc(window.ITUS_WEB_PUSH?.reason() || 'Web Push доступен. Разрешение браузера само по себе ещё не подтверждает регистрацию в 1С.')+'</p>' : '') +
      '<div class="grid">'+deviceButton+'<button data-action="save-notifications">Сохранить</button></div>' +
      '<p class="tiny">На Android используется Firebase Push; в браузере — Web Push. Закрытые ключи хранятся только на сервере. В Windows разрешите уведомления Яндекс Браузера и отключите режим «Не беспокоить» для проверки.</p>');
  }

  async function showPolledDefectNotification(event,session) {
    const normalized = normalizePushTarget(event);
    if (!normalized) return;
    const target = localPushTarget(normalized);
    const current = () => sessionCurrent(session) && (!ENVIRONMENTS || ENVIRONMENTS.accepts(target,session.userId));
    if (!current()) return;
    const url = new URL('./',document.baseURI);
    url.searchParams.set('push','1');
    for (const [key,value] of Object.entries(target)) url.searchParams.set(key,value);
    const options = {body:event.message,tag:event.eventId,icon:new URL('./assets/itus-logo.png',document.baseURI).href,
      data:{url:url.href,environment:target.environment,activationId:target.activationId}};
    try {
      const registration = await notificationRegistration();
      if (!current()) return;
      if (registration) { await registration.showNotification(event.title,options); return; }
    } catch { /* Some desktop browsers only support page notifications. */ }
    if (!current()) return;
    const notification = new Notification(event.title,options);
    notification.onclick = () => {
      notification.close();
      if (current()) { window.focus(); void openPushTarget(target); }
    };
  }
  async function pollNotifications() {
    const types = FEATURES.typesFor(state.user);
    if(state.views.chat&&state.chatCapabilities?.reactions)types.push('message_reaction_changed');
    if (!state.userId || !state.initialized || !types.length || state.polling) return;
    const userId = state.userId;
    const session = sessionSnapshot();
    const unreadRevision = state.unreadRevision;
    state.polling = true;
    try {
      // Лёгкий запрос: 1С возвращает только новые события и счётчики.
      // История чатов, документы и медиа здесь не запрашиваются.
      const response = await call1C('/notifications/poll', {
        cursor: state.notificationCursor, limit: 5, light: true, onlyUnread: true,
        includeChatHistory: false, role: state.user.roleName || state.user.role,
        roleName: state.user.roleName || '',
        types, ...(types.length === 1 ? {type:types[0]} : {}),
        includeUnreadCount: types.includes('new_messages'),
        botId: state.clientBotId
      }, { silent:true });
      if (state.userId !== userId) return;
      const data = response.data || response;
      const count = FEATURES.unread(data);
      if (count !== null && state.unreadRevision === unreadRevision) state.unreadMessages = count;
      state.notificationCursor = String(data.nextCursor || data.cursor || state.notificationCursor || '');
      const prefs = FEATURES.preferences(ENVIRONMENTS?.cacheOwner(userId)||userId);
      for (const raw of API.extractItems(response, ['events','notifications'])) {
        if(raw.type==='message_reaction_changed'&&state.views.chat&&state.chatCapabilities?.reactions){await messenger?.notify(raw);continue;}
        const type = normalizedNotificationType(raw.type || raw.eventType);
        if (!types.includes(type)) continue;
        const event = {eventId:String(raw.eventId || raw.id || JSON.stringify(raw)), type,
          title:String(raw.title || 'Уведомление из 1С'),message:String(raw.message || raw.text || ''),
          orderRef:String(raw.orderRef || raw.orderId || raw.payload?.orderRef || ''),
          documentRef:String(raw.documentRef || raw.payload?.documentRef || ''),payload:raw.payload || {}};
        if (state.seenEvents.has(event.eventId)) continue;
        if (type === 'new_messages' && count === null && state.unreadRevision === unreadRevision) {
          const eventCount = FEATURES.unread(raw.payload || raw);
          if (eventCount !== null) state.unreadMessages = eventCount;
        }
        state.seenEvents.add(event.eventId);
        if (state.seenEvents.size > 2000) state.seenEvents.delete(state.seenEvents.values().next().value);
        await messenger?.notify(event);
        if (!prefs[type]||window.ITUS_CHAT_PREFERENCES_CLIENT?.suppress({...raw,...event.payload,type:raw.type||raw.eventType})) continue;
        state.notifications.unshift(event);
        state.notifications = state.notifications.slice(0,100);
        if (type === 'defect_complete' && document.hidden && prefs.system) {
          if (!webPushRegistered && 'Notification' in window && Notification.permission === 'granted') await showPolledDefectNotification(event,session);
        } else if (document.hidden && prefs.system && nativeNotifications && nativeNotifications.permission() === 'granted') {
          nativeNotifications.show(event.title,event.message,event.eventId);
        } else if (document.hidden && prefs.system && !webPushRegistered && 'Notification' in window && Notification.permission === 'granted') {
          try {
            const registration = await notificationRegistration();
            if (registration) await registration.showNotification(event.title,{body:event.message,tag:event.eventId,
              icon:new URL('./assets/itus-logo.png',document.baseURI).href,
              data:{url:new URL('./',document.baseURI).href}});
            else new Notification(event.title,{body:event.message,tag:event.eventId});
          } catch (error) {
            try { if ('Notification' in window && Notification.permission === 'granted') new Notification(event.title,{body:event.message,tag:event.eventId}); }
            catch { console.warn('System notification:',error.message); }
          }
        }
      }
      renderNotifications(); renderUser();
    } catch(error) { console.warn('Notification poll:',error.message); }
    finally { state.polling = false; }
  }

  async function openQualityNotification(event) { return openPushTarget(localPushTarget({...event,type:'quality_control_requested'})); }

  async function openNotification(eventId) {
    const event = state.notifications.find(item => item.eventId === eventId); if (!event) return;
    if (event.type === 'new_messages') return openPushTarget(event);
    if (event.type === 'quality_control_requested') return openQualityNotification(event);
    if (event.type === 'defect_complete') {
      const target = normalizePushTarget(event);
      if (!target) throw new Error('В уведомлении нет ссылки на завершённую дефектовку');
      return openCompletedDefectPushTarget(target);
    }
    if (event.orderRef) { await loadSingleOrder(event.orderRef); state.view = event.type === 'executor_assigned' ? 'executor' : 'orders'; render(); }
  }

  function showSettings() {
    const display=window.ITUS_DISPLAY;
    const size=display ? `<div class="display-size-setting"><label for="appDisplaySize">Размер текста и блоков</label><select id="appDisplaySize">${display.choices.map(item=>`<option value="${item.value}"${item.value===display.get()?' selected':''}>${item.label}</option>`).join('')}</select><div class="tiny">Настройка сохраняется на этом устройстве.</div></div>` : '';
    const environments=ENVIRONMENTS?`<p><b>${esc(ENVIRONMENTS.label)}</b></p><label for="environmentChoice">Подключение к 1С</label><select id="environmentChoice"><option value="test"${ENVIRONMENTS.id==='test'?' selected':''}>Тестовая 1С</option><option value="production"${ENVIRONMENTS.id==='production'?' selected':''}>Боевая 1С</option></select><button class="secondary" data-action="switch-environment">Переключить базу</button><p class="tiny">Чаты и неотправленные файлы сохраняются отдельно для каждой базы.</p>`:'';
    const link=(action,title,hint='')=>`<button class="settings-link" type="button" data-action="${action}"><span>${title}${hint?`<small>${hint}</small>`:''}</span><span aria-hidden="true">›</span></button>`;
    const appearance=window.ITUS_APPEARANCE?.settings() || '';
    const appearanceWithSize=appearance.replace('<label class="appearance-switch-row"',size+'<label class="appearance-switch-row"');
    showSheet('Настройки I-MAX','Оформление и работа приложения',`<div class="settings-page">${appearanceWithSize||size}<section class="settings-section"><h3>Работа приложения</h3><div class="settings-group">${link('notification-settings','Уведомления','Сообщения, задачи и назначения')}${link('show-operation-queue','Неотправленные','Сохранённые записи, сообщения и вложения')}${link('media-device-settings','Отправка крупных файлов','Буфер и фоновая передача')}${link('test-1c','Проверить связь с 1С')}</div></section><section class="settings-section"><h3>Подключение к 1С</h3><details class="settings-group"><summary>${esc(ENVIRONMENTS?.label||'Текущая база')} · сведения о подключении</summary><div class="settings-detail-body">${environments}<p><b>Маршрут API:</b><br>${esc(CONFIG.apiBase)}</p><p><b>HTTP-сервис 1С:</b><br>${esc(CONFIG.publicBase||'задаётся сервером')}</p></div></details></section><section class="settings-section"><h3>О приложении и помощь</h3><div class="settings-group">${appUpdater?link('check-app-update','Проверить обновление I-MAX','Текущая версия: '+esc(CONFIG.version)):''}${link('retry-init','Перезагрузить данные','Обновить сведения из 1С')}</div><details><summary>Сведения о пользователе</summary><p>Пользователь MAX: ${esc(state.userId)}</p></details></section><button type="button" class="settings-logout" data-action="logout">Выйти из аккаунта</button><p class="settings-version">I-MAX · ${esc(CONFIG.version)}</p></div>`);
  }

  async function switchEnvironment(){
    const next=$('environmentChoice').value;
    if(!ENVIRONMENTS||next===ENVIRONMENTS.id)return closeSheet();
    const available=await ENVIRONMENTS.loadConfiguration();
    if(!available?.[next])throw new Error('Выбранная база пока не подключена на сервере');
    const id=state.userId;
    clearInterval(state.pollTimer);
    await ENVIRONMENTS.pause(mediaClient());
    loggingOut=true;setAuth(id,state.authMode);
    messenger?.reset();mediaPicker?.dismiss?.({force:true});
    await unregisterWebPush({destroy:false});
    await window.ITUS_NATIVE_PUSH?.unregister?.().catch(()=>{});
    ENVIRONMENTS.select(next,id);
  }

  function showMediaDeviceSettings() {
    const connected=mediaClient()?.connected();
    showSheet('Крупные файлы','Подключение выполняется автоматически после входа.',`<p>${connected?'Отправка файлов подключена.':'Подключение файлов будет обновлено автоматически перед отправкой.'}</p><p>Файлы больше 10 МиБ передаются через защищённый буфер и затем целиком в 1С. После полной загрузки в буфер перенос продолжится даже при закрытом приложении.</p><button data-action="media-device-reconnect">Проверить подключение</button>`);
  }

  async function logout() {
    if(ENVIRONMENTS)await ENVIRONMENTS.pause(mediaClient());
    const media=mediaClient();
    const mediaLogout=media?.revoke().catch(()=>{});
    loggingOut=true;
    setAuth(state.userId,state.authMode); // Invalidate every running request before remote cleanup.
    try { await Promise.allSettled([mediaLogout,unregisterWebPush(),window.ITUS_NATIVE_PUSH?.unregister?.()]); }
    finally {
      messenger?.reset(); clearInterval(state.pollTimer); pendingPushTarget=null;handledPushTargets.clear();
      mediaPicker?.dismiss?.({force:true});
      window.ITUS_DIAGNOSTICS_CLIENT?.logout();
      setAuth('','');
      Object.assign(state,{user:null,orders:[],selectedOrderId:'',initialized:false,loading:false,busy:false,error:'',notifications:[],notificationCursor:'',unreadMessages:null,lastUnreadMessages:null,seenEvents:new Set()});
      document.body?.classList.remove('messenger-view'); closeSheet(); loggingOut=false; render();
    }
  }

  async function test1C() {
    try {
      try { await call1C('/ping', { check: 'ITUS' }, { silent: true }); toast('Связь с 1С установлена'); }
      catch (error) { if (!CONFIG.pingFallback || error.status !== 404) throw error; await call1C('/auth/max', authPayload(), { silent: true }); toast('Связь с 1С установлена через /auth/max'); }
    } catch (error) { toast(`1С недоступна: ${error.message}`, true); }
  }

  function parseQr(value) {
    const raw = String(value || '').trim(); if (!raw) return '';
    try { const json = JSON.parse(raw); return String(json.maxUserId || json.userId || json.authId || json.id || '').trim(); } catch {}
    try { const url = new URL(raw, location.href); return String(url.searchParams.get('max_user_id') || url.searchParams.get('maxUserId') || url.searchParams.get('userId') || url.searchParams.get('id') || raw).trim(); } catch { return raw; }
  }

  function manualQr() {
    state.cameraStream?.getTracks().forEach(track => track.stop());
    state.cameraStream = null;
    showSheet('Вход по QR-коду', 'Вставьте значение QR вручную', '<label for="qrValue">QR может содержать ID, ссылку или JSON</label><input id="qrValue" placeholder="Значение QR"><button class="primary" data-action="submit-auth-qr">Войти</button>');
  }

  async function scanAuthQr() {
    if (!navigator.mediaDevices?.getUserMedia || typeof BarcodeDetector === 'undefined') return manualQr();
    showSheet('Вход по QR-коду', 'Наведите камеру на QR-код', '<video id="qrVideo" autoplay muted playsinline style="width:100%;border-radius:17px;background:#000"></video><button class="secondary" data-action="manual-auth-qr">Ввести вручную</button>');
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
      if (!$('qrVideo')) { stream.getTracks().forEach(track => track.stop()); return; }
      state.cameraStream = stream;
      const video = $('qrVideo'); video.srcObject = stream;
      const detector = new BarcodeDetector({ formats: ['qr_code'] });
      const scan = async () => {
        if ($('overlay').classList.contains('hidden')) return stream.getTracks().forEach(track => track.stop());
        const codes = await detector.detect(video).catch(() => []);
        if (codes.length) {
          const id = parseQr(codes[0].rawValue); stream.getTracks().forEach(track => track.stop());
          if (/^\d+$/.test(id)) { setAuth(id, 'qr'); closeSheet(); initialize(); return; }
        }
        requestAnimationFrame(scan);
      };
      scan();
    } catch { manualQr(); toast('Камера недоступна — используйте ручной ввод', true); }
  }

  async function handleFilePicked(event) {
    const file = event.target.files?.[0], target = state.fileTarget; state.fileTarget = null;
    if (!file || !target) return;
    if(target.session&&!sessionCurrent(target.session))return toast('Войдите повторно и выберите файл',true);
    if(target.type!=='messenger'&&target.orderRef!==(currentOrder()?.orderRef||currentOrder()?.id))return toast('Заказ-наряд изменился. Выберите файл в нужном заказе.',true);
    if(window.ITUS_VIDEO_TRANSPORT?.isVideo(file))target.kind='video';
    try {
      if (target.type === 'messenger') { await messenger.upload(file,target); return; }
      toast(`Загрузка файла «${file.name || 'вложения'}»…`);
      if (target.type === 'acceptance') await uploadAcceptanceFile(file, target.kind);
      else if (target.type === 'defect') await uploadDefectFile(file, target.kind);
      else if (target.type === 'client') await sendClientFile(file, target.kind);
      else if (target.type === 'chat') await sendChatFile(file, target.kind);
    } catch (error) { toast(error.message, true); }
  }

  async function setView(view) {
    interruptedDefectRead = null;
    if (messenger && (view === 'chat' || view === 'clients') && (state.views.chat || state.views.clients)) {
      state.view='chat';document.body.classList.add('messenger-view');renderUser();renderTabs();renderNotifications();
      return messenger.enter(view === 'clients' ? 'clients' : 'staff');
    }
    messenger?.leave();
    if (!state.views[view]) view = 'orders';
    state.view = view; render();
    void visibleOrderRefresh?.refresh();
    try {
      if (view === 'clients' && !state.clientTopics.length) await loadClientTopics();
      if (view === 'chat' && !state.chatGroups.length) await loadChatGroups();
    } catch (error) { toast(error.message, true); }
  }

  function firstMainView() {
    return Object.keys(state.views).find(view => view !== 'clients' && view !== 'chat') || ((state.views.clients || state.views.chat) ? 'chat' : 'orders');
  }

  function updateChromeSize(){
    const chrome=document.querySelector('.app-chrome'),header=document.querySelector('.top');
    if(chrome)document.documentElement.style.setProperty('--chrome-height',Math.ceil(chrome.getBoundingClientRect().height)+'px');
    if(header)document.documentElement.style.setProperty('--header-height',Math.ceil(header.getBoundingClientRect().height)+'px');
  }
  updateChromeSize();
  window.addEventListener('resize',updateChromeSize);
  if (typeof ResizeObserver !== 'undefined') {
    const header = document.querySelector('.top');
    if (header) new ResizeObserver(updateChromeSize).observe(header);
    const chrome=document.querySelector('.app-chrome');
    if(chrome)new ResizeObserver(updateChromeSize).observe(chrome);
    const tabs=$('tabs');
    if (tabs) new ResizeObserver(() => document.documentElement.style.setProperty('--tabs-height',`${tabs.offsetHeight}px`)).observe(tabs);
  }

  window.addEventListener('offline', () => connectionStatus('error', 'Нет подключения к интернету'));
  window.addEventListener('online', () => { void window.ITUS_CHAT_PREFERENCES_CLIENT?.load(); connectionStatus('', 'Интернет восстановлен · ожидаем ответа 1С'); scheduleQueueResume(); });

  document.addEventListener('focusin', event => {
    if (event.target.id === 'orderSearch') {
      const end = event.target.value.length;
      event.target.setSelectionRange(end, end);
    }
  });

  document.addEventListener('input', event => {
    if (event.target.id === 'orderSearch') {
      const { selectionStart, selectionEnd } = event.target;
      state.search = event.target.value;
      // Keep the same focused element: recreating it resets Android's virtual keyboard layout.
      filterRenderedOrderList(state.search);
      event.target.setSelectionRange(selectionStart ?? event.target.value.length, selectionEnd ?? event.target.value.length);
    }
    const processKey = event.target.dataset.processInput;
    const answerKey = event.target.dataset.processAnswer;
    if (processKey) { const process = currentOrder()?.[processKey]; if (process && !documentCompletionLocked(process.documentRef)) { process.values[event.target.dataset.field] = event.target.value; process.errors?.delete(`field:${event.target.dataset.field}`); updateProcessProgress(processKey); } }
    if (answerKey) { const process = currentOrder()?.[answerKey]; if (process && !documentCompletionLocked(process.documentRef)) { process.answers[event.target.dataset.question] = event.target.value; process.errors?.delete(`question:${event.target.dataset.question}`); updateProcessProgress(answerKey); } }
  });

  document.addEventListener('change', event => {
    if (event.target.id === 'filePicker') handleFilePicked(event);
    const processKey = event.target.dataset.processInput;
    const answerKey = event.target.dataset.processAnswer;
    if (processKey) { const process = currentOrder()?.[processKey]; if (process) { process.values[event.target.dataset.field] = event.target.value; updateProcessProgress(processKey); } }
    if (answerKey) { const process = currentOrder()?.[answerKey]; if (process) { process.answers[event.target.dataset.question] = event.target.value; updateProcessProgress(answerKey); } }
  });

  document.addEventListener('click', async event => {
    const button = event.target.closest('[data-action]'); if (!button) return;
    const action = button.dataset.action;
    const session=sessionSnapshot();
    const actionKey=[session.generation,action,button.dataset.operationId || button.dataset.operation || '',button.dataset.source || '',button.dataset.section || '',button.dataset.ref || '',currentOrder()?.id || ''].join('|');
    const tracksPendingState = longRunningActions.has(action);
    if (button.disabled || (tracksPendingState && (pendingActionButtons.has(button) || pendingActions.has(actionKey)))) return;
    if (tracksPendingState) {
      pendingActionButtons.add(button); pendingActions.add(actionKey);
      button.disabled = true;
      button.setAttribute('aria-busy', 'true');
      button.classList.add('is-pending');
    }
    try {
      if (await mediaPicker?.handle(action, button)) return;
      if (action.startsWith('msg-')) return await messenger?.handle(action,button);
      if (action === 'view') return await setView(button.dataset.view);
      if (action === 'login') { const id = String($('authUserId')?.value || '').trim(); if (!/^\d+$/.test(id)) return await toast('ID пользователя MAX должен содержать только цифры', true); setAuth(id, 'manual'); return await initialize(); }
      if (action === 'scan-auth-qr') return await scanAuthQr();
      if (action === 'manual-auth-qr') return await manualQr();
      if (action === 'submit-auth-qr') { const id = parseQr($('qrValue')?.value); if (!/^\d+$/.test(id)) return await toast('QR не содержит корректный числовой ID', true); setAuth(id, 'qr'); closeSheet(); return await initialize(); }
      if (action === 'settings') return await showSettings();
      if (action === 'check-app-update') {closeSheet();return appUpdater?.show();}
      if (action === 'switch-environment') return await switchEnvironment();
      if (action === 'media-device-settings') return showMediaDeviceSettings();
      if (action === 'media-device-reconnect') {await mediaClient().connect({force:true});showMediaDeviceSettings();toast('Отправка файлов подключена');scheduleQueueResume();return;}
      if (action === 'notification-settings') return await showNotificationSettings();
      if (action === 'save-notifications') {
        const prefs = FEATURES.preferences(cacheOwner());
        document.querySelectorAll('[data-notification-pref]').forEach(input => prefs[input.dataset.notificationPref] = input.checked);
        localStorage.setItem('itus.notifications.'+cacheOwner(), JSON.stringify(prefs));
        state.notifications = state.notifications.filter(e => prefs[e.type]);
        renderNotifications(); toast('Настройки уведомлений сохранены'); return;
      }
      if (action === 'enable-system-notifications') {
        if (nativePush()) {
          const permission = await nativePush().requestPermission();
          if (permission !== 'granted') { showNotificationSettings(); return await toast('Разрешение на уведомления не получено',true); }
          await startNativePush(); if(nativePush().isRegistered?.()) enableSystemPreference(); else { showNotificationSettings(); toast('Разрешение получено. Ожидаем подтверждения регистрации в 1С'); } return;
        }
        if (nativeNotifications) { nativeNotifications.requestPermission(); return; }
        if (!('Notification' in window) || !('serviceWorker' in navigator) || !window.isSecureContext) return await toast('Нужен браузер с поддержкой уведомлений и HTTPS (или localhost)', true);
        const permission = await Notification.requestPermission();
        if (permission === 'granted') {await notificationRegistration();enableSystemPreference();}
        else {showNotificationSettings();toast('Разрешение не получено',true);}
        return;
      }
      if (action === 'enable-web-push') { await registerWebPush(); return await toast('Push-подписка зарегистрирована'); }
      if (action === 'bot-messages') return await setView('clients');
      if (action === 'test-1c') return await test1C();
      if (action === 'retry-init') { closeSheet(); return await initialize(); }
      if (action === 'retry-failed-operation') return await retryFailedOperation();
      if (action === 'copy-operation-report') return await copyOperationReport();
      if (action === 'logout') return await logout();
      if (action === 'show-operation-queue') return await showOperationQueue();
      if (action === 'open-operation-report') return await openOperationReport(button.dataset.operationId);
      if (action === 'close-sheet') return await closeSheet();
      if (action === 'refresh-orders') { await loadOrders(); return await render(); }
      if (action === 'search-orders') return await searchOrders();
      if (action === 'select-order') { const loading=loadSingleOrder(button.dataset.ref);state.view=viewForCurrentUser();render();await loading;return render(); }
      if (action === 'load-order') { await loadSingleOrder(currentOrder().orderRef); render(); return await toast('Карточка обновлена из 1С'); }
      if (action === 'scan-order-qr') return await openOrderQrScanner();
      if (action === 'manual-order-qr') return await showOrderQrManual();
      if (action === 'submit-order-qr') return await searchOrderQr($('orderQr')?.value);
      if (action === 'select-order-qr') { const order = state.orders.find(item => (item.orderRef || item.id) === button.dataset.ref); if (!order) return await toast('Заказ-наряд больше недоступен', true); state.selectedOrderId = order.id; state.view = viewForCurrentUser(); closeSheet(); return await render(); }
      if (action === 'answer-option') { const process = currentOrder()?.[button.dataset.process]; if (!process || documentCompletionLocked(process.documentRef)) return; const id = button.dataset.question, value = button.dataset.value; if (button.dataset.type === 'multi') { const values = Array.isArray(process.answers[id]) ? process.answers[id] : []; process.answers[id] = values.includes(value) ? values.filter(item => item !== value) : values.concat(value); } else process.answers[id] = value; process.errors?.delete(`question:${id}`); return await render(); }
      if (action === 'start-acceptance') return await startAcceptance();
      if (action === 'complete-acceptance') return await completeAcceptance();
      if (action === 'choose-post') return await choosePost();
      if (action === 'set-post') return await setPost(button.dataset.ref, button.dataset.name);
      if (action === 'assign-executor') return await assignExecutor(false);
      if (action === 'assign-other-executor') return await assignExecutor(true);
      if (action === 'set-executor') return await setExecutor(button.dataset.ref, button.dataset.name);
      if (action === 'start-executor-work') return await startExecutorWork();
      if (action === 'complete-checklist') return await completeChecklist();
      if (action === 'package-create') return await preparePackage();
      if (action === 'package-select') return await selectPackage();
      if (action === 'package-use') return await usePackage(button.dataset.ref, button.dataset.number, button.dataset.status);
      if (['worktime-works-next','worktime-self','worktime-employees-next','worktime-shares-equal','worktime-shares-next','worktime-back-works','worktime-back-employees'].includes(action)) return await worktimeStep(action);
      if (action === 'worktime-submit') return await submitPackage();
      if (action === 'package-start') return await packageAction('start');
      if (action === 'package-pause') return await packageAction('pause');
      if (action === 'package-close') return await packageAction('close');
      if (action === 'production') return await showProduction();
      if (action === 'start-quality') return await startQuality('manual');
      if (action === 'request-quality') return await requestQualityControl();
      if (action === 'complete-quality') return await completeQuality(button.dataset.result);
      if (action === 'current-appeal') return await showCurrentAppeal();
      if (action === 'service-history') return await openServiceHistory();
      if (action === 'open-defect-chat') return await openDefectSheet();
      if (action === 'open-acceptance-photo') return await openAcceptancePhotoSheet();
      if (action === 'acceptance-photo' || action === 'acceptance-video') return await openMediaPicker({ type:'acceptance' });
      if (action === 'defect-photo' || action === 'defect-video') return await openMediaPicker({ type:'defect' });
      if (action === 'send-defect-text') return await sendDefectText();
      if (action === 'defect-media') return await openDefectMedia(Number(button.dataset.index),button);
      if (action === 'defect-download') return await openDefectMedia(Number(button.dataset.index),button,true);
      if (action === 'select-defect-forward') return window.ITUS_DEFECT_FORWARD_CLIENT?.toggle(Number(button.dataset.index),button.checked);
      if (action === 'defect-forward') return window.ITUS_DEFECT_FORWARD_CLIENT?.open();
      if (action === 'verify-defect-entry') return await verifyDefectEntry(Number(button.dataset.index),button);
      if (action === 'complete-defect-sheet') return await completeDefectSheet();
      if (action === 'load-client-topics') return await loadClientTopics();
      if (action === 'select-client-topic') { state.selectedClientTopic = button.dataset.ref; await loadClientMessages(button.dataset.ref); return await render(); }
      if (action === 'refresh-client-messages') { await loadClientMessages(state.selectedClientTopic); return await render(); }
      if (action === 'send-client-message') return await sendClientMessage();
      if (action === 'client-photo' || action === 'client-video') return await openMediaPicker({type:'client'});
      if (action === 'client-file') return await configureFilePicker({type:'client',kind:'file'}, '*/*');
      if (action === 'load-chat-groups') return await loadChatGroups();
      if (action === 'select-chat-topic') { state.selectedChatGroup = button.dataset.ref; await loadChatMessages(button.dataset.ref); return await render(); }
      if (action === 'refresh-chat-messages') { await loadChatMessages(state.selectedChatGroup); return await render(); }
      if (action === 'send-chat-message') return await sendChatMessage();
      if (action === 'chat-photo' || action === 'chat-video') return await openMediaPicker({type:'chat'});
      if (action === 'chat-file') return await configureFilePicker({type:'chat',kind:'file'}, '*/*');
      if (action === 'open-notification') return await openNotification(button.dataset.event);
      if (action === 'dismiss-notification') { state.notifications = state.notifications.filter(item => item.eventId !== button.dataset.event); return await renderNotifications(); }
    } catch (error) { if(!error.queuePaused && sessionCurrent(session)) { console.error(action,{code:diagnosticToken(error.code),status:Number(error.status||0),requestId:diagnosticToken(error.diagnostic?.requestId)}); toast(error.message || 'Ошибка выполнения операции', true); } }
    finally {
      if (tracksPendingState) {
        pendingActions.delete(actionKey);
        pendingActionButtons.delete(button);
        if(button.isConnected){
          button.disabled = false;
          button.removeAttribute('aria-busy');
          button.classList.remove('is-pending');
        }
      }
    }
  });

  $('closeSheetButton').addEventListener('click', closeSheet);
  $('overlay').addEventListener('click', event => { if (event.target === $('overlay')) closeSheet(); });
  $('userPanel').addEventListener('click', () => showSettings());
  document.addEventListener('visibilitychange', () => {
    if(window.ITUS_CONNECTION_CLIENT?.native)return;
    if (!document.hidden && state.initialized) {
      pollNotifications();
      void messenger?.refreshVisibleInternalThread?.();
    }
  });

  function closeFocusedEditor() {
    const active = document.activeElement;
    if (!active || !(active.isContentEditable || active.matches?.('input, textarea, select, [contenteditable="true"]'))) return false;
    active.blur?.();
    return true;
  }

  window.ITUS_BACK = () => {
    if(window.ITUS_APPEARANCE?.back?.())return true;
    if(window.ITUS_MESSAGE_MENU_CLIENT?.back?.())return true;
    if (window.ITUS_APP_UPDATE_CLIENT?.back()) return true;
    if (window.ITUS_DOCUMENT_MEDIA_VIEWER_CLIENT?.back()) return true;
    if (window.ITUS_DEFECT_FORWARD_CLIENT?.back()) return true;
    if (closeFocusedEditor()) return true;
    if (!$('overlay').classList.contains('hidden')) { closeSheet(); return true; }
    if (messenger?.back?.()) return true;
    const view = firstMainView();
    if (state.view !== view) void setView(view);
    return true;
  };
  window.ITUS_NATIVE_PUSH?.listen?.({
    onNotification: event => { if(ENVIRONMENTS&&!ENVIRONMENTS.accepts(event?.data))return;refreshOpenInternalChatFromPush(event); if (!document.hidden&&!window.ITUS_CHAT_PREFERENCES_CLIENT?.suppress(event?.data)) toast(event?.title || 'Новое уведомление'); },
    onAction: data => void openPushTarget(data),
    onError: error => console.warn('Native push:', error)
  });
  navigator.serviceWorker?.addEventListener?.('message', event => {
    if (event.data?.type === 'itus-push'&&(!ENVIRONMENTS||ENVIRONMENTS.accepts(event.data.data))) refreshOpenInternalChatFromPush(event.data.data);
  });
  if (!window.ITUS_NATIVE_PUSH?.supported?.()) {
    void window.ITUS_WEB_PUSH?.prepare().catch(() => {});
    const launch = new URL(window.location.href);
    if (launch.searchParams.get('push') === '1') {
      const keys = ['type','eventId','topicRef','topicId','orderRef','orderId','documentRef','environment','activationId'];
      const target = Object.fromEntries(keys.map(key => [key,launch.searchParams.get(key) || '']));
      void openPushTarget(target);
      for (const key of ['push',...keys]) launch.searchParams.delete(key);
      window.history.replaceState(null,'',launch.href);
    }
  }
  setAuth(readAuthFromContext(), 'max');
  void loadBuildInfo();
  render();
  if (state.userId) initialize();
})();
