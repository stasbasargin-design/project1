import './assets/worktime.js';
import { resolvePublicPath } from './static-path.mjs';
import http from 'node:http';
import dns from 'node:dns';
import { createReadStream, existsSync, statSync, readFileSync, lstatSync } from 'node:fs';
import { timingSafeEqual,createHash } from 'node:crypto';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseFragment } from 'parse5';
import { webPushConfig, deliverWebPush, validateSubscription } from './web-push.mjs';
import {prepareVideoRequest, VIDEO_CONTENT_TYPE, cleanupStaleVideos} from './media-proxy.mjs';
import {createMediaService} from './media-service.mjs';
import {Readable,Transform} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {assertMediaIdentity} from './media-store.mjs';
import {scanMediaJson} from './media-metadata.mjs';
import {oneCEnvironments,environmentRoute,mediaEnvironment,upstreamHeaders} from './one-c-environments.mjs';
import {PushInstallations} from './push-installations.mjs';
import {AndroidUpdateNotices,captureAndroidSubscription,androidSubscriptionActivation} from './android-update-notices.mjs';
import {createDiagnostics, oneCResponseOutcome} from './diagnostics-server.mjs';

const root = fileURLToPath(new URL('.', import.meta.url));
const distRoot = resolve(root, 'dist');
const staticRoot = existsSync(join(distRoot, 'config', 'itus.config.js')) ? distRoot : root;
const buildInfo = (() => {
  try {
    const info = JSON.parse(readFileSync(join(staticRoot, 'build-info.json'), 'utf8'));
    return {version: String(info.version || ''), commit: /^[a-f0-9]{40}$/i.test(info.commit || '') ? info.commit : 'local'};
  } catch { return {version: JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version, commit: 'local'}; }
})();
const port = Number(process.env.PORT || 8080);
const listenHost = String(process.env.LISTEN_HOST || '0.0.0.0').trim() || '0.0.0.0';
const configuredBasePath = process.env.APP_BASE_PATH && String(process.env.APP_BASE_PATH).trim();
const normalizedConfiguredBasePath = configuredBasePath ? '/' + configuredBasePath.replace(/^\/+|\/+$/g, '') : null;

function detectBasePath(host = '', pathname = '/') {
  if (normalizedConfiguredBasePath) return normalizedConfiguredBasePath;
  const hostHeader = String(host || '').toLowerCase();
  const previewHost = hostHeader.includes('app.github.dev')
    || hostHeader.includes('github.dev')
    || hostHeader.includes('githubpreview.dev')
    || hostHeader.includes('localhost')
    || hostHeader.includes('127.0.0.1')
    || hostHeader.includes('0.0.0.0');
  if (previewHost) return '/';
  // A subpath deployment is identifiable from the incoming URL. Otherwise
  // serve the application at the domain root; APP_BASE_PATH can override it.
  return String(pathname || '/').startsWith('/p/max-service') ? '/p/max-service' : '/';
}

const oneCTarget = String(
  process.env.ONE_C_TARGET || 'https://1c.eazia.ru/aa6_ea_test9/ru/hs/max-service'
).replace(/\/+$/, '');
const oneCToken = String(process.env.ONE_C_TOKEN || '').trim();
const proxyTimeoutMs = Number(process.env.PROXY_TIMEOUT_MS || 35000);
const maxRequestBytes = Number(process.env.MAX_REQUEST_BYTES || 30 * 1024 * 1024);
const logProxyRequests = String(process.env.LOG_PROXY_REQUESTS || 'true').toLowerCase() !== 'false';
const oneCBasicUser = String(process.env.ONE_C_BASIC_USER || '').trim();
const oneCBasicPassword = String(process.env.ONE_C_BASIC_PASSWORD || '');
const connections=oneCEnvironments(process.env);
const diagnostics=createDiagnostics();
const pushInstallations=process.env.PUSH_INSTALLATIONS_DIR?new PushInstallations(process.env.PUSH_INSTALLATIONS_DIR):null;
const pushInternalToken = String(process.env.PUSH_INTERNAL_TOKEN || '').trim();
const webPushContext = String(process.env.WEB_PUSH_CONTEXT || '').trim().toLowerCase();
const capacitorOrigins = new Set(['https://localhost', 'capacitor://localhost']);
const webPushRegistrationRoutes = new Set(['/notifications/push/subscribe', '/notifications/push/unsubscribe']);

// APK releases live outside the deployed application, queues and 1C contours.
// Only the release operator can write this directory. No upload/admin HTTP route.
const androidUpdatesDir = resolve(process.env.APP_UPDATES_DIR || join(root, '..',
  webPushContext === 'test' ? 'itus-max-updates-test' : 'itus-max-updates'));
