import {createHash} from 'node:crypto';
const hash=value=>createHash('sha256').update(value).digest('hex');
const version=value=>/^\d+\.\d+\.\d+$/.test(value||'')?value.split('.').map(Number):null;
export function olderAndroidVersion(installed,released){
  const a=version(installed),b=version(released);if(!a||!b||[...a,...b].some(x=>!Number.isSafeInteger(x)))return false;
  for(let n=0;n<3;n++){if(a[n]!==b[n])return a[n]<b[n];}return false;
}
const legacyPackage='ru.eazia.imax',mobilePackage='ru.eazia.imax.mobile';
const identity=release=>`${release.packageName}|${release.version}|${release.versionCode}|${release.commit}|${release.sha256}`;
function permitted(release, migration){
  const intendedRelease = migration
    ? release?.packageName===mobilePackage && release.inviteLegacy===true && release.version==='2.9.10' && release.versionCode===2910
    : [legacyPackage,mobilePackage].includes(release?.packageName) && release.notify===true;
  return release?.enabled===true && intendedRelease
  &&version(release.version)&&Number.isSafeInteger(release.versionCode)&&release.versionCode>0&&release.versionCode<=2100000000
  &&/^[a-f0-9]{64}$/.test(release.sha256||'')&&/^[a-f0-9]{40}$/.test(release.commit||'');}

function eligible(record,environment,targetPackage,release){
  const installed=record?.androidUpdate;
  if(!record?.enabled || record.environment!==environment || !installed?.token ||
    !olderAndroidVersion(installed.version,release.version))return false;
  if(record.packageName)return record.packageName===targetPackage;
  // Previously registered APKs supplied only a version. Both packages shipped
  // as 2.9.10. FCM enforces restrictedPackageName for these ambiguous tokens.
  if(installed.version==='2.9.10')return true;
  if(installed.version==='3.0.0'||installed.version==='3.0.1')return targetPackage===mobilePackage;
  return targetPackage===legacyPackage && olderAndroidVersion(installed.version,'3.0.0');
}

function receiptNamespace(release,migration){
  if(migration)return 'mobile-install';
  // The one-off 3.0.1 Mobile pilot used the original receipt namespace.
  if(release.versionCode===3001)return release.packageName===mobilePackage?'apk-update':'legacy-apk-update';
  return release.packageName===mobilePackage?'mobile-apk-update':'apk-update';
}

// At-most-once attempts are persisted before contacting FCM. A lost FCM reply
// stays uncertain, never silently replays. In-app version checks remain the fallback.
export class AndroidUpdateNotices{
  constructor({registry,environment,release,verify,send,migration=false}){Object.assign(this,{registry,environment,release,verify,send,migration});this.active=null;}
  run(){if(this.active)return this.active;this.active=this.execute().finally(()=>{this.active=null;});return this.active;}
  async execute(){
    const summary={attempted:0,sent:0,failed:0,skipped:0};
    if(!this.registry||!['test','production'].includes(this.environment))return summary;
    const release=await this.release();if(!permitted(release,this.migration))return summary;
    const type=this.migration?'mobile_install_invitation':'app_update_available';
    const namespace=receiptNamespace(release,this.migration);
    const targetPackage=this.migration?legacyPackage:release.packageName;
    const installAddress=this.environment==='production'
      ? 'ea-itus.ru/p/max-service/updates/android/mobile/'
      : 'max-test.ea-itus.ru/updates/android/mobile/';
    let verified=false;
    for(const {key} of await this.registry.androidInstallations()){
      const receipt=hash(namespace+'|'+this.environment+'|'+key+'|'+release.versionCode);
      if(await this.registry.read(receipt)){summary.skipped++;continue;}
      const initial=await this.registry.read(key);
      if(!eligible(initial,this.environment,targetPackage,release)){summary.skipped++;continue;}
      if(!verified){await this.verify(release);verified=true;}
      const claimed=await this.registry.locked(receipt,async()=>{
        if(await this.registry.read(receipt))return null;
        const latest=await this.release(),record=await this.registry.read(key);
        if(!permitted(latest,this.migration)||identity(latest)!==identity(release)||!eligible(record,this.environment,targetPackage,release))return null;
        const routing=await this.registry.recipient('android',record.androidUpdate.token,this.environment,{type});
        if(!routing||routing.legacy||routing.activationId!==record.activationId)return null;
        const eventId=namespace+'-'+receipt;
        await this.registry.write(receipt,{state:'attempted',versionCode:release.versionCode,environment:this.environment,at:new Date().toISOString()});
        return {token:record.androidUpdate.token,android:{restrictedPackageName:targetPackage,priority:'high',ttl:86400000},data:{type,eventId,version:release.version,versionCode:String(release.versionCode),...routing,
          itusTitle:this.migration?'Установите I-MAX Mobile рядом с I-MAX':'Обновление I-MAX '+release.version,
          itusBody:this.migration?'Оставьте I-MAX 2.9.9 на телефоне. Дождитесь отправки файлов в старом приложении. Для установки второго приложения откройте в браузере '+installAddress:'Доступна новая версия. Откройте I-MAX → Настройки → Проверить обновление. Удалять приложение не нужно.'}};
      });
      if(!claimed){summary.skipped++;continue;}
      summary.attempted++;
      try{
        // Recheck immediately before sending. In-flight messages are also
        // filtered by the Android activation/environment guard after a switch.
        const current=await this.registry.recipient('android',claimed.token,this.environment,claimed.data);
        const record=await this.registry.read(key);
        if(current?.activationId!==claimed.data.activationId || record?.activationId!==current?.activationId ||
          record?.androidUpdate?.token!==claimed.token || !eligible(record,this.environment,targetPackage,release)){summary.skipped++;continue;}
        await this.send(claimed);summary.sent++;
        await this.registry.write(receipt,{state:'sent',versionCode:release.versionCode,environment:this.environment,at:new Date().toISOString()});
      }catch(error){summary.failed++;await this.registry.write(receipt,{state:'uncertain',versionCode:release.versionCode,environment:this.environment,at:new Date().toISOString(),code:/^[a-zA-Z0-9_/-]{1,80}$/.test(error?.code||'')?error.code:'FCM_RESULT_UNKNOWN'});}
    }
    return summary;
  }
}

// Observe a clone only. The original 1C subscription response remains untouched.
export async function androidSubscriptionActivation(registry,body,environment){
  if(!registry)return null;
  let input;try{input=JSON.parse(Buffer.from(body).toString('utf8'));}catch{return null;}
  if(input.platform!=='android')return null;
  const record=await registry.read(registry.key('android',input.clientInstanceId));
  return record?.environment===environment&&record.userId===String(input.userId)?record.activationId:null;
}
export async function captureAndroidSubscription(registry,response,body,environment,activation){
  if(!registry||!activation||response.status!==200)return false;
  let input;try{input=JSON.parse(Buffer.from(body).toString('utf8'));}catch{return false;}
  if(input.platform!=='android')return false;
  const clone=response.clone(),reader=clone.body.getReader();let length=0;const chunks=[];
  try{
    while(true){const {done,value}=await reader.read();if(done)break;length+=value.length;if(length>65536)throw Error('Registration response too large');chunks.push(value);}
    const result=JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if(result.success===false||result.data?.registered!==true)return false;
    return await registry.confirmedAndroidSubscription(environment,input,activation);
  }finally{void reader.cancel().catch(()=>{});reader.releaseLock();}
}
