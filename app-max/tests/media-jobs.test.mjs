import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Readable} from 'node:stream';
import {MediaStore} from '../media-store.mjs';
import {MediaJobs,DIRECT_FILE_BYTES} from '../media-jobs.mjs';
import {WriteLedger} from '../write-ledger.mjs';
const folder=await mkdtemp(join(tmpdir(),'imax-media-jobs-'));
try{
 const store=new MediaStore(folder);await store.init();
 const code=await store.issueCode('111');await assert.rejects(store.redeem('222',code),error=>error.status===401);
 const results=await Promise.allSettled([store.redeem('111',code),store.redeem('111',code)]);
 assert.equal(results.filter(x=>x.status==='fulfilled').length,1);
 const device=results.find(x=>x.status==='fulfilled').value;assert.equal((await store.authenticate(device.token)).userId,'111');
 const restoredStore=new MediaStore(folder);await restoredStore.init();assert.equal((await restoredStore.authenticate(device.token)).userId,'111');
 // Two playable YUV4MPEG2 clips, 24 frames each, with different luminance.
 const clip=luma=>Buffer.concat([Buffer.from('YUV4MPEG2 W640 H480 F24:1 Ip A1:1 C420jpeg\n'),...Array.from({length:24},(_,i)=>Buffer.concat([Buffer.from('FRAME\n'),Buffer.alloc(640*480,luma+i),Buffer.alloc(640*480/2,128)]))]);
 const bytes=clip(32),otherBytes=clip(128),size=bytes.length,sent=[];let imports=0;
 assert.ok(size>DIRECT_FILE_BYTES);
 const objects=new Map();
 const s3={async create(){return 'upload';},async parts(){return [{PartNumber:1,Size:8*1024*1024,ETag:'one'},{PartNumber:2,Size:size-8*1024*1024,ETag:'two'}];},async complete(){},async head(){return {ContentLength:size};},async read(key){return Readable.from([objects.get(key)||bytes]);},async sign(){return 'https://private.invalid/part';}};
 const options={store,s3,scope:'test',authorize:async()=>{},send:async(route,request)=>{
   let body='';if(typeof request.body==='string')body=request.body;else for await(const chunk of request.body)body+=chunk;
   assert.equal(Buffer.byteLength(body),request.byteLength);const data=JSON.parse(body);sent.push({route,data});
   if(data.entry?.file){assert.equal(Buffer.from(data.entry.file.contentBase64,'base64').compare(data.userId==='222'?otherBytes:bytes),0);imports++;}
   return {status:200,body:Readable.from([JSON.stringify({success:true,data:{saved:true}})])};
 }};
 const jobs=new MediaJobs(options);jobs.stopped=true;
 const envelope={requestId:'request-file-1',userId:'111',maxUserId:'111',authId:'111',documentRef:'doc',orderRef:'order',clientEntryId:'entry-1',entry:{type:'video',file:{fileName:'synthetic.y4m',mimeType:'video/x-yuv4mpeg',sizeBytes:size,clientFileId:'file-1',transport:'s3'}}};
 const job=await jobs.create('111','/defects/entries/add',envelope);assert.equal(job.state,'uploading');
 assert.equal((await jobs.create('111','/defects/entries/add',structuredClone(envelope))).id,job.id);
 await assert.rejects(jobs.create('111','/auth/max',envelope));
 await assert.rejects(jobs.create('222','/defects/entries/add',envelope),error=>error.status===403);
 await assert.rejects(jobs.owned('222',job.id),error=>error.status===404);
 await assert.rejects(jobs.sign('111',job.id,3));
 await assert.rejects(jobs.create('111','/defects/entries/add',{...envelope,entry:{...envelope.entry,file:{...envelope.entry.file,fileName:'changed.mp4'}}}),error=>error.code==='MEDIA_ID_CONFLICT');
 const completion=await jobs.create('111','/acceptance/complete',{requestId:'request-complete-1',userId:'111',documentRef:'doc',orderRef:'order'},{complete:true,dependencies:[envelope.requestId,'request-small-file']});
 await jobs.uploaded('111',job.id);
 // A newly constructed worker, with no browser/client object, resumes the job.
 const worker=new MediaJobs({...options,store:restoredStore});worker.active=true;
 await worker.drain();assert.equal(imports,1);assert.equal((await worker.owned('111',completion.id)).state,'ready');
 await worker.receipt('111',{requestId:'request-small-file',documentRef:'another-doc'},{success:true});
 await worker.drain();assert.equal(sent.filter(x=>x.route==='/acceptance/complete').length,0);
 await worker.receipt('111',{requestId:'request-small-file',documentRef:'doc'},{success:true});await worker.drain();
 assert.equal(sent.at(-1).route,'/acceptance/complete');assert.equal(sent.filter(x=>x.route==='/acceptance/complete').length,1);
 assert.equal((await worker.create('111','/defects/entries/add',envelope)).state,'confirmed');await worker.drain();assert.equal(imports,1);
 // Queue both employees' videos before one worker starts. Deliberately reuse
 // requestId, object and entry ID across users to catch cross-user receipts.
 let release,signalStarted;
 const held=new Promise(resolve=>release=resolve),started=new Promise(resolve=>signalStarted=resolve);
 let first=true;
 const shared=new MediaJobs({...options,scope:'two-users',send:async(route,request)=>{
   const response=await options.send(route,request);
   if(first){first=false;signalStarted(request.envelope.userId);await held;}
   return response;
 }});shared.active=true;
 const pairs=await Promise.all(['111','222'].map(async userId=>{
   const input={...envelope,userId,maxUserId:userId,authId:userId};
   const video=await shared.create(userId,'/defects/entries/add',input);
   const end=await shared.create(userId,'/acceptance/complete',{userId,requestId:'shared-completion',documentRef:'doc',orderRef:'order'},{complete:true,dependencies:[input.requestId]});
   objects.set((await shared.owned(userId,video.id)).key,userId==='222'?otherBytes:bytes);
   return {userId,video,end};
 }));
 const start=sent.length;
 await Promise.all(pairs.map(({userId,video})=>shared.uploaded(userId,video.id)));
 const draining=shared.drain(),activeUser=await started;
 try{
   for(const {userId,video,end} of pairs){
     assert.equal((await shared.owned(userId,video.id)).state,userId===activeUser?'importing':'ready');
     assert.equal((await shared.owned(userId,end.id)).state,'ready');
     assert.equal(await store.get('receipts',video.id),null);
   }
 }finally{release();await draining;}
 for(const {userId,end} of pairs){
   assert.deepEqual(sent.slice(start).filter(x=>x.data.userId===userId).map(x=>x.route),['/defects/entries/add','/acceptance/complete']);
   assert.equal((await shared.owned(userId,end.id)).state,'confirmed');
 }
 // 3.0.1 stored the same {success:true} receipt for a blank body and a
 // genuine acknowledgement. Only the original journal can distinguish them.
 const legacy=new MediaJobs({...options,scope:'legacy'});legacy.active=true;
 const ledger=new WriteLedger({store,scope:'legacy'});
 for(const [suffix,raw] of [['genuine','{"success":true}'],['blank','']]){
   const input={...envelope,requestId:'old-file-'+suffix,clientEntryId:'old-entry-'+suffix};
   const j=await legacy.create('111','/defects/entries/add',input);
   const row=await legacy.owned('111',j.id);
   await ledger.run('111',row.route,input,async()=>Response.json({success:true}));
   const write=(await store.list('writes')).find(w=>w.requestId===input.requestId);
   await store.put('writes',write.key,{...write,raw});
   await store.put('jobs',j.id,{...row,state:'confirmed',response:{success:true}});
   await store.put('receipts',j.id,{scope:'legacy',userId:'111',requestId:input.requestId,documentRef:'doc',signature:row.signature,response:{success:true}});
   await legacy.create('111','/acceptance/complete',{userId:'111',requestId:'old-finish-'+suffix,documentRef:'doc',orderRef:'order'},{complete:true,dependencies:[input.requestId]});
 }
 const chatInput={userId:'111',requestId:'old-chat-file',topicRef:'topic-one',clientMessageId:'old-chat-message',file:envelope.entry.file};
 const chat=await legacy.create('111','/clients/files/send',chatInput);
 const chatRow=await legacy.owned('111',chat.id);
 await ledger.run('111',chatRow.route,chatInput,async()=>Response.json({success:true}));
 await store.put('jobs',chat.id,{...chatRow,state:'confirmed',response:{success:true}});
 await store.put('receipts',chat.id,{scope:'legacy',userId:'111',requestId:chatInput.requestId,documentRef:'',signature:chatRow.signature,response:{success:true}});
 for(const [suffix,raw] of [['genuine','{"success":true}'],['blank','']]){
   const input={userId:'111',requestId:'old-direct-'+suffix,documentRef:'doc',clientEntryId:'old-direct-entry-'+suffix};
   await ledger.run('111','/defects/entries/add',input,async()=>Response.json({success:true}));
   const write=(await store.list('writes')).find(w=>w.requestId===input.requestId);
   await store.put('writes',write.key,{...write,raw});
   await store.put('receipts',legacy.id('111',input.requestId),{scope:'legacy',userId:'111',requestId:input.requestId,documentRef:'doc',response:{success:true}});
 }
 await legacy.recover();await legacy.drain();
 for(const [suffix,want] of [['genuine',true],['blank',false]]){
   assert.equal(await legacy.dependenciesReady({scope:'legacy',userId:'111',envelope:{documentRef:'doc'},dependencies:['old-direct-'+suffix]}),want);
 }
 assert.equal((await legacy.owned('111',chat.id)).state,'confirmed');
 assert.equal((await legacy.owned('111',legacy.id('111','old-file-blank'))).state,'uncertain');
 assert.equal((await legacy.owned('111',legacy.id('111','old-finish-blank'))).state,'ready');
 assert.equal((await legacy.owned('111',legacy.id('111','old-finish-genuine'))).state,'confirmed');
 await legacy.receipt('111',{requestId:'missing-ack',documentRef:'doc'},{});
 assert.equal(await store.get('receipts',legacy.id('111','missing-ack')),null);
 for(const [index,[status,raw,want]] of [[422,'{"success":false}','invalid'],[409,'{"success":false}','uncertain'],[200,'','uncertain'],[200,'{}','uncertain'],[200,'{"success":"true"}','uncertain'],[200,'{','uncertain'],[503,'{}','uncertain'],[503,null,'uncertain'],[0,'','uncertain']].entries()){
   let calls=0;
   const rejected=new MediaJobs({...options,scope:'response-'+index,send:async(route,request)=>{
     assert.equal(route,'/defects/entries/add');assert.equal(request.requestId,envelope.requestId);calls++;
     if(!status)throw Error('Connection lost after dispatch');
     if(raw===null)throw Object.assign(Error('Import gateway failure'),{status});
     return new Response(raw,{status});
   }});rejected.active=true;
   const j=await rejected.create('111','/defects/entries/add',envelope);
   const end=await rejected.create('111','/acceptance/complete',{userId:'111',requestId:'waiting-complete',documentRef:'doc',orderRef:'order'},{complete:true,dependencies:[envelope.requestId]});
   await rejected.uploaded('111',j.id);await rejected.drain();
   assert.equal((await rejected.owned('111',j.id)).state,want,`response ${status} ${raw}`);
   assert.equal(await store.get('receipts',j.id),null);
   assert.equal((await rejected.owned('111',end.id)).state,'ready');
   await rejected.drain();assert.equal(calls,1);
   if(want==='uncertain')await assert.rejects(rejected.retry('111',j.id),error=>error.code==='MEDIA_RECONCILIATION_REQUIRED');
   else assert.equal((await rejected.retry('111',j.id)).state,'ready');
 }
 const attempts=[];
 const failures=new MediaJobs({...options,scope:'preconnect-failures',send:async(_route,request)=>{attempts.push(request.requestId);throw Object.assign(Error('Connect refused'),{code:'ONE_C_CONNECT_FAILED',status:503});}});failures.active=true;
 const j=await failures.create('111','/defects/entries/add',envelope);await failures.uploaded('111',j.id);
 for(let i=0;i<5;i++){const current=await failures.owned('111',j.id);current.nextAt=0;await failures.save(current);await failures.drain();}
 assert.deepEqual(attempts,Array(5).fill(envelope.requestId));assert.equal((await failures.owned('111',j.id)).state,'failed');
 console.log('Media jobs: private pairing, durable recovery, multipart validation, byte-exact full import, mixed dependencies, one completion, stable IDs, 422/409 and retry cap passed');
}finally{await rm(folder,{recursive:true,force:true,maxRetries:process.platform==='win32'?4:0,retryDelay:100});}