const mobileUpdatesDir = join(androidUpdatesDir, 'mobile');
const mobilePackage = 'ru.eazia.imax.mobile';
function androidRelease(directory = androidUpdatesDir) {
  const mobile = directory === mobileUpdatesDir;
  let raw;
  try {
    const path = join(directory, 'latest.json');
    if (lstatSync(androidUpdatesDir).isSymbolicLink() || lstatSync(directory).isSymbolicLink() || lstatSync(path).isSymbolicLink() || statSync(path).size > 32768) throw Error('Invalid manifest');
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) { if (error.code === 'ENOENT') return {enabled:false}; throw error; }
  if (raw.enabled === false) return {enabled:false};
  if (raw.schema !== 1 || raw.packageName !== (mobile ? mobilePackage : 'ru.eazia.imax') || !/^\d+\.\d+\.\d+$/.test(raw.version)
    || !Number.isSafeInteger(raw.versionCode) || raw.versionCode < 1 || raw.versionCode > 2100000000
    || raw.fileName !== `I-MAX-${raw.version}.apk` || !/^[a-f0-9]{64}$/.test(raw.sha256)
    || !/^[a-f0-9]{64}$/.test(raw.signerSha256) || !/^[a-f0-9]{40}$/.test(raw.commit)
    || !Number.isSafeInteger(raw.bytes) || raw.bytes < 1 || raw.bytes > 256*1024*1024
    || raw.minSdk !== 24 || !Array.isArray(raw.notes) || raw.notes.length > 8
    || raw.notes.some(note => typeof note !== 'string' || note.length > 400)) throw Error('Invalid release');
  const file = join(directory, raw.fileName), stats = lstatSync(file);
  if (!stats.isFile() || stats.isSymbolicLink() || stats.size !== raw.bytes) throw Error('Incomplete APK');
  return {enabled:true,schema:1,packageName:raw.packageName,version:raw.version,versionCode:raw.versionCode,
    fileName:raw.fileName,sha256:raw.sha256,signerSha256:raw.signerSha256,commit:raw.commit,
    bytes:raw.bytes,minSdk:24,notes:raw.notes,...(mobile && raw.inviteLegacy===true?{inviteLegacy:true}:{}),...(raw.notify===true?{notify:true}:{})};
}
function createReleaseNotices(directory, migration=false) {
  return new AndroidUpdateNotices({
    registry: pushInstallations,
    environment: webPushContext,
    migration,
    release: () => androidRelease(directory),
    verify: async release => {
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(join(directory,release.fileName))) hash.update(chunk);
      if (hash.digest('hex') !== release.sha256) throw Error('APK_HASH_MISMATCH');
    },
    send: async message => (await firebaseMessaging()).send(message)
  });
}

const releaseNotices=[createReleaseNotices(androidUpdatesDir),createReleaseNotices(mobileUpdatesDir),createReleaseNotices(mobileUpdatesDir,true)];
function announceAndroidUpdate(){for(const notices of releaseNotices)void notices.run().then(result=>{if(result.attempted)console.log(`[apk-update] attempted=${result.attempted} sent=${result.sent} uncertain=${result.failed}`);}).catch(()=>console.warn('[apk-update] release check failed'));}
async function serveAndroidUpdate(req,res,pathname) {
  if (!pathname.startsWith('/updates/android/')) return false;
  if (!['GET','HEAD'].includes(req.method)) { json(res,405,{success:false,error:{code:'METHOD_NOT_ALLOWED'}});return true; }
  try {
    const mobile = pathname.startsWith('/updates/android/mobile/');
    const prefix = mobile ? '/updates/android/mobile/' : '/updates/android/';
    const directory = mobile ? mobileUpdatesDir : androidUpdatesDir;
    const release = androidRelease(directory);
    if (pathname === prefix+'latest.json') {
      const data=Buffer.from(JSON.stringify(release));
      res.writeHead(200,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','Content-Length':data.length,'X-Content-Type-Options':'nosniff'});
      res.end(req.method === 'HEAD' ? undefined : data);return true;
    }
    if (mobile && pathname === prefix && release.enabled) {
      res.writeHead(302,{'Location':release.fileName,'Cache-Control':'no-store'});res.end();return true;
    }
    if (!release.enabled || pathname !== prefix+release.fileName) { json(res,404,{success:false});return true; }
    res.writeHead(200,{'Content-Type':'application/vnd.android.package-archive','Content-Length':release.bytes,
      'Content-Disposition':`attachment; filename="${release.fileName}"`,'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff'});
    if (req.method === 'HEAD') res.end();
    else await pipeline(createReadStream(join(directory,release.fileName)),res);
  } catch {
    if (!res.headersSent) json(res,503,{enabled:false,error:{code:'UPDATE_UNAVAILABLE'}});
    else res.destroy();
  }
  return true;
}

// Some VPS resolvers publish an unreachable IPv6 address before the working IPv4
// address. Prefer IPv4 without disabling IPv6 for installations where it works.
dns.setDefaultResultOrder('ipv4first');

const mime = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.ico': 'image/x-icon',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml; charset=utf-8',
  '.webp': 'image/webp'
};

function json(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(payload)
  });
  res.end(payload);
}

function allowCapacitorApiOrigin(req, res) {
  const origin = String(req.headers.origin || '').replace(/\/+$/, '');
  if (!capacitorOrigins.has(origin)) return;
  // Capacitor Android serves the bundle from localhost. Its requests to the
  // public HTTPS API are cross-origin and therefore require an explicit,
  // narrow CORS response; do not reflect arbitrary browser origins.
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Accept, Range, X-ITUS-Request-Id, X-ITUS-Token, X-ITUS-Device, X-ITUS-Retry');
  res.setHeader('Access-Control-Expose-Headers','Content-Length, Content-Range, Accept-Ranges, X-ITUS-Diagnostics-Token, X-Imax-Route');
  res.setHeader('Vary', 'Origin');
}

async function readBody(req,limit=maxRequestBytes) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req.iterator({destroyOnReturn: false})) {
    total += chunk.length;
    if (total > limit) {
      req.resume();
      const error = new Error(`Тело запроса превышает лимит ${Math.round(maxRequestBytes / 1024 / 1024)} МБ`);
      error.code = 'REQUEST_TOO_LARGE';
      error.status = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function requestBearer(req) {
  const value = String(req.headers.authorization || '');
  return value.startsWith('Bearer ') ? value.slice(7).trim() : '';
}

function internalPushAuthorized(req) {
  const supplied = requestBearer(req);
  if (!pushInternalToken || !supplied) return false;
  const expected = Buffer.from(pushInternalToken);
  const actual = Buffer.from(supplied);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

function asText(value, maxLength = 512) { return String(value ?? '').trim().slice(0, maxLength); }

// The runtime deployment script copies server.mjs directly. Keep this small
// formatter here so an update can never start with a missing local module.
const FCM_SAFE_PAYLOAD_BYTES = 3800;
function truncateUtf8(value, maxBytes) {
  const source = String(value ?? '').trim();
  if (maxBytes <= 0 || !source) return '';
  let result = '', used = 0;
  for (const character of source) {
    const size = Buffer.byteLength(character, 'utf8');
    if (used + size > maxBytes) break;
    result += character;
    used += size;
  }
  return result;
}
function addNotificationLine(output) { if (output.length && output[output.length - 1] !== '\n') output.push('\n'); }
function readableNotificationText(value, maxBytes = 2500) {
  const fragment = parseFragment(String(value ?? ''));
  const output = [];
  const blockTags = new Set(['address', 'article', 'blockquote', 'div', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'li', 'p', 'section', 'tr']);
  const ignoredTags = new Set(['script', 'style', 'template', 'noscript']);
  const visit = node => {
    if (node.nodeName === '#text') { output.push(node.value || ''); return; }
    const tag = String(node.tagName || '').toLowerCase();
    if (ignoredTags.has(tag)) return;
    if (tag === 'br') { addNotificationLine(output); return; }
    if (blockTags.has(tag)) addNotificationLine(output);
    if (tag === 'li') output.push('• ');
    for (const child of node.childNodes || []) visit(child);
    if (blockTags.has(tag)) addNotificationLine(output);
  };
  for (const node of fragment.childNodes || []) visit(node);
  return truncateUtf8(output.join('').replace(/[\t \f\v]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n'), maxBytes);
}
const pushTargetKeys = ['type', 'eventId', 'topicRef', 'topicId', 'orderRef', 'orderId', 'documentRef'];
function normalizePushData(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const entries = [...pushTargetKeys.filter(key=>Object.hasOwn(value,key)).map(key=>[key,value[key]]),
    ...Object.entries(value).filter(([key])=>!pushTargetKeys.includes(key))];
  return Object.fromEntries(entries
    .filter(([key, item]) => /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(key) && item != null)
    .slice(0, 20)
    .map(([key, item]) => [key, truncateUtf8(item, 256)]));
}
function fitPushPayload({ title, body, data }) {
  const safeData = normalizePushData(data);
  let safeTitle = readableNotificationText(title || 'I-MAX', 256) || 'I-MAX';
  let safeBody = readableNotificationText(body, 2500);
  const size = () => Buffer.byteLength(JSON.stringify({ notification: { title: safeTitle, body: safeBody }, data: safeData }), 'utf8');
  for (const key of Object.keys(safeData).filter(key => !pushTargetKeys.includes(key))) {
    if (size() <= FCM_SAFE_PAYLOAD_BYTES) break;
    delete safeData[key];
  }
  if (size() > FCM_SAFE_PAYLOAD_BYTES) safeBody = truncateUtf8(safeBody, Math.max(0, Buffer.byteLength(safeBody, 'utf8') - (size() - FCM_SAFE_PAYLOAD_BYTES)));
  if (size() > FCM_SAFE_PAYLOAD_BYTES) safeTitle = truncateUtf8(safeTitle, Math.max(1, Buffer.byteLength(safeTitle, 'utf8') - (size() - FCM_SAFE_PAYLOAD_BYTES))) || 'I-MAX';
  return { title: safeTitle, body: safeBody, data: safeData };
}

async function firebaseMessaging() {
  if (!process.env.GOOGLE_APPLICATION_CREDENTIALS) {
    throw Object.assign(new Error('Firebase service account is not configured'), { code: 'FIREBASE_NOT_CONFIGURED' });
  }
  const [{ applicationDefault, getApps, initializeApp }, { getMessaging }] = await Promise.all([
    import('firebase-admin/app'), import('firebase-admin/messaging')
  ]);
  const app = getApps()[0] || initializeApp({ credential: applicationDefault() });
  return getMessaging(app);
}

async function sendInternalPush(req, res, testOnly = false) {
  if (req.method !== 'POST') {
    json(res, 405, { success: false, error: { code: 'METHOD_NOT_ALLOWED', message: 'Use POST' } });
    return;
  }
  if (!internalPushAuthorized(req)) {
    json(res, 401, { success: false, error: { code: 'UNAUTHORIZED', message: 'Internal push authorization is required' } });
    return;
  }
  let payload;
  try { payload = JSON.parse((await readBody(req)).toString('utf8')); }
  catch { json(res, 400, { success: false, error: { code: 'BAD_JSON', message: 'Invalid JSON' } }); return; }
  const tokens = [...new Set((Array.isArray(payload.tokens) ? payload.tokens : [payload.token])
    .map(value => asText(value, 4096)).filter(Boolean))].slice(0, 500);
  const { title, body, data } = fitPushPayload({
    title: payload.title || 'I-MAX',
    body: payload.body || (testOnly ? 'Тестовое уведомление I-MAX' : ''),
    data: { ...(payload.data || {}), ...(testOnly ? { type: 'push_test' } : {}) }
  });
  if (!tokens.length || !body) {
    json(res, 400, { success: false, error: { code: 'VALIDATION_ERROR', message: 'tokens and body are required' } });
    return;
  }
  try {
    const environment=(req.itusConnection||connections.test).id;
    const recipients=await Promise.all(tokens.map(async(token,index)=>({token,index,routing:pushInstallations?await pushInstallations.recipient('android',token,environment,data):environment==='test'?{legacy:true}:null})));
    const legacy=recipients.filter(item=>item.routing?.legacy),managed=recipients.filter(item=>item.routing&&!item.routing.legacy);
    const messaging=legacy.length||managed.length?await firebaseMessaging():null;
    const responses=[];
    if(legacy.length){
    const result = await messaging.sendEachForMulticast({
      tokens:legacy.map(item=>item.token),
      notification: { title, body },
      data,
      android: { priority: 'high', notification: { channelId: 'i-max-events', icon: 'ic_stat_imax', color: '#1565C0', sound: 'default' } }
    });
    result.responses.forEach((response,index)=>responses.push({response,index:legacy[index].index}));
    }
    if(managed.length){
      const result=await messaging.sendEach(managed.map(item=>{
        const target={type:data.type||'',eventId:data.eventId||'',orderRef:data.orderRef||data.orderId||'',topicRef:data.topicRef||data.topicId||'',documentRef:data.documentRef||''};
        return {token:item.token,data:{...target,...item.routing,itusTitle:truncateUtf8(title,180),itusBody:truncateUtf8(body,1600)},android:{priority:'high',ttl:3600000}};
      }));
      result.responses.forEach((response,index)=>responses.push({response,index:managed[index].index}));
    }
    const successCount=responses.filter(item=>item.response.success).length,failureCount=responses.length-successCount;
    const invalidTokenIndexes = [];
    responses.forEach(({response:item,index}) => {
      const code = item.error?.code || '';
      if (code === 'messaging/registration-token-not-registered' || code === 'messaging/invalid-registration-token') invalidTokenIndexes.push(index);
    });
    // Do not log device tokens or request payloads. 1C owns the registry and
    // removes invalid tokens using only these response indexes/counts.
    console.log(`[push] ${testOnly ? 'test' : 'event'} sent=${successCount} failed=${failureCount}`);
    json(res, 200, { success: true, data: { sent:successCount, failed:failureCount, skipped:tokens.length-responses.length, invalidTokenIndexes } });
  } catch (error) {
    const status = error?.code === 'FIREBASE_NOT_CONFIGURED' ? 503 : 502;
    console.error(`[push] delivery failed code=${asText(error?.code || 'FIREBASE_ERROR', 80)}`);
    json(res, status, { success: false, error: { code: error?.code || 'FIREBASE_ERROR', message: 'Push delivery failed' } });
  }
}

async function sendInternalWebPush(req, res) {
  if (req.method !== 'POST') { json(res, 405, { success: false, error: { code: 'METHOD_NOT_ALLOWED' } }); return; }
  if (!internalPushAuthorized(req)) { json(res, 401, { success: false, error: { code: 'UNAUTHORIZED', message: 'Internal push authorization is required' } }); return; }
  let payload;
  try { payload = JSON.parse((await readBody(req)).toString('utf8')); }
  catch { json(res, 400, { success: false, error: { code: 'BAD_JSON' } }); return; }
  if (!payload || typeof payload !== 'object' || !asText(payload.body)) { json(res, 400, { success: false, error: { code: 'VALIDATION_ERROR' } }); return; }
  const { title, body, data } = fitPushPayload(payload);
  const target = Object.fromEntries(pushTargetKeys.filter(key => data[key]).map(key => [key, data[key]]));
  try {
    if(!Array.isArray(payload.subscriptions)||!payload.subscriptions.length||payload.subscriptions.length>50)throw Object.assign(Error('INVALID_SUBSCRIPTIONS'),{status:400});
    try{for(const subscription of payload.subscriptions)validateSubscription(subscription,process.env.WEB_PUSH_ALLOWED_HOSTS);}catch{throw Object.assign(Error('INVALID_SUBSCRIPTION'),{status:400});}
    if(new Set(payload.subscriptions.map(item=>item.endpoint)).size!==payload.subscriptions.length)throw Object.assign(Error('DUPLICATE_SUBSCRIPTION'),{status:400});
    const environment=(req.itusConnection||connections.test).id;
    const result={sent:0,failed:0,skipped:0,invalidSubscriptionIndexes:[],retryableSubscriptionIndexes:[],errors:[]};
    for(let offset=0;offset<payload.subscriptions.length;offset+=5){
    await Promise.all(payload.subscriptions.slice(offset,offset+5).map(async(subscription,slot)=>{
      const index=offset+slot;
      const routing=pushInstallations?await pushInstallations.recipient('web',subscription?.endpoint,environment,data):environment==='test'?{legacy:true}:null;
      if(!routing){result.skipped++;return;}
      const delivery=await deliverWebPush([subscription],{title,body,data:{...target,...(routing.legacy?{}:routing)}});
      result.sent+=delivery.sent;result.failed+=delivery.failed;
      if(delivery.invalidSubscriptionIndexes.length)result.invalidSubscriptionIndexes.push(index);
      if(delivery.retryableSubscriptionIndexes.length)result.retryableSubscriptionIndexes.push(index);
      result.errors.push(...delivery.errors.map(error=>({...error,index})));
    }));
    }
    console.log(`[web-push] sent=${result.sent} failed=${result.failed}`);
    json(res, 200, { success: true, data: result });
  } catch (error) {
    const status = error.status || 502;
    console.error(`[web-push] delivery failed code=${asText(status === 502 ? 'WEB_PUSH_ERROR' : error.message, 80)}`);
    json(res, status, { success: false, error: { code: status === 502 ? 'WEB_PUSH_ERROR' : error.message, message: 'Web Push delivery failed' } });
  }
}

async function proxy1C(req, res, pathname) {
  const connection=req.itusConnection||connections.test;
  const oneCTarget=connection.target,oneCToken=connection.token,oneCBasicUser=connection.basicUser,oneCBasicPassword=connection.basicPassword;
  const mediaService=mediaServices[connection.id];
  allowCapacitorApiOrigin(req, res);
  if (req.method === 'OPTIONS') {
    res.writeHead(204, { Allow: 'POST, OPTIONS' });
    res.end();
    return;
  }
  if (req.method !== 'POST') {
    json(res, 405, { success: false, error: { code: 'METHOD_NOT_ALLOWED', message: 'Используйте POST' } });
    return;
  }

  const suffix = pathname.slice('/api/1c'.length);
  if (!suffix || !suffix.startsWith('/')) {
    json(res, 400, { success: false, error: { code: 'BAD_API_PATH', message: 'Не указан метод 1С' } });
    return;
  }

  const controller = new AbortController();
  const binaryVideo=String(req.headers['content-type'] || '').split(';')[0]===VIDEO_CONTENT_TYPE;
  const timeoutMs=binaryVideo ? Number(process.env.MEDIA_PROXY_TIMEOUT_MS || 20*60*1000) : proxyTimeoutMs;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const startedAt = Date.now();
  const requestId = String(req.headers['x-itus-request-id'] || '').trim();
  let video;
  try {
    const mediaOwner=req.headers['x-itus-device']?await mediaService.device(req):null;
    video=binaryVideo?await prepareVideoRequest(req,suffix,{signal:controller.signal}):null;
    const body = video?.body || await readBody(req);
    let metadataOnly=false;
    if(!video&&['/defects/start','/clients/messages/list','/internal-chat/messages/list'].includes(suffix)){
      try{metadataOnly=JSON.parse(body.toString('utf8')).includeAttachmentContent===false;}catch{}
    }
    let mediaEnvelope;
    if(mediaOwner){
      mediaEnvelope=video?.envelope||JSON.parse(body.toString('utf8'));
      assertMediaIdentity(mediaOwner.userId,mediaEnvelope);
    }
    if(!mediaEnvelope&&['/defects/entries/add','/clients/files/send','/internal-chat/files/send','/clients/messages/send','/internal-chat/messages/send','/acceptance/complete','/defects/complete'].includes(suffix)){
      try{mediaEnvelope=video?.envelope||JSON.parse(body.toString('utf8'));}catch{}
    }
    let webPushRegistration = false;
    if (webPushRegistrationRoutes.has(suffix)) {
      try {
        const payload = JSON.parse(body.toString('utf8'));
        webPushRegistration = payload?.platform === 'web' || typeof payload?.subscription?.endpoint === 'string';
      } catch { /* The upstream retains its existing JSON validation contract. */ }
      if (webPushRegistration && !['test', 'production'].includes(webPushContext)) {
        json(res, 503, { success: false, error: { code: 'WEB_PUSH_CONTEXT_NOT_CONFIGURED' } });
        return;
      }
    }
    try {
      if (Object.values(globalThis.ITUS_WORKTIME.methods).includes(suffix)) {
        globalThis.ITUS_WORKTIME.validateRequest(suffix, JSON.parse(body.toString('utf8')));
      }
    } catch (error) {
      json(res, 400, { success: false, error: { code: 'VALIDATION_ERROR', message: error.message } });
      return;
    }
    const headers = {
      'Content-Type': video ? 'application/json; charset=utf-8' : (req.headers['content-type'] || 'application/json'),
      'Accept': req.headers.accept || 'application/json'
    };
    // Keep the same integration contract in local Vite and on the production
    // domain. These headers are generated by the existing client application.
    // The published 1C HTTP service treats header names as case-sensitive and
    // expects this exact lower-case spelling.
    if (requestId) headers['x-itus-request-id'] = requestId;
    const requestToken = req.headers['x-itus-token'];
    if (oneCToken || requestToken) headers['X-ITUS-Token'] = oneCToken || requestToken;
    if (oneCBasicUser) {
      headers.Authorization = `Basic ${Buffer.from(`${oneCBasicUser}:${oneCBasicPassword}`).toString('base64')}`;
    }
    // Never trust a browser-provided context. Only the configured server contour
    // may label a Web Push registration for 1C selection.
    if (webPushRegistration) headers['X-ITUS-Push-Context'] = connection.id==='production'?'production':webPushContext;
    if(video)headers['Content-Length']=String(video.byteLength);

    if (logProxyRequests) {
      console.log(`[ИТУС -> 1С] POST ${suffix}${requestId ? ` requestId=${requestId}` : ''}`);
    }

    let subscriptionActivation=null;
    if(suffix==='/notifications/push/subscribe')try{subscriptionActivation=await androidSubscriptionActivation(pushInstallations,body,connection.id);}catch{}
    const perform=()=>fetch(oneCTarget + suffix, {
      method: 'POST',
      headers,
      body,
      ...(video?{duplex:'half'}:{}),
      signal: controller.signal
    });
    const upstream=mediaEnvelope?await mediaService.write(suffix,mediaEnvelope,perform,{binaryDigest:video?.binaryDigest,manual:req.headers['x-itus-retry']==='checked'}):await perform();
    if(suffix==='/notifications/push/subscribe'){
      try{await captureAndroidSubscription(pushInstallations,upstream,body,connection.id,subscriptionActivation);}catch{console.warn('[apk-update] registration metadata unavailable');}
    }
    let responseBody=upstream.body,diagnosticOutcome={};
    if(diagnostics.enabled&&suffix==='/auth/max'&&upstream.status===200){
      const decorated=await diagnostics.authResponse(upstream,body,connection.id);responseBody=decorated.body;
      if(decorated.token)res.setHeader('X-ITUS-Diagnostics-Token',decorated.token);
    }
    let responseBytes=0;
    if(metadataOnly&&upstream.status===200){
      const result=await scanMediaJson(upstream.body,{signal:controller.signal});responseBytes=result.upstreamBytes;
      if (diagnostics.enabled) diagnosticOutcome = oneCResponseOutcome(result.metadata, upstream.status);
      res.setHeader('X-Content-Type-Options','nosniff');json(res,200,result.metadata);
    }else{
    res.writeHead(upstream.status, {
      'Content-Type': upstream.headers.get('content-type') || 'application/octet-stream',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff'
    });
    const audit=diagnostics.enabled?diagnostics.observer(upstream.status):null;
    const streams=[responseBody?.getReader?Readable.fromWeb(responseBody):responseBody,new Transform({transform(chunk,_encoding,callback){responseBytes+=chunk.length;callback(null,chunk);}})];
    if(audit)streams.push(audit.stream);streams.push(res);await pipeline(...streams);
    diagnosticOutcome=audit?.result()||{};
    }
    diagnostics.observe(connection.id,suffix,upstream.status,Date.now()-startedAt,diagnosticOutcome);
    if(logProxyRequests)console.log(`[1С -> ИТУС] ${upstream.status} POST ${suffix} ${Date.now()-startedAt}ms${requestId?` requestId=${requestId}`:''} requestBytes=${video?.byteLength||body.length} responseBytes=${responseBytes}`);
  } catch (error) {
    const timeout = error?.name === 'AbortError';
    const tooLarge = error?.code === 'REQUEST_TOO_LARGE';
    diagnostics.observe(connection.id,suffix,error.code==='ERR_STREAM_PREMATURE_CLOSE'||req.aborted?499:timeout?504:(error.status||502),Date.now()-startedAt,{code:diagnostics.codeOf(error)});
    console.error(`[Ошибка proxy 1С] POST ${suffix} ${Date.now() - startedAt}ms: ${String(error?.message || error)}${requestId ? ` requestId=${requestId}` : ''}`);
    if (tooLarge || binaryVideo) res.setHeader('Connection', 'close');
    if(res.headersSent){res.destroy();return;}
    json(res, timeout ? 504 : (tooLarge ? 413 : (error.status || 502)), {
      success: false,
      error: {
        code: timeout ? 'ONE_C_TIMEOUT' : (error.code || 'ONE_C_PROXY_ERROR'),
        message: timeout ? 'Истекло время ожидания ответа 1С' : String(error?.message || error)
      }
    });
  } finally {
    clearTimeout(timer);
    await video?.cleanup();
  }
}

function serveStatic(req, res, pathname, privatePage=false) {
  const filePath = resolvePublicPath(staticRoot, pathname);
  if (!filePath) {
    json(res, 403, { success: false, error: { code: 'FORBIDDEN', message: 'Недопустимый путь' } });
    return;
  }
  if (!existsSync(filePath) || !statSync(filePath).isFile()) {
    json(res, 404, { success: false, error: { code: 'NOT_FOUND', message: 'Файл не найден' } });
    return;
  }
  const type = mime[extname(filePath).toLowerCase()] || 'application/octet-stream';
  res.writeHead(200, {
    'Content-Type': type,
    'Cache-Control': privatePage?'no-store':'no-cache',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Permissions-Policy': 'camera=(self), microphone=(self)'
  });
  if (req.method === 'HEAD') return res.end();
  createReadStream(filePath).pipe(res);
}

const mediaServices=Object.fromEntries(Object.values(connections).filter(Boolean).map(connection=>{
  const service=createMediaService({env:mediaEnvironment(process.env,connection),json,upstreamHeaders:()=>upstreamHeaders(connection),log:event=>console.log(JSON.stringify({...event,environment:connection.id}))});
  void service.init().catch(error=>console.error('Media buffer unavailable:',connection.id,error.code||error.name));
  return [connection.id,service];
}));
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const basePath = detectBasePath(req.headers.host, url.pathname);
  if (basePath !== '/' && url.pathname === basePath) {
    res.writeHead(308, { Location: basePath + '/' + url.search });
    res.end(); return;
  }
  let pathname = basePath !== '/' && url.pathname.startsWith(basePath + '/')
    ? url.pathname.slice(basePath.length) : url.pathname;
  if(await serveAndroidUpdate(req,res,pathname))return;
  const selected=environmentRoute(pathname,connections);
  if(!selected){json(res,404,{success:false,error:{code:'ENVIRONMENT_UNAVAILABLE',message:'Подключение к 1С не настроено'}});return;}
  pathname=selected.pathname;req.itusConnection=selected.connection;
  if(url.pathname.includes('/contours/')&&!pathname.startsWith('/api/')&&pathname!=='/health'){json(res,404,{success:false});return;}
  const mediaService=mediaServices[selected.connection.id];
  if(await diagnostics.handle(req,res,pathname,{environment:selected.connection.id,basePath,json,servePanel:(request,response)=>serveStatic(request,response,'/diagnostics.html',true),allowOrigin:allowCapacitorApiOrigin}))return;
  if(pathname==='/api/environments/config'&&req.method==='GET'){
    allowCapacitorApiOrigin(req,res);
    json(res,200,{success:true,data:{test:true,production:Boolean(connections.production),isolatedPush:Boolean(pushInstallations)}});return;
  }
  if(pathname==='/api/push/chat-preferences'){
    allowCapacitorApiOrigin(req,res);
    if(req.method==='OPTIONS'){res.writeHead(204);res.end();return;}
    if(!['GET','POST'].includes(req.method)){json(res,405,{success:false});return;}
    try{
      if(!pushInstallations)throw Object.assign(Error('Preferences unavailable'),{status:503});
      const owner=await mediaService.device(req);
      let result;
      if(req.method==='GET')result=await pushInstallations.preferences(owner.userId,selected.connection.id);
      else{
        const raw=await readBody(req,8192);let input;
        try{input=JSON.parse(raw.toString('utf8'));}catch{throw Object.assign(Error('Invalid JSON'),{status:400});}
        if(!input||typeof input!=='object'||Array.isArray(input))throw Object.assign(Error('Invalid preference'),{status:400});
        const target=globalThis.ITUS_CHAT_POLICY.thread(input.source,input.ref);
        if(!target||typeof input.muted!=='boolean')throw Object.assign(Error('Invalid preference'),{status:400});
        await mediaService.authorize(owner.userId,target.source==='clients'?'/clients/messages/send':'/internal-chat/messages/send',
          {userId:owner.userId,...(target.source==='clients'?{topicRef:target.ref}:{groupRef:target.ref})});
        result=await pushInstallations.setMuted(owner.userId,selected.connection.id,{...target,muted:input.muted});
      }
      json(res,200,{success:true,data:result});
    }catch(error){json(res,error.status||503,{success:false,error:{code:'CHAT_PREFERENCES_UNAVAILABLE',message:'Не удалось сохранить настройку уведомлений'}});}
    return;
  }
  if(pathname==='/api/push/installation'){
    allowCapacitorApiOrigin(req,res);
    if(req.method==='OPTIONS'){res.writeHead(204);res.end();return;}
    if(req.method!=='POST'){json(res,405,{success:false});return;}
    try{
      if(!pushInstallations)throw Object.assign(Error('Push isolation not configured'),{status:503});
      const owner=await mediaService.device(req),input=JSON.parse((await readBody(req)).toString('utf8'));
      if(!['begin','bind','pause'].includes(input.action))throw Object.assign(Error('Invalid Push action'),{status:400});
      const result=await pushInstallations[input.action](owner.userId,selected.connection.id,input);
      json(res,200,{success:true,data:result});
      if(input.action==='bind')announceAndroidUpdate();
    }catch(error){json(res,error.status||503,{success:false,error:{code:error.code||'PUSH_ISOLATION_UNAVAILABLE',message:'Не удалось подтвердить контур уведомлений'}});}
    return;
  }
  if(pathname.startsWith('/api/media/')){allowCapacitorApiOrigin(req,res);await mediaService.handle(req,res,pathname);return;}
  if (pathname === '/health') {
    json(res, 200, { success: true, service: 'ITUS', version: buildInfo.version, commit: buildInfo.commit, oneCTargetConfigured: Boolean(oneCTarget) });
    return;
  }
  if (pathname === '/api/push/web/config' && req.method === 'GET') {
    const config = webPushConfig();
    json(res, 200, { success: true, data: { enabled: config.enabled, publicKey: config.enabled ? config.publicKey : '' } });
    return;
  }
  if (pathname === '/api/push/web/dispatch') {
    await sendInternalWebPush(req, res);
    return;
  }
  // These routes are for trusted server-to-server calls from 1C only. They
  // never accept an end-user browser session and are disabled until both the
  // Firebase credentials and PUSH_INTERNAL_TOKEN are configured.
  if (pathname === '/api/push/test') {
    await sendInternalPush(req, res, true);
    return;
  }
  if (pathname === '/api/push/dispatch') {
    await sendInternalPush(req, res, false);
    return;
  }
  if (pathname.startsWith('/api/1c/')) {
    await proxy1C(req, res, pathname);
    return;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    json(res, 405, { success: false, error: { code: 'METHOD_NOT_ALLOWED', message: 'Метод не поддерживается' } });
    return;
  }
  try { serveStatic(req, res, pathname); }
  catch { json(res, 400, {success: false, error: {code: 'BAD_PATH', message: 'Некорректный путь'}}); }
});

server.requestTimeout = Number(process.env.MEDIA_PROXY_TIMEOUT_MS || 20*60*1000);
void cleanupStaleVideos().catch(()=>{});
setInterval(()=>{void cleanupStaleVideos().catch(()=>{});},60*60*1000).unref();
server.listen(port, listenHost, () => {
  announceAndroidUpdate();
  console.log(`ИТУС запущен: http://localhost:${port}`);
  console.log(`Прокси 1С: /api/1c/* -> ${oneCTarget}/*`);
  console.log(`Публичный путь: ${normalizedConfiguredBasePath || 'автоопределение'}`);
});
setInterval(announceAndroidUpdate,60000).unref();
