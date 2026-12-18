import * as T from 'three';
import {GLTFLoader} from 'three/addons/loaders/GLTFLoader.js';
import {FBXLoader} from 'three/addons/loaders/FBXLoader.js';
const loading=document.querySelector('#loading'), loadBar=document.querySelector('#loadBar'), loadPercent=document.querySelector('#loadPercent'), loadMessage=document.querySelector('#loadMessage');
let gameReady=false, completed=0;const totalAssets=45, worldJobs=[], architectureJobs=[], loadFailures=[];
let fatalLoading=false;
function showFatal(e){if(fatalLoading)return;fatalLoading=true;const detail=String(e?.stack||e?.message||e);const panel=document.createElement("div");panel.style.cssText="position:fixed;inset:0;z-index:2147483647;background:#161218;color:white;padding:24px;overflow:auto;white-space:pre-wrap;font:16px monospace;user-select:text";panel.textContent="Loading failed. Check your connection, then reload to retry. Successfully cached files can be reused.\n\nDetails:\n"+detail+"\n\nAssets: "+loadFailures.join(" | ");document.body.append(panel);const retry=document.createElement("button");retry.textContent="Reload game";retry.onclick=()=>location.reload();panel.append(document.createElement("hr"),retry);}
addEventListener("error",e=>showFatal(e.error||e.message));addEventListener("unhandledrejection",e=>showFatal(e.reason));
// Reliable asset loading: limited parallelism, stall-aware requests and a best-effort local cache.
const loadRetry=document.querySelector('#loadRetry');
const ASSET_CACHE='ashen-vale-assets-v16.13', CACHE_LIMIT=64*1024*1024;
// Finish optional scenery processing before play. On weak links use cached ice assets only.
let weakLink=!!navigator.connection?.saveData||/2g|3g/.test(navigator.connection?.effectiveType||'');
const downloadQueue=[];let activeDownloads=0,cachePromise=null;
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
function progress(message){if(fatalLoading||loading.hidden)return;loadMessage.textContent=message;const percent=Math.min(95,Math.floor(completed/totalAssets*95));loadBar.value=percent;loadPercent.textContent=percent+'%';}
function assetName(url){return decodeURIComponent(url.split('/').pop().split('?')[0]);}
function getAssetCache(){if(!cachePromise)cachePromise=Promise.resolve().then(()=>window.caches?.open(ASSET_CACHE)).catch(()=>null);return cachePromise;}
async function cachedBytes(url){
 const cache=await getAssetCache();if(!cache)return null;
 try{const response=await cache.match(url);if(!response)return null;
 const expires=Number(response.headers.get('x-ashen-cached-at')||0);
 if(Date.now()-expires>7*86400000){await cache.delete(url);return null;}
 return {data:await response.arrayBuffer(),type:response.headers.get('content-type')||'',cached:true};
 }catch(e){return null;}
}
async function saveBytes(url,bytes){
 // Cache only successfully parsed assets. Browser storage can be restricted or evicted.
 if(bytes.cached||bytes.data.byteLength>(lowMemoryDevice?32*1024*1024:CACHE_LIMIT)||new URL(url,location.href).origin!==location.origin)return;
 try{const cache=await getAssetCache();if(cache)await cache.put(url,new Response(bytes.data,{headers:{'content-type':bytes.type||'application/octet-stream','x-ashen-cached-at':String(Date.now())}}));}catch(e){console.debug('Asset cache unavailable:',e);}
}
const sharedDownloads=new Map();
async function networkBytes(url,optional,attempt){
 const started=performance.now();const controller=new AbortController();let timer,loaded=0,lastUpdate=0;
 const idleMs=optional?25000:60000;
 const renew=()=>{clearTimeout(timer);timer=setTimeout(()=>controller.abort(),idleMs);};
 renew();
 try{
  const response=await fetch(url,{signal:controller.signal,cache:attempt===0?'default':'reload',credentials:'same-origin'});
  if(!response.ok){const e=Error('HTTP '+response.status+' for '+assetName(url));e.permanent=response.status===404||response.status===410;throw e;}
  const type=response.headers.get('content-type')||'';
  if(type.includes('text/html')){const e=Error('Expected an asset but received a web page: '+assetName(url));e.permanent=true;throw e;}
  const total=Number(response.headers.get('content-length'))||0;
  let data;
  if(response.body&&typeof TransformStream==='function'){
   const stream=response.body.pipeThrough(new TransformStream({transform(chunk,output){
    renew();loaded+=chunk.byteLength;const now=performance.now();
    if(now-lastUpdate>450){lastUpdate=now;progress('Downloading '+assetName(url)+' · '+(loaded/1048576).toFixed(1)+' MB'+(total?' / '+(total/1048576).toFixed(1)+' MB':''));}
    output.enqueue(chunk);
   }}));
   data=await new Response(stream).arrayBuffer();
  }else{
   // Older browsers cannot report streaming progress; allow a longer transfer.
   clearTimeout(timer);timer=setTimeout(()=>controller.abort(),180000);
   data=await response.arrayBuffer();
  }
  if(!data.byteLength)throw Error('Empty asset: '+assetName(url));
  const elapsed=performance.now()-started;
  if(elapsed>1600&&data.byteLength/elapsed<700)weakLink=true;
  return {data,type,cached:false};
 }finally{clearTimeout(timer);}
}
async function getBytes(url,optional,attempt){
 if(attempt===0){const local=await cachedBytes(url);if(local)return local;}
 let job=sharedDownloads.get(url);
 if(!job){job=networkBytes(url,optional,attempt);sharedDownloads.set(url,job);}
 try{return await job;}finally{if(sharedDownloads.get(url)===job)sharedDownloads.delete(url);}
}
async function parseAsset(loader,url,bytes){
 const path=new URL('.',new URL(url,location.href)).href;
 if(loader instanceof GLTFLoader)return loader.parseAsync(bytes.data,path);
 if(loader instanceof FBXLoader)return loader.parse(bytes.data,path);
 if(loader instanceof T.TextureLoader){
  const blob=URL.createObjectURL(new Blob([bytes.data],{type:bytes.type||'image/jpeg'}));
  try{return await loader.loadAsync(blob);}finally{URL.revokeObjectURL(blob);}
 }
 throw Error('Unsupported asset loader for '+assetName(url));
}
async function waitForConnection(ms){
 if(navigator.onLine!==false){await delay(ms);return;}
 await new Promise(resolve=>{let timer;const done=()=>{clearTimeout(timer);removeEventListener('online',done);resolve();};addEventListener('online',done,{once:true});timer=setTimeout(done,15000);});
}
async function retryAsset(loader,url,optional){
 const attempts=optional?2:4;
 for(let i=0;i<attempts;i++){
  if(fatalLoading)throw Error('Loading stopped');
  let bytes;
  try{
   progress((i?'Retrying ':'Loading ')+assetName(url)+(i?' · attempt '+(i+1)+' / '+attempts:''));
   bytes=await getBytes(url,optional,i);
   progress('Preparing '+assetName(url));
   const asset=await parseAsset(loader,url,bytes);
   // Do not block gameplay on a cache write, but let repeated requests share the browser cache.
   void saveBytes(url,bytes);
   return asset;
  }catch(e){
   // Never get stuck retrying a corrupt local cache entry.
   if(bytes?.cached){try{await (await getAssetCache())?.delete(url);}catch(_){}}
   if(!e.permanent)weakLink=true;if(i===attempts-1||e.permanent)throw e;
   progress((navigator.onLine===false?'Wi-Fi disconnected. Waiting to reconnect…':'Connection interrupted. Retrying '+assetName(url)+'…')+' ('+(i+2)+' / '+attempts+')');
   if(loadRetry&&!loading.hidden)loadRetry.hidden=false;
   await waitForConnection(1000*2**i);
  }
 }
}
function drainDownloads(){
 const limit=lowMemoryDevice?1:2;
 while(activeDownloads<limit&&downloadQueue.length){
  const next=downloadQueue.shift();activeDownloads++;
  retryAsset(next.loader,next.url,next.optional).then(next.resolve,next.reject).finally(()=>{activeDownloads--;drainDownloads();});
 }
}
function queueAsset(loader,url,optional=false){
 return new Promise((resolve,reject)=>{const job={loader,url,optional,resolve,reject};
 const firstOptional=downloadQueue.findIndex(x=>x.optional);if(!optional&&firstOptional>=0)downloadQueue.splice(firstOptional,0,job);else downloadQueue.push(job);
 queueMicrotask(drainDownloads);});
}
// Limit uploaded texture sizes while retaining mesh UVs, animation tracks and skin weights.
const reducedSources=new WeakSet();
function optimizeModel(asset,url){
 const root=asset.scene||asset;
 const limit=/meteor|katana|sword|staff|shield|blade|pillar|cluster/i.test(url)?512:1024;
 function resizeMap(t){
  const src=t?.source,im=src?.data;
  if(!im||reducedSources.has(src)||!im.width||!im.height||im.data||t.isCompressedTexture)return;
  reducedSources.add(src);
  const ratio=limit/Math.max(im.width,im.height);if(ratio>=1)return;
  try{
   const c=document.createElement('canvas');c.width=Math.max(1,Math.round(im.width*ratio));c.height=Math.max(1,Math.round(im.height*ratio));
   const ctx=c.getContext('2d');ctx.imageSmoothingQuality='high';ctx.drawImage(im,0,0,c.width,c.height);
   src.data=c;t.needsUpdate=true;
  }catch(e){console.warn('Keeping original texture',e);}
 }
 if(asset.isTexture)resizeMap(asset);
 root.traverse?.(o=>{
  if(!o.isMesh)return;
  for(const m of [].concat(o.material||[]))for(const t of Object.values(m))if(t?.isTexture)resizeMap(t);
  const geo=o.geometry;
  if(geo&&!geo.morphAttributes?.tangent&&! [].concat(o.material||[]).some(m=>m.normalMap||m.anisotropy||m.clearcoatNormalMap))geo.deleteAttribute('tangent');
 });
}
async function tracked(loader,url,{optional=false,background=false}={}){
 try{
  const asset=await queueAsset(loader,url,optional);
  optimizeModel(asset,url);
  if(lowMemoryDevice)asset.scene?.traverse(o=>{if(o.isMesh){for(const m of (Array.isArray(o.material)?o.material:[o.material])){if(m?.map){m.map.anisotropy=Math.min(2,renderer.capabilities.getMaxAnisotropy());m.map.needsUpdate=true;}}}});
  return asset;
 }catch(e){if(!optional)loadFailures.push(url);throw e;}
 finally{if(!background){completed++;progress('Preparing assets · '+Math.min(completed,totalAssets)+' / '+totalAssets);}}
}
function worldLoad(loader,url,callback,onProgress,onError){worldJobs.push(tracked(loader,url).then(callback).catch(e=>{loadFailures.push(url);onError?.(e);}));}
const status=document.querySelector('#status'), scene=new T.Scene();scene.background=new T.Color(0x899ba6);scene.fog=new T.Fog(0x899ba6,25,90);
const lowMemoryDevice=/iPad|iPhone|iPod|Android/i.test(navigator.userAgent)||(navigator.platform==='MacIntel'&&navigator.maxTouchPoints>1);const renderer=new T.WebGLRenderer({antialias:true});renderer.setPixelRatio(Math.min(devicePixelRatio,lowMemoryDevice?2:1.5));document.body.prepend(renderer.domElement);const camera=new T.PerspectiveCamera(48,1,.05,150);function resize(){renderer.setSize(innerWidth,innerHeight);camera.aspect=innerWidth/innerHeight;camera.updateProjectionMatrix()}resize();addEventListener('resize',resize);
let FIELD_LIMIT=245;
// Open meadow: one ground plane and a reusable instanced grass mesh.
scene.background.setHex(0xa9c6df);scene.fog=new T.Fog(0xa9c6df,65,220);camera.far=550;camera.updateProjectionMatrix();
renderer.toneMapping=T.ACESFilmicToneMapping;renderer.toneMappingExposure=1.15;
const meadowCanvas=document.createElement('canvas');meadowCanvas.width=meadowCanvas.height=256;const ctx=meadowCanvas.getContext('2d');ctx.fillStyle='#536b32';ctx.fillRect(0,0,256,256);for(let i=0;i<18000;i++){ctx.fillStyle=['#647b39','#405c2b','#778747','#526b35'][i%4];ctx.fillRect(Math.random()*256,Math.random()*256,2,3);}const meadowTex=new T.CanvasTexture(meadowCanvas);meadowTex.colorSpace=T.SRGBColorSpace;meadowTex.wrapS=meadowTex.wrapT=T.RepeatWrapping;meadowTex.repeat.set(100,100);
const ground=new T.Mesh(new T.PlaneGeometry(500,500),new T.MeshStandardMaterial({map:meadowTex,roughness:1}));ground.rotation.x=-Math.PI/2;scene.add(ground);
scene.add(new T.HemisphereLight(0xdceaff,0x677440,2));const sun=new T.DirectionalLight(0xffe7ba,2.2);sun.position.set(-30,50,20);scene.add(sun);const fill=new T.DirectionalLight(0xb8cfff,1.6);fill.position.set(12,8,-10);scene.add(fill);const portraitLight=new T.DirectionalLight(0xfff4e5,1.25);portraitLight.position.set(2,4,5);camera.add(portraitLight,portraitLight.target);scene.add(camera);
const grass=new T.Group();scene.add(grass);const dungeon={update(){}};
const player=new T.Group();scene.add(player);player.position.set(0,0,10);const gl=new GLTFLoader(),fb=new FBXLoader();const issues=[], props=[];let equipment='1',showProps=true,staff,shield,casting=0,blockHeld=false,rigBones;const orb=new T.Mesh(new T.SphereGeometry(.12,16,12),new T.MeshBasicMaterial({color:0xe8baff,transparent:true,opacity:.85}));scene.add(orb);orb.visible=false;function equip(n){if(flaskTime>0)return;if(attacking||rolling||jumping||casting)return;equipment=n;mode='Auto';attackRequested=false;refreshProps();document.querySelector('#equipment').textContent='Equipment: '+({'0':'None','1':'Katanas','2':'Staff','3':'Shield'}[n]);}function refreshProps(){for(const p of props)p.visible=showProps&&p.userData.equipment===equipment;}document.querySelector('#props').onclick=()=>{showProps=!showProps;refreshProps()};document.querySelectorAll('[data-equip]').forEach(b=>b.onclick=()=>equip(b.dataset.equip));const load=async(l,n)=>{status.textContent='Loading '+n;try{return await tracked(l,'assets/'+encodeURIComponent(n)+'?v=3')}catch(e){throw Error(n+': '+e.message)}};const norm=n=>n.replace(/^.*mixamorig[:_]?/i,'').replace(/_\d+$/,'').replace(/[^a-z0-9]/gi,'').toLowerCase();const fading=new Map();let mixer,actions={},active,mode='Auto',yaw=0,front=false;const keys=new Set();let attacking=false,attackElapsed=0,attackRequested=false,comboIndex=0,comboWindow=0,attackName="";const comboNames=[];let jumping=false,jumpRequested=false,jumpElapsed=0,jumpDuration=0,jumpRecovery=0;function requestJump(){if(flaskTime>0||!gameReady||phaseTransition)return;if(!actions.Jump){status.textContent='Jump unavailable: check assets/Jumping.fbx • '+issues.join(' | ');return;}if(mixer&&actions.Jump&&!jumping&&!rolling&&!dead)jumpRequested=true;}function requestAttack(){if(flaskTime>0||!gameReady||phaseTransition)return;if(equipment==='2'){if(mixer&&!casting&&!jumping&&!rolling&&!attacking){startSpell(1);}return;}if(equipment!=='1')return;if(mixer&&comboNames.length&&!jumping&&!rolling&&!rollRequested&&recovery<=0)attackRequested=true;}let rolling=false,rollRequested=false,rollElapsed=0,recovery=0; function requestRoll(){if(flaskTime>0||!gameReady||phaseTransition)return;if(mixer&&actions.Roll&&!casting&&!jumping&&!rolling&&!attacking&&recovery<=0)rollRequested=true;}const rollDir=new T.Vector3(), lastTravel=new T.Vector3(0,0,1); let rollTravel=0; const DODGE_DISTANCE=5.0, SPRINT_SPEED=5.5, DODGE_STARTUP=.12, DODGE_IFRAME_END=.28, DODGE_DURATION=1.0, DODGE_RECOVERY=.35; function dodgeInvulnerable(){return rolling&&rollElapsed>=DODGE_STARTUP&&rollElapsed<DODGE_IFRAME_END;};
addEventListener('keydown',e=>{if(!gameReady||phaseTransition||flaskTime>0)return;if(!e.repeat&&['o','p'].includes(e.key.toLowerCase())){useFlask(e.key.toLowerCase());e.preventDefault();return;}if(!e.repeat&&!keys.has(e.key.toLowerCase())){if(e.key.toLowerCase()==='q')locked=!locked;if(['0','1','2','3'].includes(e.key))equip(e.key);if((e.code==='Space'||e.key===' '||e.key==='Spacebar'||e.keyCode===32))requestJump();if(e.key.toLowerCase()==='i')requestRoll();if(e.key.toLowerCase()==='k')requestAttack();if(e.key.toLowerCase()==='l')startSpell(2);}keys.add(e.key.toLowerCase());if((e.code==='Space'||e.key===' '||e.key==='Spacebar'||e.keyCode===32)||e.key.startsWith('Arrow'))e.preventDefault()});addEventListener('keyup',e=>keys.delete(e.key.toLowerCase()));addEventListener('blur',()=>keys.clear());document.querySelectorAll('[data-key]').forEach(b=>{b.onpointerdown=e=>{b.setPointerCapture(e.pointerId);if(b.dataset.key==='k')requestAttack();if(b.dataset.key==='l')startSpell(2);if(b.dataset.key===' ')requestJump();if(b.dataset.key==='i')requestRoll();keys.add(b.dataset.key)};b.onpointerup=b.onpointercancel=b.onlostpointercapture=()=>keys.delete(b.dataset.key)});document.querySelectorAll('[data-mode]').forEach(b=>b.onclick=()=>{if(b.dataset.mode==='Combo')requestAttack();else if(b.dataset.mode==='Roll')requestRoll();else mode=b.dataset.mode});document.querySelector('#view').onclick=()=>front=!front;const touchMove={active:false,x:0,z:0};let drag=false;renderer.domElement.onpointerdown=e=>{drag=true;renderer.domElement.setPointerCapture(e.pointerId)};renderer.domElement.oncontextmenu=e=>e.preventDefault();renderer.domElement.onpointerup=renderer.domElement.onpointercancel=()=>drag=false;renderer.domElement.onpointermove=e=>{if(drag)yaw-=e.movementX*.008};
const SLASH_DURATION=.44;
function play(n){if(!actions[n]||active===actions[n]&&!n.startsWith('Slash'))return;const next=actions[n];fading.delete(next);next.reset();next.enabled=true;next.setEffectiveWeight(1);next.setEffectiveTimeScale(n==='Roll'?next.getClip().duration/DODGE_DURATION:n==='Jump'?next.getClip().duration/1.0:n.startsWith('Slash')?next.getClip().duration/SLASH_DURATION:1);next.setLoop((n==='Roll'||n==='Jump'||n==='Knockdown'||n==='GetUp'||n.startsWith('Slash'))?T.LoopOnce:T.LoopRepeat,(n==='Roll'||n==='Jump'||n==='Knockdown'||n==='GetUp'||n.startsWith('Slash'))?1:Infinity);next.clampWhenFinished=n==='Roll'||n==='Jump'||n==='Knockdown'||n==='GetUp'||n.startsWith('Slash');next.play();if(active&&active!==next){const fade=(n==='Roll'||active===actions.Roll)?.08:(n.startsWith('Slash')&&active.getClip().name.startsWith('Slash')?.06:(active.getClip().name.startsWith('Slash')?.15:.18));active.crossFadeTo(next,fade,false);fading.set(active,fade);}active=next;status.textContent='Ready • '+n+' • '+Object.keys(actions).join(' / ')+(issues.length?' • '+issues.join(' | '):'')}
async function characterModel(file){
 const scene=await load(fb,file);
 const seen=new Set();
 scene.traverse(o=>{if(o.isMesh)for(const m of [].concat(o.material)){
  if(!m.emissive||seen.has(m))continue;
  seen.add(m);
  if(m.map&&!m.emissiveMap){m.emissiveMap=m.map;m.emissive.setHex(0xffffff);m.emissiveIntensity=.52;}
  else if(m.color)m.emissive.add(m.color.clone().multiplyScalar(.32));
  m.needsUpdate=true;
 }});
 // FBXLoader nests identity joints for each additional skin. Keep their bind matrices intact.
 const duplicates=[];
 scene.traverse(b=>{if(b.isBone&&b.parent?.isBone&&b.name===b.parent.name)duplicates.push(b);});
 duplicates.forEach((b,i)=>b.name='secondarySkin'+i);
 scene.updateMatrixWorld(true);
 return {scene,animations:[]};
}
async function init(){const g=await characterModel('paladin.fbx');const model=g.scene;player.add(model);model.updateMatrixWorld(true);const box=new T.Box3().setFromObject(model),height=box.max.y-box.min.y;model.scale.multiplyScalar(1.8/height);model.updateMatrixWorld(true);const b=new T.Box3().setFromObject(model);model.position.y-=b.min.y;model.updateMatrixWorld(true);recoveryBody=model;recoveryBaseY=model.position.y;model.traverse(o=>{if(o.isSkinnedMesh)recoveryMeshes.push(o);});const bones=new Map();model.traverse(o=>{if(o.isBone)bones.set(norm(o.name),o)});const pendingMixer=new T.AnimationMixer(model);const source=new Map(), targetRest=new Map(); for(const [k,b] of bones) targetRest.set(k,{world:b.getWorldQuaternion(new T.Quaternion()),parent:b.parent.getWorldQuaternion(new T.Quaternion())});try{const ref=await load(fb,'T-Pose (2).fbx');if(ref.animations.length){const rm=new T.AnimationMixer(ref);rm.clipAction(ref.animations[0]).play();rm.setTime(0);rm.update(0);}ref.updateMatrixWorld(true);ref.traverse(o=>{if(o.isBone)source.set(norm(o.name),{world:o.getWorldQuaternion(new T.Quaternion()),parent:o.parent.getWorldQuaternion(new T.Quaternion())})});}catch(e){issues.push(e.message)}
if(!source.size)throw Error('Reference skeleton unavailable');
for(const [name,file] of [['Idle','Idle.fbx'],['Walk','Walking (2).fbx'],['Roll','Running.fbx'],['Sprint','Sprint.fbx'],['Combo','Dual Weapon Combo.fbx'],['Jump','Jumping.fbx'],['Block','Sword And Shield Block Idle.fbx'],['BlockMove','Sword And Shield Strafe.fbx'],['Knockdown','Flying Back Death.fbx'],['GetUp','Standing Up.fbx']]){try{const f=await load(fb,file),clip=f.animations[0];if(!clip)throw Error(file+' has no animation');const tracks=[];
// The roll was recorded travelling sideways relative to the sprint clip.
// Derive its heading from the original hips displacement before discarding translation.
let rollHeading=0;
if(name==='Roll'){
 const root=clip.tracks.find(t=>norm(t.name.slice(0,t.name.lastIndexOf('.')))==='hips'&&t.name.endsWith('.position'));
 if(root){const sample=root.createInterpolant();const start=new T.Vector3().fromArray(sample.evaluate(0));const end=new T.Vector3().fromArray(sample.evaluate(Math.min(2,clip.duration)));const delta=end.sub(start).applyQuaternion(source.get('hips').parent);if(Math.hypot(delta.x,delta.z)>1e-5)rollHeading=Math.atan2(delta.x,delta.z);}
}
for(const tr of clip.tracks){const i=tr.name.lastIndexOf('.'),key=norm(tr.name.slice(0,i)),prop=tr.name.slice(i+1),bone=bones.get(key);if(!bone||prop!=='quaternion')continue;const r=source.get(key);const values=tr.values.slice();if(!r)continue;const dst=targetRest.get(key);const left=dst.parent.clone().invert().multiply(r.parent),right=r.world.clone().invert().multiply(dst.world),q=new T.Quaternion();for(let j=0;j<values.length;j+=4){q.fromArray(values,j).premultiply(left).multiply(right);if(name==='Roll'&&key==='hips'){const correction=dst.parent.clone().invert().multiply(new T.Quaternion().setFromAxisAngle(new T.Vector3(0,1,0),-rollHeading)).multiply(dst.parent);q.premultiply(correction);}q.normalize().toArray(values,j)}tracks.push(new T.QuaternionKeyframeTrack(bone.name+'.quaternion',tr.times,values))}if(!tracks.length)throw Error('No matching bones in '+file);const result=new T.AnimationClip(name,clip.duration,tracks); if(name==='Combo'){const cuts=[0,24,43,60,72,94];for(let i=0;i<cuts.length-1;i++){const label='Slash'+(i+1);actions[label]=pendingMixer.clipAction(T.AnimationUtils.subclip(result,label,cuts[i],cuts[i+1]+1,30));comboNames.push(label);}}else actions[name]=pendingMixer.clipAction(name==='Roll'?T.AnimationUtils.subclip(result,'Roll',0,60,30):name==='Jump'?T.AnimationUtils.subclip(result,'Jump',0,Math.max(2,Math.ceil(result.duration*30/3)),30):result);}catch(e){issues.push(e.message);console.error(e)}}
for(const [side,file] of [['right','katana.glb'],['left','katana (1).glb']]){try{const hand=bones.get(side+'hand');if(!hand)continue;const prop=(await load(gl,file)).scene;const holder=new T.Group();scene.add(holder);holder.add(prop);prop.updateMatrixWorld(true);let bb=new T.Box3().setFromObject(prop),size=bb.getSize(new T.Vector3()),center=bb.getCenter(new T.Vector3());const axis=size.x>size.y&&size.x>size.z?'x':size.z>size.y?'z':'y';const length=size[axis];prop.position.sub(center);const orient=new T.Group();holder.remove(prop);orient.add(prop);holder.add(orient);if(axis==='x')orient.rotation.z=Math.PI/2;if(axis==='z')orient.rotation.x=-Math.PI/2;holder.scale.setScalar(.95/length);holder.position.set(0,0,0);holder.updateMatrixWorld(true);hand.updateWorldMatrix(true,false);const wp=hand.getWorldPosition(new T.Vector3());holder.position.copy(wp);holder.quaternion.copy(hand.getWorldQuaternion(new T.Quaternion()));holder.updateMatrixWorld(true);hand.attach(holder);holder.rotateZ(side==='right'?Math.PI/2:-Math.PI/2); holder.rotateX(Math.PI); holder.translateY(-.34/hand.getWorldScale(new T.Vector3()).y);holder.name=side+' decorative prop';holder.userData.equipment='1';props.push(holder);holder.visible=true;}catch(e){issues.push(e.message);console.error(e)}}
rigBones=bones;for(const [id,file,side,height] of [['2','void_staff.glb','right',1.65],['3','shield.glb','left',.65]]){try{const hand=bones.get(side+'hand');if(!hand)throw Error('Missing hand');const mesh=(await load(gl,file)).scene;const holder=new T.Group(), pivot=new T.Group();holder.add(pivot);pivot.add(mesh);scene.add(holder);holder.updateMatrixWorld(true);const bb=new T.Box3().setFromObject(mesh);mesh.position.sub(bb.getCenter(new T.Vector3()));if(id==='2'){const axis=new T.Vector3(-.63694,.586934,-.159116).sub(new T.Vector3(.62,-.69,.17)).normalize();pivot.quaternion.setFromUnitVectors(axis,new T.Vector3(0,1,0));}else pivot.rotation.y=Math.PI/2;holder.updateMatrixWorld(true);const bounds=new T.Box3().setFromObject(pivot),size=bounds.getSize(new T.Vector3());holder.scale.setScalar(height/Math.max(size.x,size.y,size.z));if(id==='2'){const tip=new T.Object3D();tip.position.set(-.63694,.586934,-.159116).sub(bb.getCenter(new T.Vector3()));pivot.add(tip);holder.userData.tip=tip;}else pivot.position.z=.12;holder.position.copy(hand.getWorldPosition(new T.Vector3()));holder.quaternion.copy(player.getWorldQuaternion(new T.Quaternion()));holder.updateMatrixWorld(true);if(id!=='2')hand.attach(holder);holder.userData.equipment=id;holder.userData.hand=hand;holder.userData.base=holder.quaternion.clone();holder.userData.pivot=pivot;holder.userData.bounds=bounds.clone();props.push(holder);if(id==='2')staff=holder;else shield=holder;}catch(e){issues.push(e.message)}}refreshProps();mixer=pendingMixer;play('Idle');status.textContent='YBot loaded • '+Object.keys(actions).join(' / ')+(issues.length?' • '+issues.join(' | '):'');}
const gripRestore=new Map();
let spellType=0, spellDuration=0, released=false, spellCooldown=0;
const magic=[], summoned=[], castRestore=new Map();
const blueMat=new T.MeshBasicMaterial({color:0x75ddff}), purpleMat=new T.MeshBasicMaterial({color:0xb879ff,transparent:true,opacity:.7});
const rockGeo=new T.IcosahedronGeometry(.23,1), rockMat=new T.MeshStandardMaterial({color:0x4a3b61,roughness:.85,emissive:0x421d70,emissiveIntensity:.7});
const sparkGeo=new T.SphereGeometry(.035,6,4), coreGeo=new T.SphereGeometry(.09,12,8), ringGeo=new T.TorusGeometry(.29,.018,6,24);
function startSpell(type){if(flaskTime>0||phaseTransition||!gameReady)return;if(dead)return;if(equipment!=='2'||!staff||!mixer||casting||spellCooldown||jumping||rolling||attacking||rollRequested||jumpRequested)return;const cost=type===1?10:25;if(mp<cost)return;mp-=cost;refreshCombat();spellType=type;spellDuration=type===1?.72:1.15;casting=spellDuration;released=false;mode='Auto';}
const spellPool={1:[],2:[]};
function buildSpell(type){const g=new T.Group();if(type===1){const core=new T.Mesh(coreGeo,blueMat);core.scale.set(1,1,2.8);g.add(core);}else{g.add(new T.Mesh(rockGeo,rockMat));for(let i=0;i<2;i++){const ring=new T.Mesh(ringGeo,purpleMat);ring.rotation.set(i*1.2,.6,i);g.add(ring);}}return g;}
function effect(type){const g=spellPool[type].pop()||buildSpell(type);g.rotation.set(0,0,0);g.scale.setScalar(1);scene.add(g);return g;}
function releaseSpell(g,type){scene.remove(g);if(type===1||type===2)spellPool[type].push(g);else if(type===0)sparkPool.push(g);}
const sparkPool=[];
function launch(g,dir,type){g.quaternion.setFromUnitVectors(new T.Vector3(0,0,1),dir);magic.push({g,dir:dir.clone(),type,life:2.2,trail:0});}
function updateMagic(dt){for(let i=magic.length-1;i>=0;i--){const m=magic[i];m.life-=dt;if(m.life<=0||(m.type!==0&&(Math.abs(m.g.position.x)>FIELD_LIMIT||Math.abs(m.g.position.z)>FIELD_LIMIT))){releaseSpell(m.g,m.type);magic.splice(i,1);continue;}if(m.type===0){m.g.scale.setScalar(Math.max(.01,m.life/.25));continue;}const start=m.g.position.clone(),distance=dt*(m.type===1?19:12);m.g.position.addScaledVector(m.dir,distance);if(!bossDefeated&&bossContact(start,m.g.position,m.type===1?.18:.32)){damageBoss(m.type===1?65:45);releaseSpell(m.g,m.type);magic.splice(i,1);continue;}if(m.type===2)m.g.rotateZ(dt*3);m.trail+=dt;if(m.trail>.035){m.trail=0;const spark=sparkPool.pop()||new T.Mesh(sparkGeo,blueMat);spark.material=m.type===1?blueMat:purpleMat;spark.scale.setScalar(1);spark.position.copy(m.g.position).add(new T.Vector3((Math.random()-.5)*.18,(Math.random()-.5)*.18,(Math.random()-.5)*.18));scene.add(spark);magic.push({g:spark,type:0,life:.25});}}}
function castPose(){if(!casting)return;const u=1-casting/spellDuration;const e=Math.min(1,u/.3,(1-u)/.28);for(const [name,axis,angle] of [['rightarm','z',-.65],['rightforearm','x',spellType===1?1.05:1.4],['rightarm','x',spellType===1?-.65:-1.1]]){const b=rigBones.get(name);if(!b)continue;if(!castRestore.has(b))castRestore.set(b,b.quaternion.clone());b[axis==='x'?'rotateX':'rotateZ'](angle*e);}}
function spellEffects(){orb.visible=false;if(!casting||!staff)return;const u=1-casting/spellDuration,tip=staff.userData.tip.getWorldPosition(new T.Vector3()),dir=new T.Vector3(0,0,1).applyQuaternion(player.quaternion);if(spellType===1){if(u<.55){orb.visible=true;orb.material.color.setHex(0x75ddff);orb.position.copy(tip);orb.scale.setScalar(.3+u*1.2);}else if(!released){const g=effect(1);g.position.copy(tip);launch(g,dir,1);released=true;}}else{if(!released&&u>.16){while(summoned.length<3)summoned.push(effect(2));for(let i=0;i<3;i++){const a=(i-1)*1.05;const g=summoned[i];g.position.copy(player.position).add(new T.Vector3(a,2.05+Math.sin(u*8+i)*.12,.35).applyQuaternion(player.quaternion));g.rotateY(.04);}if(u>.62){for(const g of summoned)launch(g,dir,2);summoned.length=0;released=true;}}}}

function restoreStaffGrip(){for(const [b,q] of gripRestore)b.quaternion.copy(q);gripRestore.clear();}
function staffGrip(hand){
 const pos=b=>b.getWorldPosition(new T.Vector3());
 const mid=rigBones.get('righthandmiddle1'), index=rigBones.get('righthandindex1'), pinky=rigBones.get('righthandpinky1');
 if(!mid||!index||!pinky)return pos(hand);
 const along=pos(mid).sub(pos(hand)).normalize();
 const across=pos(index).sub(pos(pinky)).normalize();
 const normal=new T.Vector3().crossVectors(along,across).normalize();
 const inward=player.getWorldPosition(new T.Vector3()).sub(pos(hand));inward.y=0;
 if(normal.dot(inward)<0)normal.negate();
 const palm=pos(hand).lerp(pos(mid),.72).addScaledVector(normal,.025);
 for(const finger of ['index','middle','ring','pinky','thumb'])for(let i=1;i<=3;i++){
  const b=rigBones.get('righthand'+finger+i);if(!b)continue;
  const child=rigBones.get('righthand'+finger+(i+1))||b.children.find(c=>c.isBone);if(!child)continue;
  const dir=pos(child).sub(pos(b)).normalize();
  const toward=finger==='thumb'?palm.clone().sub(pos(b)).normalize():normal;
  const axis=new T.Vector3().crossVectors(dir,toward);if(axis.lengthSq()<1e-8)continue;axis.normalize();
  axis.applyQuaternion(b.getWorldQuaternion(new T.Quaternion()).invert());
  gripRestore.set(b,b.quaternion.clone());b.rotateOnAxis(axis,finger==='thumb'?.24:[.48,.68,.42][i-1]);b.updateWorldMatrix(true,true);
 }
 return palm;
}
function alignEquipment(dt){
 const pq=player.getWorldQuaternion(new T.Quaternion());
 const up=new T.Vector3(0,1,0), forward=new T.Vector3(0,0,1).applyQuaternion(pq);
 for(const obj of [staff,shield]){if(!obj||!obj.visible)continue;
 const hand=obj.userData.hand, side=obj===staff?'right':'left';
 if(obj!==staff)for(const finger of ['index','middle','ring','pinky'])for(let i=1;i<=3;i++){const b=rigBones.get(side+'hand'+finger+i);if(b&&active?.getClip().tracks.some(t=>t.name===b.name+'.quaternion'))b.rotateZ((side==='right'?1:-1)*.35);}

 const knuckle=rigBones.get(side+'handmiddle1');
 const grip=hand.getWorldPosition(new T.Vector3());if(knuckle)grip.lerp(knuckle.getWorldPosition(new T.Vector3()),.65);
 const q=pq.clone();
 if(obj===staff){const tilt=casting>0?(spellType===1?1.25:-.38)*Math.sin(Math.PI*(1-casting/spellDuration)):0; q.multiply(new T.Quaternion().setFromAxisAngle(new T.Vector3(1,0,0),tilt));}
 else {const blocking=keys.has('k')&&!rolling&&!jumping; q.multiply(new T.Quaternion().setFromAxisAngle(new T.Vector3(0,1,0),blocking?0:Math.PI/2));}
 const pivot=obj.userData.pivot;const bounds=obj.userData.bounds;
 // Position the normalized model around the palm rather than the wrist.
 pivot.position.set(0,0,0);
 if(obj===staff){
   // Staff stays in scene coordinates, independent of inherited bone scale.
   const palm=staffGrip(hand);
   obj.position.copy(palm);obj.quaternion.copy(q);
   obj.updateWorldMatrix(true,true);
   continue;
 }
 else {grip.addScaledVector(new T.Vector3(0,0,1).applyQuaternion(q),.09);}
 obj.position.copy(hand.worldToLocal(grip));
 obj.quaternion.copy(hand.getWorldQuaternion(new T.Quaternion()).invert().multiply(q));
 }
}

// Rhaum encounter preview: existing fantasy animation clips.
const boss=new T.Group();scene.add(boss);boss.position.set(0,0,-10);
let bossMixer,bossAction,bossTimer=0,bossSlamDuration=3.9,bossState='',bossCooldown=0,lastMove="", moveHistory=[], chainCount=0, extraWindup=1.2, extraDuration=2, extraFired=false, hitGrace=0;
const bossActions={};
const lockDot=new T.Mesh(new T.RingGeometry(.09,.14,32),new T.MeshBasicMaterial({color:0xffffff,depthTest:false,depthWrite:false,side:T.DoubleSide}));scene.add(lockDot);lockDot.renderOrder=110;lockDot.visible=false;
let locked=true;
function lockYaw(){if(!locked)return;const dx=player.position.x-boss.position.x,dz=player.position.z-boss.position.z;if(Math.hypot(dx,dz)>.15)yaw=Math.atan2(dx,dz);}

const slamStart=new T.Vector3(),slamTarget=new T.Vector3();
function bossPlay(name,once=false){const a=bossActions[name];if(!a||bossState===name&&!once)return;const old=bossAction;bossState=name;bossAction=a;a.reset().setEffectiveWeight(1).setEffectiveTimeScale(name.startsWith("Heavy")?1:1);a.setLoop(once?T.LoopOnce:T.LoopRepeat,once?1:Infinity);a.clampWhenFinished=once;a.play();if(old&&old!==a)old.crossFadeTo(a,.18,false);bossTimer=once?a.getClip().duration:0;if(name==='Infernal Slam'){a.setEffectiveTimeScale(0);bossTimer=bossSlamDuration;slamStart.copy(boss.position);slamTarget.set(player.position.x,0,player.position.z);marker.position.set(slamTarget.x,.018,slamTarget.z);warning.visible=true;}else boss.position.y=0;}
const bossZones=[];
function bossContact(a,b,r){const center=boss.position.clone().add(new T.Vector3(0,1.65,0));const ab=b.clone().sub(a);const t=T.MathUtils.clamp(center.clone().sub(a).dot(ab)/Math.max(.00001,ab.lengthSq()),0,1);const q=a.clone().addScaledVector(ab,t);return Math.hypot(q.x-center.x,q.z-center.z)<=.90+r&&q.y>=boss.position.y-r&&q.y<=boss.position.y+3.7+r;}
let iceBossAsset,activeBossPivot,embeddedSword;
let bossGrip=null;
function makeBossGrip(hand){
 const local=(name)=>{let found;hand.traverse(b=>{if(b.isBone&&norm(b.name)===name)found=b;});return found?hand.worldToLocal(found.getWorldPosition(new T.Vector3())):null;};
 hand.updateWorldMatrix(true,true);
 const index=local('righthandindex1'),pinky=local('righthandpinky1'),middle=local('righthandmiddle1');
 if(!index||!pinky||!middle)return null;
 const axis=index.clone().sub(pinky).normalize();
 const palm=middle.clone().multiplyScalar(.65);
 return {palm,axis,rotation:new T.Quaternion().setFromUnitVectors(new T.Vector3(0,1,0),axis)};
}
function alignEmbeddedGrip(root,hand,grip){
 if(!root||!grip)return;
 root.updateWorldMatrix(true,true);
 const inv=root.matrixWorld.clone().invert(),box=new T.Box3();
 root.traverse(o=>{if(o.isMesh&&o.geometry){o.geometry.computeBoundingBox();box.union(o.geometry.boundingBox.clone().applyMatrix4(inv.clone().multiply(o.matrixWorld)));}});
 if(box.isEmpty())return;
 const size=box.getSize(new T.Vector3()),center=box.getCenter(new T.Vector3());
 const k=size.x>size.y&&size.x>size.z?'x':size.y>size.z?'y':'z';
 const axis=new T.Vector3();axis[k]=center[k]>=0?1:-1;
 const current=axis.clone().multiply(root.scale).applyQuaternion(root.quaternion).normalize();
 root.quaternion.premultiply(new T.Quaternion().setFromUnitVectors(current,grip.axis));
 const handle=center.clone();handle[k]=axis[k]>0?box.min[k]+size[k]*.10:box.max[k]-size[k]*.10;
 root.position.copy(grip.palm).sub(handle.multiply(root.scale).applyQuaternion(root.quaternion));
}

async function initBoss(){const [ice,bot]=await Promise.all([tracked(gl,'assets/ice-blade.glb'),characterModel('maw.fbx')]);
const model=bot.scene;model.updateMatrixWorld(true);const bones=new Map(),source=new Map(),rest=new Map();model.traverse(o=>{if(o.isBone)bones.set(norm(o.name),o)});for(const [k,o] of bones)rest.set(k,{world:o.getWorldQuaternion(new T.Quaternion()),parent:o.parent.getWorldQuaternion(new T.Quaternion())});bot.animations=await bossAnimationClips(bones); await initNineBlades();
const sword=ice.scene.getObjectByName('EmbeddedIceSword'),hand=bones.get('righthand');if(!sword||!hand)throw Error('Prototype sword or hand missing');ice.scene.updateMatrixWorld(true);const oldHand=sword.parent,oldScale=oldHand.getWorldScale(new T.Vector3()),newScale=hand.getWorldScale(new T.Vector3());const copy=sword.clone(true);const oldHeight=1.8998879599571228;const newHeight=new T.Box3().setFromObject(model).getSize(new T.Vector3()).y;const ratio=newHeight/oldHeight;copy.position.multiply(oldScale).multiplyScalar(ratio).divide(newScale);copy.scale.multiply(oldScale).multiplyScalar(ratio*BOSS_SWORD_SCALE).divide(newScale);hand.add(copy);iceBossAsset=bot;installBoss(bot);embeddedSword.visible=false;bossPlay('Awakening',true);document.querySelector('#bossHud').hidden=true;}
function installBoss(g){if(activeBossPivot){bossMixer.stopAllAction();bossMixer.uncacheRoot(bossMixer.getRoot());boss.remove(activeBossPivot);}bossZones.length=0;for(const k of Object.keys(bossActions))delete bossActions[k];bossAction=null;bossState='';swordHand=swordArm=swordFore=null;swordRestore.clear();const model=g.scene;model.updateMatrixWorld(true);embeddedSword=model.getObjectByName("EmbeddedIceSword");const embeddedParent=embeddedSword?.parent;if(embeddedSword)embeddedSword.removeFromParent();const b=new T.Box3().setFromObject(model),size=b.getSize(new T.Vector3()),center=b.getCenter(new T.Vector3());const scale=8.86/size.y;if(!Number.isFinite(scale)||scale<=0)throw Error('Invalid boss bounds');const pivot=new T.Group();pivot.scale.setScalar(scale);model.position.sub(new T.Vector3(center.x,b.min.y,center.z));pivot.add(model);boss.add(pivot);activeBossPivot=pivot;model.traverse(o=>{if(o.isMesh&&o.geometry){o.geometry.computeBoundingBox();bossZones.push(o);}});model.traverse(o=>{if(o.isBone&&norm(o.name)==='righthand')swordHand=o;if(o.isBone&&norm(o.name)==='rightarm')swordArm=o;if(o.isBone&&norm(o.name)==='rightforearm')swordFore=o;});if(embeddedSword){if(!embeddedParent)throw Error("Embedded sword parent missing");embeddedParent.add(embeddedSword);swordHand=embeddedParent;}bossGrip=swordHand?makeBossGrip(swordHand):null;if(embeddedSword)alignEmbeddedGrip(embeddedSword,swordHand,bossGrip);bossMixer=new T.AnimationMixer(model);for(const clip of g.animations)bossActions[clip.name]=bossMixer.clipAction(clip);for(const name of ['Idle test','Heavy walk v2','Heavy run v3','Infernal Slam','Hellfire Burst','Awakening'])if(!bossActions[name])throw Error('Missing boss animation: '+name);}
// Fantasy encounter effects, independent of the character rig.
const warning=new T.Group();scene.add(warning);warning.visible=false;
const bossRingGeo=new T.RingGeometry(.86,1,64), bossDiscGeo=new T.CircleGeometry(1,64);
function groundMark(radius){const g=new T.Group();for(const [geo,opacity] of [[bossDiscGeo,.32],[bossRingGeo,.95]]){const m=new T.Mesh(geo,new T.MeshBasicMaterial({color:0xff2233,transparent:true,opacity,depthWrite:false,depthTest:true,side:T.DoubleSide}));m.rotation.x=-Math.PI/2;m.renderOrder=100;g.add(m);}g.scale.set(radius,1,radius);g.position.y=.018;return g;}
const marker=groundMark(2.4);warning.add(marker);
let extraMove='',extraTime=0,extraMarks=[],effects=[],bossProjectiles=[],bossWaves=[],playerHP=100,hitFlash=0;
const hp=document.createElement('div');Object.assign(hp.style,{position:'fixed',left:'20px',top:'20px',width:'150px',height:'8px',background:'#38191c',zIndex:5,pointerEvents:'none',border:'1px solid #a78a75'});const hpFill=document.createElement('div');Object.assign(hpFill.style,{height:'100%',width:'100%',background:'#b42b39'});hp.append(hpFill);document.body.append(hp);hp.hidden=true;
let mp=100,bossHP=8000,bossDefeated=false,introTime=0,introActive=false,slashHit=false;
const combatHUD=document.createElement('div');Object.assign(combatHUD.style,{position:'fixed',left:'20px',top:'35px',width:'150px',color:'white',font:'12px sans-serif',zIndex:8,pointerEvents:'none'});combatHUD.innerHTML='<div id="mpText"></div><div style="background:#18223c;height:8px"><div id="mpFill" style="background:#558cff;height:100%"></div></div>';document.body.append(combatHUD);combatHUD.hidden=true;
const bossReadout=document.createElement('div');Object.assign(bossReadout.style,{position:'fixed',bottom:'36px',left:'15%',width:'70%',textAlign:'center',color:'white',font:'16px serif',zIndex:8,pointerEvents:'none'});bossReadout.innerHTML='<div id="bossText"></div><div style="background:#30191a;height:10px"><div id="bossFill" style="background:#a52c35;height:100%"></div></div>';document.body.append(bossReadout);bossReadout.hidden=true;
function refreshCombat(){document.querySelector('#mpText').textContent='Magic '+mp+' / 100';document.querySelector('#mpFill').style.width=mp+'%';document.querySelector('#bossText').textContent=bossDefeated?'RHAUM DEFEATED':(frostActive?'Rhaum — The Frostbound Colossus':'Rhaum — The Hellforged Colossus');document.querySelector('#bossFill').style.width=(bossHP/80)+'%';}
function damageBoss(amount){if(bossDefeated)return;if(adaptive.action?.kind==='roll'&&bossAction){const u=bossAction.time/bossAction.getClip().duration;if(u>.12&&u<.72)return;}if(phaseTransition)return;bossHP=Math.max(0,bossHP-amount);if(!phaseTwo&&bossHP<=4000){bossHP=4000;beginAwakening();refreshCombat();return;}if(!bossHP){bossDefeated=true;clearFireSpells();breath=null;hideBreathNotice();flameSword.visible=false;if(aura)aura.mesh.visible=false;warning.visible=false;clearMarks();extraMove='';if(charge){scene.remove(charge.mark);charge.mark.children.forEach(m=>m.material.dispose());boss.remove(charge.aura);charge.aura.geometry.dispose();charge.aura.material.dispose();charge=null;}for(const p of bossProjectiles){scene.remove(p.g);p.g.geometry.dispose();p.g.material.dispose();}bossProjectiles=[];for(const w of bossWaves){scene.remove(w.g);w.g.children.forEach(m=>m.material.dispose());}bossWaves=[];bossPlay('Idle test');bossTimer=0;}refreshCombat();}
let dead=false;
let flaskTime=0,flaskKind='',redCharges=5,blueCharges=5,flaskNotice='',flaskNoticeTime=0;
const flaskHUD=document.createElement('div');flaskHUD.style.cssText='margin-top:10px;display:grid;gap:5px;text-shadow:0 1px 3px black';
flaskHUD.innerHTML='<button id="redFlask" style="pointer-events:auto;background:#49232a;color:#ffd9d9;border:1px solid #b76a68;padding:6px;text-align:left"></button><button id="blueFlask" style="pointer-events:auto;background:#203658;color:#d6e8ff;border:1px solid #7196d0;padding:6px;text-align:left"></button><div id="flaskStatus" style="min-height:16px;color:#ffe4b1"></div><div style="height:4px;background:#333"><div id="flaskProgress" style="height:100%;width:0;background:#eac17d"></div></div>';combatHUD.append(flaskHUD);
const redButton=flaskHUD.querySelector('#redFlask'),blueButton=flaskHUD.querySelector('#blueFlask');redButton.onclick=()=>useFlask('o');blueButton.onclick=()=>useFlask('p');
const flaskGlow=new T.Mesh(new T.SphereGeometry(.55,16,12),new T.MeshBasicMaterial({color:0xff5555,transparent:true,opacity:.3,depthWrite:false,blending:T.AdditiveBlending}));scene.add(flaskGlow);flaskGlow.visible=false;
function flaskUI(){redButton.textContent='[O] Crimson Flask  ×'+redCharges;blueButton.textContent='[P] Cerulean Flask  ×'+blueCharges;redButton.disabled=!redCharges||flaskTime>0;blueButton.disabled=!blueCharges||flaskTime>0;flaskHUD.querySelector('#flaskStatus').textContent=flaskTime>0?'Using flask…':flaskNotice;flaskHUD.querySelector('#flaskProgress').style.width=(flaskTime>0?100*(1-flaskTime/1.5):0)+'%';}
function useFlask(kind){if(!gameReady||dead||phaseTransition||flaskTime>0||casting||rolling||jumping||attacking||recovery>0||rollRequested||jumpRequested||attackRequested)return;if(kind==='o'?(redCharges<=0||playerHP>=100):(blueCharges<=0||mp>=100))return;flaskKind=kind;flaskTime=1.5;keys.clear();mode='Auto';play('Idle');flaskGlow.material.color.set(kind==='o'?0xff4545:0x4488ff);flaskGlow.visible=true;flaskUI();}
function cancelFlask(){if(!flaskTime)return;flaskTime=0;flaskGlow.visible=false;flaskNotice='Interrupted';flaskNoticeTime=1.5;flaskUI();}
function updateFlask(dt){if(flaskNoticeTime>0){flaskNoticeTime-=dt;if(flaskNoticeTime<=0){flaskNotice='';flaskUI();}}if(!flaskTime)return;keys.clear();attackRequested=rollRequested=jumpRequested=false;flaskGlow.position.copy(player.position).add(new T.Vector3(0,1,0));flaskGlow.scale.setScalar(1+.35*Math.sin(flaskTime*12));flaskTime=Math.max(0,flaskTime-dt);if(!flaskTime){if(flaskKind==='o'){redCharges--;playerHP=Math.min(100,playerHP+60);hpFill.style.width=playerHP+'%';}else{blueCharges--;mp=Math.min(100,mp+60);}refreshCombat();flaskGlow.visible=false;flaskNotice='Restored';flaskNoticeTime=1.5;cue(flaskKind==='o'?440:660,.25);}flaskUI();}
flaskUI();
const deathScreen=document.createElement('div');Object.assign(deathScreen.style,{position:'fixed',inset:'0',zIndex:'9999',background:'rgba(0,0,0,.85)',display:'none',alignItems:'center',justifyContent:'center',flexDirection:'column',gap:'28px'});const deathTitle=document.createElement('div');deathTitle.textContent='YOU DIED';Object.assign(deathTitle.style,{color:'#b52a25',font:'bold 64px Georgia',letterSpacing:'8px'});const retry=document.createElement('button');retry.textContent='Retry encounter';retry.onclick=()=>location.reload();deathScreen.append(deathTitle,retry);document.body.append(deathScreen);
function fantasyHit(x,z,r,amount){if(debugPaused||dead||bossDefeated)return;if(!dodgeInvulnerable()&&hitGrace<=0&&player.position.y<1.1&&Math.hypot(player.position.x-x,player.position.z-z)<r){applyPlayerHit(amount);}}
let knockTime=0, knockStage=0, kickSlide=0, kickDX=0, kickDZ=0, kickCooldown=0;
let recoveryBody, recoveryMeshes=[], recoveryBaseY=0;
const recoveryVertex=new T.Vector3();
function groundRecoveryPose(){if(!recoveryBody)return;recoveryBody.position.y=recoveryBaseY;player.position.y=0;player.updateMatrixWorld(true);let low=Infinity;for(const mesh of recoveryMeshes){mesh.skeleton.update();const p=mesh.geometry.attributes.position;for(let i=0;i<p.count;i++){mesh.getVertexPosition(i,recoveryVertex);mesh.localToWorld(recoveryVertex);low=Math.min(low,recoveryVertex.y);}}if(Number.isFinite(low))recoveryBody.position.y+=.015-low;player.updateMatrixWorld(true);}

function applyPlayerHit(amount){if(knockTime>0)return;amount*=1+(adaptive.level-1)*.10;if(debugPaused||dead||bossDefeated||dodgeInvulnerable()||hitGrace>0)return;const blocked=equipment==='3'&&shield&&keys.has('k')&&!jumping&&!rolling&&recovery<=0;hitGrace=.25;cancelFlask();playerHP=Math.max(0,playerHP-(blocked?amount*.3:amount));hpFill.style.width=playerHP+'%';hitFlash=.25;if(!playerHP){dead=true;clearBreathAttack();clearNine();clearNewMagic();hideBreathNotice();gameReady=false;keys.clear();deathScreen.style.display='flex';}}
// Pooled animated fire sprites and volcanic debris, separate from warning markers.
const fireCanvas=document.createElement('canvas');fireCanvas.width=fireCanvas.height=64;const fc=fireCanvas.getContext('2d');const fg=fc.createRadialGradient(32,32,0,32,32,32);for(const [p,c] of [[0,'#ffffee'],[.18,'#ffdc62'],[.42,'#ff7719'],[.7,'#e52c0066'],[1,'#ff220000']])fg.addColorStop(p,c);fc.fillStyle=fg;fc.fillRect(0,0,64,64);const fireTex=new T.CanvasTexture(fireCanvas);fireTex.colorSpace=T.SRGBColorSpace;
const firePool=[],fireLive=[],meteorGeo=new T.DodecahedronGeometry(.65,1),meteorMat=new T.MeshStandardMaterial({color:0x39241b,emissive:0xff4600,emissiveIntensity:.65,roughness:1});
function fireParticle(pos,size,life,velocity){if(fireLive.length>=(lowMemoryDevice?240:480))return;let p=firePool.pop();if(!p){const m=new T.SpriteMaterial({map:fireTex,transparent:true,depthWrite:false,blending:T.AdditiveBlending});p={g:new T.Sprite(m),v:new T.Vector3()};scene.add(p.g);}p.g.visible=true;p.g.position.copy(pos);p.g.scale.setScalar(size);p.g.material.opacity=1;p.g.material.rotation=Math.random()*6.28;p.v.copy(velocity);p.life=p.max=life;p.size=size;fireLive.push(p);}
function warmMobileFire(){if(!lowMemoryDevice)return;for(let i=0;i<240;i++){const m=new T.SpriteMaterial({map:fireTex,transparent:true,depthWrite:false,blending:T.AdditiveBlending});const g=new T.Sprite(m);g.visible=false;scene.add(g);firePool.push({g,v:new T.Vector3()});}}
function fireBurst(x,z,r){for(let i=0;i<32;i++){const a=Math.random()*6.28,k=Math.random()*r;fireParticle(new T.Vector3(x+Math.cos(a)*k,.15,z+Math.sin(a)*k),.7+Math.random()*1.5,.55+Math.random()*.8,new T.Vector3(Math.cos(a)*2,2+Math.random()*5,Math.sin(a)*2));}}
function updateFire(dt){for(let i=fireLive.length-1;i>=0;i--){const p=fireLive[i];p.life-=dt;if(p.life<=0){p.g.visible=false;firePool.push(p);fireLive[i]=fireLive[fireLive.length-1];fireLive.pop();continue;}p.g.position.addScaledVector(p.v,dt);p.g.material.opacity=Math.min(1,p.life/p.max*2);p.g.scale.setScalar(p.size*(1+.6*(1-p.life/p.max)));}}
function fireTrail(pos,size=1){fireParticle(pos,size,.35+Math.random()*.25,new T.Vector3((Math.random()-.5)*1.5,1.5,(Math.random()-.5)*1.5));}
function meteorVisual(g,t){if(!g.userData.rock){const m=new T.Mesh(meteorGeo,meteorMat);scene.add(m);g.userData.rock=m;}const m=g.userData.rock;m.position.set(g.position.x,Math.max(.65,15*t*t),g.position.z);m.rotateX(.12);m.rotateZ(.08);fireTrail(m.position,2.4);}
function removeMeteor(g){if(g.userData.rock){scene.remove(g.userData.rock);g.userData.rock=null;}}

function pulse(x,z,r){fireBurst(x,z,r);const g=groundMark(1);g.position.set(x,.024,z);scene.add(g);effects.push({g,t:0,r});}
function clearMarks(){for(const g of extraMarks)removeMeteor(g);for(const g of extraMarks){scene.remove(g);g.traverse(o=>{if(o.isMesh)o.material.dispose();});}extraMarks=[];}
function addMark(x,z,r,delay){const g=groundMark(r*(phaseTwo?1.2:1));g.position.set(T.MathUtils.clamp(x,-FIELD_LIMIT,FIELD_LIMIT),.018,T.MathUtils.clamp(z,-FIELD_LIMIT,FIELD_LIMIT));g.userData.delay=delay;scene.add(g);extraMarks.push(g);}
const catMoves=["Meteor Apocalypse","Volcanic Cataclysm","Crimson Eclipse","Hellstorm"];let finalAwakened=false;
function startExtra(name){extraMove=name;extraTime=0;extraFired=false;extraWindup=(phaseTwo?1.05:1.2)+Math.random()*.6;cue(160,.22);extraDuration=extraWindup+1.05;bossPlay('Hellfire Burst',true);bossTimer=0;bossAction.setEffectiveTimeScale(bossAction.getClip().duration/extraDuration);const x=player.position.x,z=player.position.z;const angle=Math.random()*Math.PI*2;
if(catMoves.includes(name)){const count=name==='Meteor Apocalypse'?14:10;extraWindup=1.7;extraDuration=extraWindup+count*.32+1.1;for(let i=0;i<count;i++){const a=angle+i*2.399,r=i===0?0:3+Math.sqrt(i)*2;addMark(x+Math.cos(a)*r,z+Math.sin(a)*r,2.5,extraWindup+i*.32);}}else if(name==='Eruption'||name==='Meteor Rain'||name==='Magma Eruption'||name==='Volcanic Storm'){const count=(name==='Meteor Rain'||name==='Volcanic Storm')?7:3;for(let i=0;i<count;i++){const a=angle+i*2.4,r=i===0?0:2.7+i*.35;addMark(x+Math.cos(a)*r,z+Math.sin(a)*r,1.65,extraWindup+i*.18);}extraDuration+=count*.18;}
else if(name==='Flame Trail'){for(let i=1;i<=6;i++)addMark(T.MathUtils.lerp(boss.position.x,x,i/6),T.MathUtils.lerp(boss.position.z,z,i/6),1.5,extraWindup+i*.12);extraDuration+=.72;}
else if(name==='Ring Prison'){for(let i=0;i<8;i++){const a=angle+i*Math.PI/4;addMark(x+Math.cos(a)*3.5,z+Math.sin(a)*3.5,1.45,extraWindup);}addMark(x,z,2,extraWindup+.65);extraDuration+=.65;}
else if(name==='Infernal Blade')addMark(boss.position.x,boss.position.z,4.5,extraWindup);else if(name==='Hellfire Burst')addMark(boss.position.x,boss.position.z,3.7,extraWindup);
else addMark(boss.position.x,boss.position.z,1.3,extraWindup);
}
let reactionCooldown=0;
let audioCtx;function cue(hz,duration){try{if(!audioCtx||audioCtx.state!=="running")return;const o=audioCtx.createOscillator(),g=audioCtx.createGain(),t=audioCtx.currentTime;o.type="triangle";o.frequency.setValueAtTime(hz,t);o.frequency.exponentialRampToValueAtTime(hz*.5,t+duration);g.gain.setValueAtTime(.055,t);g.gain.exponentialRampToValueAtTime(.001,t+duration);o.connect(g);g.connect(audioCtx.destination);o.start();o.stop(t+duration);}catch(e){}}
addEventListener("keydown",()=>{try{audioCtx ||= new (window.AudioContext||window.webkitAudioContext)();audioCtx.resume();}catch(e){}},{once:true});
function restBoss(){bossPlay('Idle test');if(chainCount<3&&Math.random()<.7){chainCount++;bossCooldown=.65+Math.random()*.45;}else{chainCount=0;bossCooldown=(finalAwakened?.45:1.1)+Math.random()*.6;}}
function spawnVolley(count){const origin=boss.position.clone().add(new T.Vector3(0,1.6,0));const dir=player.position.clone().add(new T.Vector3(0,.8,0)).sub(origin).normalize();for(let i=0;i<count;i++){const g=new T.Mesh(new T.SphereGeometry(.32,12,8),new T.MeshBasicMaterial({color:0xffb32b}));g.position.copy(origin);scene.add(g);bossProjectiles.push({g,dir:dir.clone().applyAxisAngle(new T.Vector3(0,1,0),(i-(count-1)/2)*.19),life:3});}}
function spawnWave(){const g=groundMark(1);g.children[0].visible=false;g.position.set(boss.position.x,.018,boss.position.z);scene.add(g);const crescent=extraMove==='Flame Crescent';if(crescent)g.visible=false;bossWaves.push({g,r:1,hit:false,crescent,angle:Math.atan2(player.position.x-boss.position.x,player.position.z-boss.position.z),damage:extraMove==='Twin Wave'?50:60});}

let charge=null;
function startCharge(){
 const from=boss.position.clone(),to=player.position.clone();to.y=0;
 const delta=to.clone().sub(from),length=delta.length();
 if(length>18)to.copy(from).addScaledVector(delta,18/length);
 const mark=groundMark(2);mark.position.set(to.x,.018,to.z);scene.add(mark);
 const aura=new T.Mesh(new T.SphereGeometry(1.8,20,12),new T.MeshBasicMaterial({color:0xff3322,transparent:true,opacity:.22,depthWrite:false}));
 aura.position.y=1.6;boss.add(aura);
 charge={from,to,mark,aura,t:0,hit:false,launched:false};
 bossPlay('Idle test');bossTimer=0;
 boss.rotation.y=Math.atan2(to.x-from.x,to.z-from.z);
}
function updateCharge(dt){
 const c=charge;c.t+=dt;
 for(let j=0;j<5;j++)fireTrail(boss.position.clone().add(new T.Vector3((Math.random()-.5)*2,Math.random()*3,(Math.random()-.5)*2)),1.8);
 c.aura.material.opacity=.18+.10*Math.sin(c.t*15);
 const dx=player.position.x-boss.position.x,dz=player.position.z-boss.position.z;
 const desired=Math.atan2(dx,dz);
 if(!c.launched){boss.rotation.y=desired;if(c.t>=1.4){c.launched=true;c.runTime=0;bossPlay('Heavy run v3');bossAction.setEffectiveTimeScale(1.4);cue(90,.25);}}
 if(c.launched){c.runTime+=dt;const turn=Math.atan2(Math.sin(desired-boss.rotation.y),Math.cos(desired-boss.rotation.y));boss.rotation.y+=T.MathUtils.clamp(turn,-dt*2.8,dt*2.8);
 const speed=phaseTwo?12:10;boss.position.x=T.MathUtils.clamp(boss.position.x+Math.sin(boss.rotation.y)*speed*dt,-FIELD_LIMIT,FIELD_LIMIT);boss.position.z=T.MathUtils.clamp(boss.position.z+Math.cos(boss.rotation.y)*speed*dt,-FIELD_LIMIT,FIELD_LIMIT);
 if(!c.hit&&player.position.y<1.1&&Math.hypot(player.position.x-boss.position.x,player.position.z-boss.position.z)<1.6){fantasyHit(boss.position.x,boss.position.z,1.6,45);c.hit=true;}
 if(c.runTime>=2.2){scene.remove(c.mark);c.mark.children.forEach(m=>m.material.dispose());boss.remove(c.aura);c.aura.geometry.dispose();c.aura.material.dispose();charge=null;restBoss();}}
}



let iceHolder,lavaHolder,frostActive=false;
function frostArmor(){if(frostActive)return;frostActive=true;if(embeddedSword)embeddedSword.visible=true;flameSword.visible=false;if(lavaHolder)lavaHolder.visible=false;if(iceHolder)iceHolder.visible=true;}
let phaseTwo=false,phaseTransition=false,phaseClock=0,swordHand=null;
const volcanic=new T.Group();scene.add(volcanic);volcanic.visible=false;
const volcanicAssets=new T.Group();volcanicAssets.visible=false;volcanic.add(volcanicAssets);
const sceneryMixers=[];
// Phase one landscape: deterministic placement and grounded scenery.
let landscapeSeed=713;function landscapeRandom(){landscapeSeed=(Math.imul(1664525,landscapeSeed)+1013904223)>>>0;return landscapeSeed/4294967296;}
// Entirely procedural throne, facing the arena (+Z).
const throneStage=new T.Group();volcanic.add(throneStage);
const obsidian=new T.MeshStandardMaterial({color:0x211c22,roughness:.72,metalness:.22});
const trim=new T.MeshStandardMaterial({color:0x624037,roughness:.65,metalness:.45});
function throneBlock(w,h,d,x,y,z,mat=obsidian){const m=new T.Mesh(new T.BoxGeometry(w,h,d),mat);m.position.set(x,y,z);throneStage.add(m);return m;}
throneBlock(8,.25,7,0,.125,-31);throneBlock(6,.12,1.2,0,.06,-26.9);throneBlock(3.2,.7,2.8,0,.6,-31);throneBlock(3.5,5.6,.65,0,3.05,-32.3);throneBlock(2.9,.12,2.6,0,1.01,-30.8,trim);
for(const side of [-1,1]){throneBlock(.65,1.65,2.8,side*1.65,1.075,-31);throneBlock(.85,.2,3,side*1.65,1.95,-31,trim);throneBlock(.75,4.9,.85,side*1.9,2.7,-32.4);const spire=new T.Mesh(new T.ConeGeometry(.65,2.2,5),obsidian);spire.position.set(side*1.9,6,-32.4);throneStage.add(spire);}
// Basalt texture with layered fractured stone and fine mineral grain.
const basaltCanvas=document.createElement('canvas');basaltCanvas.width=basaltCanvas.height=512;const bc=basaltCanvas.getContext('2d');bc.fillStyle='#292628';bc.fillRect(0,0,512,512);
for(let i=0;i<42000;i++){const v=25+Math.floor(landscapeRandom()*40);bc.fillStyle=`rgb(${v+5},${v},${v})`;bc.fillRect(landscapeRandom()*512,landscapeRandom()*512,1+landscapeRandom()*4,1+landscapeRandom()*3);}
for(let i=0;i<90;i++){let x=landscapeRandom()*512,y=landscapeRandom()*512;bc.beginPath();bc.moveTo(x,y);for(let j=0;j<5;j++){x+=landscapeRandom()*35-17;y+=landscapeRandom()*35-17;bc.lineTo(x,y);}bc.strokeStyle='#151316';bc.lineWidth=1+landscapeRandom()*2;bc.stroke();}
const basaltTex=new T.CanvasTexture(basaltCanvas);basaltTex.colorSpace=T.SRGBColorSpace;basaltTex.wrapS=basaltTex.wrapT=T.RepeatWrapping;basaltTex.repeat.set(85,85);basaltTex.anisotropy=Math.min(2,renderer.capabilities.getMaxAnisotropy());
const cracks=new T.Group();volcanic.add(cracks);
// Broad lava channels outside the central arena, with dark banks and flowing emissive detail.
const lavaFlow=new T.ShaderMaterial({side:T.DoubleSide,uniforms:{time:{value:0}},vertexShader:`varying vec3 p;void main(){p=position;gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);}`,fragmentShader:`varying vec3 p;uniform float time;void main(){float a=sin(p.x*1.7+sin(p.z*.7+time*.22)*2.4);float b=sin(p.z*2.1+p.x*.45-time*.35);float f=smoothstep(-.45,.9,a*b);vec3 c=mix(vec3(.25,.025,.006),vec3(1.,.38,.035),f);gl_FragColor=vec4(c,1.);}`});
function lavaChannel(radius,width){const v=[];for(let i=0;i<=180;i++){const a=i/180*Math.PI*2,r=radius+Math.sin(a*5)*4+Math.sin(a*9)*2,w=width*(.8+.2*Math.sin(a*7));for(const sign of [-1,1])v.push(Math.cos(a)*(r+sign*w),.045,Math.sin(a)*(r+sign*w)-10);}const idx=[];for(let i=0;i<180;i++){const j=i*2;idx.push(j,j+1,j+2,j+1,j+3,j+2);}const g=new T.BufferGeometry();g.setAttribute('position',new T.Float32BufferAttribute(v,3));g.setIndex(idx);const mesh=new T.Mesh(g,lavaFlow);mesh.onBeforeRender=()=>{lavaFlow.uniforms.time.value=performance.now()*.001;};cracks.add(mesh);}lavaChannel(55,5.5);lavaChannel(100,9);
// Continuous mountain silhouettes, layered rock strata and grounded rubble.
const rockMat2=new T.MeshStandardMaterial({color:0x30282c,roughness:1,flatShading:true});
const rd=new T.Object3D();const rocks=new T.InstancedMesh(new T.IcosahedronGeometry(1,1),rockMat2,240);
for(let i=0;i<240;i++){const a=i*2.39996,r=65+landscapeRandom()*85;rd.scale.set(1+landscapeRandom()*3,.6+landscapeRandom()*2,1+landscapeRandom()*3);rd.position.set(Math.cos(a)*r,rd.scale.y*.55,Math.sin(a)*r);rd.rotation.set(.15,a,.12);rd.updateMatrix();rocks.setMatrixAt(i,rd.matrix);}volcanic.add(rocks);
function mountainRing(radius,baseWidth,height,seed){const verts=[],colors=[],idx=[],N=160,R=9;for(let j=0;j<=R;j++){const u=j/R;for(let i=0;i<=N;i++){const a=i/N*Math.PI*2;const peak=.56+.22*Math.sin(a*7+seed)+.13*Math.sin(a*19+seed)+.09*Math.cos(a*37);const r=radius+(u-.5)*baseWidth+Math.sin(a*11+u*5)*5;const y=Math.pow(Math.sin(Math.PI*u),1.25)*height*peak*(.85+.15*Math.sin(a*53+u*9));verts.push(Math.cos(a)*r,y-.3,Math.sin(a)*r);const c=new T.Color().setRGB(.12+y/height*.12,.095+y/height*.075,.11+y/height*.075);colors.push(c.r,c.g,c.b);if(j<R&&i<N){const k=j*(N+1)+i;idx.push(k,k+N+1,k+1,k+1,k+N+1,k+N+2);}}}const g=new T.BufferGeometry();g.setAttribute('position',new T.Float32BufferAttribute(verts,3));g.setAttribute('color',new T.Float32BufferAttribute(colors,3));g.setIndex(idx);g.computeVertexNormals();const m=new T.Mesh(g,new T.MeshStandardMaterial({vertexColors:true,roughness:1,flatShading:true,side:T.DoubleSide}));volcanic.add(m);}
mountainRing(125,65,85,1);mountainRing(205,75,145,4);
// Atmospheric sky dome, with drifting-looking layered procedural cloud bands.
const sky=new T.Mesh(new T.SphereGeometry(430,32,20),new T.ShaderMaterial({side:T.BackSide,depthWrite:false,vertexShader:`varying vec3 v;void main(){v=position;gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);}`,fragmentShader:`varying vec3 v;void main(){vec3 d=normalize(v);float h=max(0.,d.y);float n=sin(d.x*18.+sin(d.z*12.)*3.)*sin(d.z*23.+h*15.);float c=smoothstep(-.3,.65,n);vec3 col=mix(vec3(.35,.075,.045),vec3(.035,.018,.035),smoothstep(0.,.8,h));col*=.65+c*.5;gl_FragColor=vec4(col,1.);}`}));volcanic.add(sky);
const embers=new T.BufferGeometry(),ep=new Float32Array(900);for(let i=0;i<ep.length;i+=3){ep[i]=(Math.random()-.5)*160;ep[i+1]=Math.random()*12;ep[i+2]=(Math.random()-.5)*160;}embers.setAttribute('position',new T.BufferAttribute(ep,3));const sparks=new T.Points(embers,new T.PointsMaterial({color:0xffa233,size:.19,transparent:true,opacity:.85}));volcanic.add(sparks);sparks.visible=false;
const BOSS_SWORD_SCALE=3;
const flameSword=new T.Group();flameSword.scale.setScalar(BOSS_SWORD_SCALE);scene.add(flameSword);flameSword.visible=false;const glow=new T.Mesh(new T.ConeGeometry(.35,3,8),new T.MeshBasicMaterial({color:0xff6600,transparent:true,opacity:.35,depthWrite:false}));glow.position.y=1.5;flameSword.add(glow);glow.visible=false;

worldJobs.push(tracked(gl,'assets/epic_lava_sword.glb').then(g=>{
 const model=g.scene;const orient=new T.Group();orient.rotation.x=Math.PI/2;orient.add(model);orient.updateMatrixWorld(true);
 const box=new T.Box3().setFromObject(orient),size=box.getSize(new T.Vector3()),center=box.getCenter(new T.Vector3());
 const scale=3.15/size.y;if(!Number.isFinite(scale)||scale<=0)throw Error('Invalid sword bounds');
 const holder=new T.Group();holder.scale.setScalar(scale);orient.position.set(-center.x,-box.min.y-.35/scale,-center.z);holder.add(orient);flameSword.add(holder);lavaHolder=holder;
}));
// Phase two environment, independent of the volcanic scene.
const frozenArena=new T.Group();scene.add(frozenArena);frozenArena.visible=false;
const iceGround=new T.Mesh(new T.PlaneGeometry(500,500),new T.MeshStandardMaterial({color:0x9abbd0,roughness:.28,metalness:.15}));iceGround.rotation.x=-Math.PI/2;iceGround.position.y=.008;frozenArena.add(iceGround);
// Optional environment assets never enter the fatal asset list.
async function optionalIce(loader,url,background=false){try{
 if(background&&weakLink){
  const local=await cachedBytes(url);if(!local)return null;
  const asset=await parseAsset(loader,url,local);optimizeModel(asset,url);return asset;
 }
 return await tracked(loader,url,{optional:true,background});}catch(e){console.warn('Optional scenery asset unavailable:',url,e);return null;}}
// Static arena architecture; shared mesh geometry and materials across copies.
const arenaArchitecture=new T.Group();volcanic.add(arenaArchitecture);
const arenaObstacles=[];
function placeArchitecture(model,x,z,height,angle,collide=true,y=0){
 const group=new T.Group();group.add(model.clone(true));group.rotation.y=angle;group.updateMatrixWorld(true);
 const b=new T.Box3().setFromObject(group),size=b.getSize(new T.Vector3());if(!(size.y>0))throw Error('Invalid architecture bounds');
 group.scale.setScalar(height/size.y);group.updateMatrixWorld(true);
 const scaled=new T.Box3().setFromObject(group),c=scaled.getCenter(new T.Vector3());group.position.set(x-c.x,y-scaled.min.y,z-c.z);arenaArchitecture.add(group);group.updateMatrixWorld(true);
 if(collide){const bounds=new T.Box3().setFromObject(group);arenaObstacles.push({minX:bounds.min.x,maxX:bounds.max.x,minZ:bounds.min.z,maxZ:bounds.max.z,top:bounds.max.y});}return group;
}
function resolveArchitecture(actor,radius){if(!volcanic.visible||phaseTwo)return;const p=actor.position;for(let pass=0;pass<2;pass++)for(const b of arenaObstacles){if(p.y>b.top)continue;const l=b.minX-radius,r=b.maxX+radius,n=b.minZ-radius,f=b.maxZ+radius;if(p.x<=l||p.x>=r||p.z<=n||p.z>=f)continue;const distances=[p.x-l,r-p.x,p.z-n,f-p.z];const side=distances.indexOf(Math.min(...distances));if(side===0)p.x=l;else if(side===1)p.x=r;else if(side===2)p.z=n;else p.z=f;}}
const architectureSpecs=[
 ['medevial_pillar.glb',[[-10,-17,7,.15],[11,-4,8,1.1],[-12,15,6,2.1],[17,19,8,.4]]],
 ['stone_pillar(1).glb',[[9,-19,7,.3],[-9,-2,6,0],[8,12,8,.5],[-20,3,5,1.2]]],
 ['ancient_ruins_modular.glb',[[-26,-15,5,1.57],[26,5,5,-1.57]]]
];
for(const [file,placements] of architectureSpecs)architectureJobs.push(()=>optionalIce(gl,'assets/'+file).then(g=>{if(!g)return;for(const [x,z,h,a] of placements)placeArchitecture(g.scene,x,z,h,a);}).catch(e=>console.warn('Architecture setup:',file,e)));
architectureJobs.push(()=>optionalIce(gl,'assets/iron_throne.glb').then(g=>{if(!g)return;placeArchitecture(g.scene,0,-31.6,10.4,0,false,.25);for(const child of throneStage.children.slice(2))child.visible=false;}).catch(e=>console.warn('Throne setup:',e)));
const iceLoader=new T.TextureLoader();
let iceDownloadsStarted=false;
async function loadIceScenery(){if(iceDownloadsStarted)return;iceDownloadsStarted=true;
await Promise.all(['ice_color','ice_surface','ice_normal'].map(n=>optionalIce(iceLoader,'assets/'+n+'.jpg?v=218',true))).then(([color,surface,normal])=>{for(const t of [color,surface,normal])if(t){t.wrapS=t.wrapT=T.RepeatWrapping;t.repeat.set(100,100);t.flipY=false;t.needsUpdate=true;}const m=iceGround.material;if(color){color.colorSpace=T.SRGBColorSpace;m.map=color;m.color.setHex(0xffffff);}if(surface){m.roughnessMap=surface;m.metalnessMap=surface;m.roughness=1;m.metalness=.0566;}if(normal)m.normalMap=normal;m.needsUpdate=true;});
for(const [name,count] of [['ice_cluster_free.glb',20],['ice_cluster2_free.glb',24]])await optionalIce(gl,'assets/'+name,true).then(g=>{if(!g)return;const model=g.scene;model.updateMatrixWorld(true);const b=new T.Box3().setFromObject(model),c=b.getCenter(new T.Vector3()),size=b.getSize(new T.Vector3());for(let i=0;i<count;i++){const group=new T.Group(),copy=model.clone(true);group.add(copy);const a=i*2.39996+(name.includes('2')?1:0),r=48+((i*17)%65);group.rotation.y=a;group.scale.setScalar((5+(i%5)*2)/Math.max(size.x,size.y,size.z));group.position.set(Math.cos(a)*r,0,Math.sin(a)*r);frozenArena.add(group);group.updateMatrixWorld(true);const bb=new T.Box3().setFromObject(group),cc=bb.getCenter(new T.Vector3());group.position.x+=Math.cos(a)*r-cc.x;group.position.z+=Math.sin(a)*r-cc.z;group.position.y-=bb.min.y;}}).catch(e=>console.warn("Ice cluster setup failed",name,e));
}
const snowGeo=new T.BufferGeometry(),snowPos=new Float32Array(2400);for(let i=0;i<snowPos.length;i+=3){snowPos[i]=(Math.random()-.5)*160;snowPos[i+1]=Math.random()*24;snowPos[i+2]=(Math.random()-.5)*160;}snowGeo.setAttribute('position',new T.BufferAttribute(snowPos,3));const snow=new T.Points(snowGeo,new T.PointsMaterial({color:0xe3f5ff,size:.09,transparent:true,opacity:.8,depthWrite:false}));snow.frustumCulled=false;frozenArena.add(snow);
function updateSnow(dt){if(!frozenArena.visible)return;for(let i=0;i<snowPos.length;i+=3){snowPos[i]+=.5*dt;snowPos[i+1]-=dt*(.7+(i%7)*.15);if(snowPos[i+1]<0)snowPos[i+1]=24;if(snowPos[i]>80)snowPos[i]=-80;}snowGeo.attributes.position.needsUpdate=true;}
function showIceArena(){FIELD_LIMIT=245;volcanic.visible=false;grass.visible=false;ground.visible=false;frozenArena.visible=true;scene.background.setHex(0x526f89);scene.fog.color.setHex(0x526f89);sun.color.setHex(0xc4e5ff);sun.intensity=2.5;fill.intensity=1.6;scene.fog.near=65;scene.fog.far=220;}
function showLavaArena(){FIELD_LIMIT=35;frozenArena.visible=false;ground.visible=true;volcanic.visible=true;cracks.children.forEach(m=>m.visible=true);grass.visible=false;ground.material.map=basaltTex;ground.material.color.setHex(0xffffff);ground.material.bumpMap=basaltTex;ground.material.bumpScale=.18;ground.material.needsUpdate=true;rocks.visible=true;volcanicAssets.visible=false;sparks.visible=true;scene.background.setHex(0x381b20);scene.fog.color.setHex(0x381b20);scene.fog.near=85;scene.fog.far=330;sun.color.setHex(0xffa875);sun.intensity=1.6;fill.intensity=.65;}
function beginAwakening(){clearBreathAttack();clearNine();clearNewMagic();clearFireSpells();adaptive.action=null;adaptive.wait=1;swordMove=null;cancelFlask();cue(75,.8);breath=null;hideBreathNotice();phaseTransition=true;phaseClock=0;keys.clear();warning.visible=false;clearMarks();extraMove='';bossTimer=0;boss.position.y=0;if(charge){scene.remove(charge.mark);boss.remove(charge.aura);charge=null;}for(const p of bossProjectiles)scene.remove(p.g);bossProjectiles=[];for(const w of bossWaves)scene.remove(w.g);bossWaves=[];bossPlay('Awakening',true);showLavaArena();}
let swordArm,swordFore,swordMove=null;const swordRestore=new Map();
let bladeDebug=false,bladeCache=new WeakMap();
const bladeViz=new T.Box3Helper(new T.Box3(),0x00ffff);scene.add(bladeViz);bladeViz.visible=false;bladeViz.material.depthTest=false;bladeViz.material.depthWrite=false;bladeViz.renderOrder=999;bladeViz.frustumCulled=false;
const playerViz=new T.Box3Helper(new T.Box3(),0xffcc33);scene.add(playerViz);playerViz.visible=false;playerViz.material.depthTest=false;playerViz.frustumCulled=false;
function refreshBladeViz(){playerViz.visible=bladeDebug&&!bossDefeated;if(!bladeDebug||bossDefeated){bladeViz.visible=false;return;}playerViz.box.set(new T.Vector3(player.position.x-.3344,player.position.y+.12,player.position.z-.3344),new T.Vector3(player.position.x+.3344,player.position.y+1.84125,player.position.z+.3344));bladeViz.visible=false;if(!bladeDebug||bossDefeated)return;const root=frostActive?embeddedSword:lavaHolder;if(!root)return;root.updateWorldMatrix(true,true);const box=bladeBounds(root);if(box.isEmpty())return;bladeViz.box.copy(box).applyMatrix4(root.matrixWorld);bladeViz.visible=true;}
function bladeBounds(root){let box=bladeCache.get(root);if(box)return box;root.updateWorldMatrix(true,true);const inv=root.matrixWorld.clone().invert();box=new T.Box3();root.traverse(o=>{if(o.isMesh&&o.geometry){o.geometry.computeBoundingBox();box.union(o.geometry.boundingBox.clone().applyMatrix4(inv.clone().multiply(o.matrixWorld)));}});const size=box.getSize(new T.Vector3());const axis=size.x>size.y&&size.x>size.z?'x':size.y>size.z?'y':'z';box.min[axis]+=size[axis]*.22;bladeCache.set(root,box);return box;}
// Visual-only pose calibration for the five fictional attack clips.
const swingCalibration={AdvanceSlash:[.22,.71,.4],RunJumpSlash:[.36,.82,.4],FrostSwing1:[.30,.86,.22],FrostSwing2:[.25,.85,.32],FrostSwing3:[.28,.88,.28],FrostSwing4:[.42,.88,.20],FrostSwing5:[.22,.90,.32]};
function lowerHighSwing(root,u){
 const cfg=swingCalibration[bossState];if(!cfg||!swordArm||!swordArm.parent)return false;
 const [start,end,maxAngle]=cfg;
 const weight=T.MathUtils.smoothstep(u,start,start+.12)*(1-T.MathUtils.smoothstep(u,end-.12,end));if(weight<=0)return false;
 root.updateWorldMatrix(true,true);const box=bladeBounds(root);if(box.isEmpty())return false;
 const bounds=box.clone().applyMatrix4(root.matrixWorld),floor=boss.position.y;
 // Only adjust elevated poses; preserve low sweeps and overhead windups.
 const excess=bounds.min.y-floor-1.35;if(excess<=0)return false;
 const shoulder=swordArm.getWorldPosition(new T.Vector3());const center=bounds.getCenter(new T.Vector3());
 const radial=center.sub(shoulder);const horizontal=new T.Vector3(radial.x,0,radial.z);if(horizontal.length()<.15)return false;
 const axis=horizontal.normalize().cross(new T.Vector3(0,-1,0)).normalize();
 const angle=Math.min(maxAngle+.53,excess/Math.max(.5,Math.hypot(radial.x,radial.z)))*weight;
 const parent=swordArm.parent.getWorldQuaternion(new T.Quaternion());
 const localAxis=axis.applyQuaternion(parent.invert());
 swordRestore.set(swordArm,swordArm.quaternion.clone());
 swordArm.quaternion.premultiply(new T.Quaternion().setFromAxisAngle(localAxis,angle));
 swordArm.updateWorldMatrix(true,true);return true;
}
function swordContact(m,amount){const root=frostActive?embeddedSword:lavaHolder;if(!root)return;updateSword(m.t,true);const progress=bossAction.time/bossAction.getClip().duration;if(lowerHighSwing(root,progress))updateSword(m.t,true);root.updateWorldMatrix(true,true);const box=bladeBounds(root);if(box.isEmpty())return;const worldBox=box.clone().applyMatrix4(root.matrixWorld);bladeViz.box.copy(worldBox);bladeViz.visible=false;const now=root.matrixWorld.clone();const u=bossAction.time/bossAction.getClip().duration;const windows={FrostSwing1:[[.25,.60]],FrostSwing2:[[.25,.62]],FrostSwing3:[[.22,.60]],FrostSwing4:[[.32,.68]],FrostSwing5:[[.14,.30],[.39,.55],[.65,.79]],RunJumpSlash:[[.40,.72]],AdvanceSlash:[[.25,.65]]};const beat=(windows[m.name]||[[.25,.65]]).findIndex(([a,b])=>u>=a&&u<b);if(m.beat!==beat){m.hit=false;m.previousBlade=null;m.beat=beat;}const active=beat>=0;bladeViz.visible=bladeDebug&&active;const samplePoint=new T.Vector3();const previous=m.previousBlade||now;m.previousBlade=active?now:null;if(!active||m.hit)return;const playerBox=new T.Box3(new T.Vector3(player.position.x-.3344,player.position.y+.12,player.position.z-.3344),new T.Vector3(player.position.x+.3344,player.position.y+1.84125,player.position.z+.3344));const a=new T.Vector3(),b=new T.Vector3(),q=new T.Vector3(),r=new T.Vector3();const size=box.getSize(new T.Vector3()),axis=size.x>size.y&&size.x>size.z?'x':size.y>size.z?'y':'z';a.copy(box.getCenter(new T.Vector3()));b.copy(a);a[axis]=box.min[axis];b[axis]=box.max[axis];const radius=Math.min(.35,Math.max(.07,Math.min(...['x','y','z'].filter(k=>k!==axis).map(k=>size[k]))*.5*root.getWorldScale(new T.Vector3()).length()/Math.sqrt(3)));playerBox.expandByScalar(radius*(phaseTwo?1:.95));for(let i=0;i<=24;i++){q.copy(a).lerp(b,i/24).applyMatrix4(previous);r.copy(a).lerp(b,i/24).applyMatrix4(now);const steps=Math.max(1,Math.ceil(q.distanceTo(r)/.09));for(let j=0;j<=steps;j++){if(playerBox.containsPoint(samplePoint.copy(q).lerp(r,j/steps))){m.hit=true;playerViz.material.color.setHex(0xff5555);applyPlayerHit(amount);return;}}}}
function startSword(name){bossPlay('FrostSwing'+(1+Math.floor(Math.random()*5)),true);bossTimer=0;swordMove={name,t:0,end:bossAction.getClip().duration,hit:false};cue(240,.3);}
function swordFrame(dt){const m=swordMove;m.t+=dt;swordContact(m,35);if(m.t>=m.end){swordMove=null;restBoss();}}
// One batch of camera-facing flames, updated from the animated joints.
let aura=null;
function buildAura(){
 const anchors=[],uv=[],index=[],params=[];
 function add(node,x,y,z,size,alpha){
  const i=anchors.length*4;
  anchors.push({node,offset:new T.Vector3(x,y,z)});
  uv.push(0,0,1,0,0,1,1,1);index.push(i,i+1,i+2,i+2,i+1,i+3);
  for(let k=0;k<4;k++)params.push(size,alpha,i*1.37);
 }
 boss.traverse(b=>{
  if(!b.isBone)return;
  const n=norm(b.name);
  if(!/^(hips|spine[12]?|head|neck|(left|right)(shoulder|arm|forearm|hand|upleg|leg|foot))$/.test(n))return;
  const big=/hips|spine|shoulder|upleg/.test(n),r=big?.83:.43;
  for(let k=0;k<4;k++){
   const a=k*Math.PI/2+b.id;
   add(b,r*Math.cos(a),-.14,r*Math.sin(a),big?1.58:1.04,n==='head'?.48:.72);
  }
 });
 for(let i=0;i<30;i++)add(flameSword,0,.36+i*2.42/29,0,1.85,.19);
 const geo=new T.BufferGeometry(),pos=new T.BufferAttribute(new Float32Array(anchors.length*12),3);
 pos.setUsage(T.DynamicDrawUsage);geo.setAttribute('position',pos);geo.setIndex(index);
 geo.setAttribute('uv',new T.Float32BufferAttribute(uv,2));geo.setAttribute('params',new T.Float32BufferAttribute(params,3));
 const mat=new T.ShaderMaterial({transparent:true,depthWrite:false,uniforms:{time:{value:0}},
 vertexShader:`
 attribute vec3 params; varying vec2 v; varying vec2 info;uniform float time;
 void main(){
 v=uv;info=params.yz;
 vec4 p=modelViewMatrix*vec4(position,1.);
 p.xy+=vec2((uv.x-.5)*.68,(uv.y-.16)*(.88+.16*sin(time*8.+params.z)))*params.x;
 gl_Position=projectionMatrix*p;
 }`,
 fragmentShader:`
 varying vec2 v;varying vec2 info;uniform float time;
 void main(){
 float t=time*7.+info.y,y=v.y;
 float x=(v.x-.5)*2.+y*(.28*sin(y*8.-t)+.17*sin(y*15.-t*1.5));
 float edge=abs(x)+y*.81+.09*sin(9.*x-5.*y+t)+.06*sin(17.*x-12.*y+t*2.);
 float a=(1.-smoothstep(.46,.86,edge))*smoothstep(0.,.2,y)*(1.-smoothstep(.68,1.,y));
 vec3 c=mix(vec3(1.,.16,.015),vec3(1.,.67,.13),1.-smoothstep(.18,.58,edge));
 gl_FragColor=vec4(c,a*info.x);
 }`});
 const mesh=new T.Mesh(geo,mat);mesh.frustumCulled=false;scene.add(mesh);
 const point=new T.Vector3();
 aura={mesh,update(){
  mat.uniforms.time.value=performance.now()*.001;
  boss.updateMatrixWorld(true);flameSword.updateMatrixWorld(true);
  let i=0;
  for(const {node,offset} of anchors){
   if(node===flameSword)point.copy(offset).applyMatrix4(node.matrixWorld);
   else point.setFromMatrixPosition(node.matrixWorld).add(offset);
   for(let j=0;j<4;j++)pos.setXYZ(i++,point.x,point.y,point.z);
  }
  pos.needsUpdate=true;
 }};
}
function updateSword(t,poseOnly=false){if(aura)aura.mesh.visible=!bossDefeated&&!frostActive;if(bossDefeated)return;flameSword.visible=!frostActive;if(swordHand){swordHand.getWorldPosition(flameSword.position);swordHand.getWorldQuaternion(flameSword.quaternion);if(bossGrip){flameSword.position.copy(swordHand.localToWorld(bossGrip.palm.clone()));flameSword.quaternion.multiply(bossGrip.rotation);}if(frostActive&&embeddedSword){embeddedSword.updateWorldMatrix(true,false);embeddedSword.getWorldPosition(flameSword.position);embeddedSword.getWorldQuaternion(flameSword.quaternion);flameSword.quaternion.multiply(new T.Quaternion().setFromAxisAngle(new T.Vector3(1,0,0),Math.PI/2));}}else{flameSword.position.copy(boss.position).add(new T.Vector3(1.1,1.4,0).applyAxisAngle(new T.Vector3(0,1,0),boss.rotation.y));flameSword.rotation.set(0,boss.rotation.y,-.4-(swordMove?2*Math.sin(Math.PI*T.MathUtils.clamp((swordMove.t-swordMove.beats[Math.min(swordMove.done,swordMove.beats.length-1)]+.35)/.7,0,1)):0));}if(!poseOnly&&!frostActive&&aura)aura.update();glow.scale.x=glow.scale.z=1+.25*Math.sin(t*18);sparks.position.y=(t*.5)%3;}
function awakeningFrame(dt){updateFire(dt);phaseClock+=dt;if(phaseClock>=3.5){frostArmor();if(!frozenArena.visible)showIceArena();}updateSnow(dt);bossMixer.update(dt);const u=Math.min(1,phaseClock/6);updateSword(phaseClock);camera.position.copy(boss.position).add(new T.Vector3(Math.sin(u*2.4)*9,4,Math.cos(u*2.4)*9));camera.lookAt(boss.position.clone().add(new T.Vector3(0,1.7,0)));if(u===1){phaseTwo=true;phaseTransition=false;refreshCombat();bossTimer=0;bossPlay('Idle test');bossCooldown=2;keys.clear();}refreshBladeViz();renderer.render(scene,camera);}

let breath=null;
const breathNotice=document.createElement('div');breathNotice.textContent='FIRE BREATH INCOMING';breathNotice.setAttribute('role','status');Object.assign(breathNotice.style,{position:'fixed',top:'23%',left:'50%',transform:'translateX(-50%)',color:'#ffd39a',background:'rgba(30,8,0,.85)',border:'1px solid #ff9348',padding:'12px 22px',font:'bold 20px sans-serif',letterSpacing:'2px',textAlign:'center',zIndex:'1000',pointerEvents:'none',display:'none'});document.body.appendChild(breathNotice);
function hideBreathNotice(){breathNotice.style.display='none';}
function startBreath(){bossPlay('Hellfire Burst',true);bossTimer=0;breath={t:0,angle:boss.rotation.y,next:2};breathNotice.style.display="block";cue(160,.22);}
function breathFrame(dt){const b=breath;b.t+=dt;if(b.t<1.6){b.angle=Math.atan2(player.position.x-boss.position.x,player.position.z-boss.position.z);boss.rotation.y=b.angle;}const origin=boss.position.clone().add(new T.Vector3(0,2.65,0));if(b.t<2){fireTrail(origin,.65);}else if(b.t<3.55){hideBreathNotice();for(let i=0;i<12;i++){const a=b.angle+(Math.random()-.5)*.8;const d=1+Math.random()*9;fireTrail(origin.clone().add(new T.Vector3(Math.sin(a)*d,-d*.22,Math.cos(a)*d)),1+d*.12);}if(b.t>=b.next){b.next+=.65;const dx=player.position.x-boss.position.x,dz=player.position.z-boss.position.z;const a=Math.atan2(dx,dz)-b.angle;if(Math.hypot(dx,dz)<10&&Math.abs(Math.atan2(Math.sin(a),Math.cos(a)))<.45)fantasyHit(player.position.x,player.position.z,1,30);}}else{breath=null;hideBreathNotice();restBoss();}}
// Phase two: independent fictional melee animation controller.
let frostMove=null,frostLast='';
const frostPatterns={"Frost Combo":[.7,1.45,2.2],"Glacial Slam":[1.35],"Frozen Spin":[.95,1.55],"Titan Leap":[1.4],"Frost Dash":[.85],"Frozen Wrath":[.65,1.3,2.05,3.0],"Frozen Crescent":[1.1],"Ice Eruption":[1.5],"Crystal Barrage":[.9,1.5,2.1],"Glacial Wave":[1.25],"Frozen Rain":[1.3,2.1,2.9],"Frost Breath":[1.1,1.7,2.3],"Ice Tornado":[1.4],"Absolute Zero":[1.8],"Shattered Sky":[.9,1.7,2.5],"Phantom Frost":[1.1,2.0],"Glacial Crossfire":[.9,1.6,2.3],"Delayed Eclipse":[1.2,2.5],"Fractured Earth":[.9,1.8,2.7],"Eternal Winter":[1,1.8,2.6,3.4]};
const frostShots=[];
function frostShot(wave,offset=0,kind='normal'){const tornado=kind==='tornado',mist=kind==='mist';const g=new T.Mesh(tornado?new T.TorusKnotGeometry(.85,.24,48,8):mist?new T.SphereGeometry(.65,10,8):wave?new T.TorusGeometry(1,.12,8,24,Math.PI):new T.OctahedronGeometry(.32),new T.MeshBasicMaterial({color:0x9eeaff,transparent:mist,opacity:mist?.45:1}));g.position.copy(boss.position).add(new T.Vector3(0,.8,0));const dir=player.position.clone().sub(boss.position);dir.y=0;dir.normalize().applyAxisAngle(new T.Vector3(0,1,0),offset);g.rotation.y=Math.atan2(dir.x,dir.z);scene.add(g);frostShots.push({g,dir,life:tornado?6:mist?1.7:4,speed:tornado?4:mist?8:wave?10:13,r:tornado?1.8:mist?1.2:wave?1.3:.55,kind});}
function frostRing(){const g=new T.Mesh(new T.TorusGeometry(1,.055,8,64),new T.MeshBasicMaterial({color:0x9eeaff,transparent:true,opacity:.85}));g.rotation.x=-Math.PI/2;g.position.copy(boss.position);g.position.y=.12;scene.add(g);frostShots.push({g,kind:'ring',life:2.5,radius:1,hit:false});}
function frostRain(target){const g=new T.Mesh(new T.ConeGeometry(.55,2.2,6),new T.MeshBasicMaterial({color:0xbcefff}));g.position.copy(target);g.position.y=7;g.rotation.z=Math.PI;scene.add(g);frostShots.push({g,kind:'rain',life:1.1,r:2.2});}
function updateFrostShots(dt){for(let i=frostShots.length-1;i>=0;i--){const p=frostShots[i];p.life-=dt;if(!bossDefeated){if(p.kind==='visual'){}else if(p.kind==='ring'){p.radius+=dt*8;p.g.scale.setScalar(p.radius);const d=Math.hypot(player.position.x-p.g.position.x,player.position.z-p.g.position.z);if(!p.hit&&Math.abs(d-p.radius)<.8){fantasyHit(player.position.x,player.position.z,1,37.5);p.hit=true;}}else if(p.kind==='rain'){p.g.position.y-=dt*9;if(p.g.position.y<=.5){fantasyHit(p.g.position.x,p.g.position.z,p.r,24);p.life=0;}}else{p.g.position.addScaledVector(p.dir,p.speed*dt);if(p.kind==='tornado')p.g.rotation.y+=dt*6;if(p.kind==='mist')p.g.scale.addScalar(dt*.8);if(Math.hypot(player.position.x-p.g.position.x,player.position.z-p.g.position.z)<p.r){fantasyHit(p.g.position.x,p.g.position.z,p.r,22);p.life=0;}}}if(p.life<=0||bossDefeated){scene.remove(p.g);p.g.geometry.dispose();p.g.material.dispose();frostShots.splice(i,1);}}}
// Bounded movement states, independent of attack animation timing.
let frostAI={state:'recover',left:1.2,side:1};
const frostRanged=['Frozen Crescent','Ice Eruption','Crystal Barrage','Glacial Wave','Frozen Rain','Frost Breath','Ice Tornado','Absolute Zero','Shattered Sky','Phantom Frost','Glacial Crossfire','Delayed Eclipse','Fractured Earth','Eternal Winter'];
function frostState(state,left){frostAI={state,left,side:Math.random()<.5?-1:1};}
function frostChoose(d){
 if(d>24){frostState('approach',1.6);return;}
 const r=Math.random();
 if(d>5&&r<.40){frostState('approach',1.2+Math.random()*.6);return;}
 if(r>.86){frostState(d<4?'retreat':'strafe',.65+Math.random()*.6);return;}
 const ranged=d>3.5||(d>2&&Math.random()<.4);
 const pool=(ranged?['Frozen Crescent','Glacial Wave','Ice Eruption']:['Frost Combo','Glacial Slam','Frozen Wrath']).filter(n=>n!==frostLast);
 const name=pool[Math.floor(Math.random()*pool.length)];frostLast=name;
 frostMove={name,t:0,index:0,beats:frostPatterns[name].map(b=>b+Math.random()*.22),target:player.position.clone(),angle:boss.rotation.y};
 const anim=['FrostSwing1','FrostSwing2','FrostSwing3','FrostSwing4','FrostSwing5'][Math.floor(Math.random()*5)];bossPlay(anim,true);const duration=bossAction.getClip().duration;frostMove.beats=[duration*.55];frostMove.end=duration;cue(220,.18);
 if(name==='Ice Eruption'||name==='Frozen Rain'){const g=groundMark(name==='Frozen Rain'?2.2:2.8);g.position.set(player.position.x,.025,player.position.z);scene.add(g);frostMove.mark=g;}
}

const frostExtra=new Set(['Shattered Sky','Phantom Frost','Glacial Crossfire','Delayed Eclipse','Fractured Earth','Eternal Winter']);
const frostZones=[];
function frostZone(x,z,r,delay,rain=false){
 x=T.MathUtils.clamp(x,-FIELD_LIMIT,FIELD_LIMIT);z=T.MathUtils.clamp(z,-FIELD_LIMIT,FIELD_LIMIT);
 const g=groundMark(r);g.position.set(x,.035,z);scene.add(g);frostZones.push({g,r,left:delay,rain});
}
function updateFrostZones(dt){for(let i=frostZones.length-1;i>=0;i--){const q=frostZones[i];q.left-=dt;if(q.left<=0||bossDefeated){if(!bossDefeated){if(q.rain)frostRain(q.g.position);else{fantasyHit(q.g.position.x,q.g.position.z,q.r,28);const g=new T.Mesh(new T.ConeGeometry(q.r*.55,2.5,6),new T.MeshBasicMaterial({color:0xa8eaff,transparent:true,opacity:.7}));g.position.copy(q.g.position);g.position.y=1.25;scene.add(g);frostShots.push({g,kind:'visual',life:.45});}}scene.remove(q.g);q.g.children.forEach(c=>c.material.dispose());frostZones.splice(i,1);}}}
function extraFrost(m){const p=player.position,side=Math.random()<.5?-1:1;switch(m.name){
case 'Shattered Sky':for(let j=0;j<3;j++)frostZone(p.x+(Math.random()-.5)*12,p.z+(Math.random()-.5)*12,2.2,.8+Math.random()*.7,true);break;
case 'Phantom Frost':for(let j=0;j<3;j++)frostShot(true,side*(j-1)*.35);break;
case 'Glacial Crossfire':for(let j=0;j<5;j++)frostShot(false,(j-2)*.19+side*.12);break;
case 'Delayed Eclipse':frostZone(p.x,p.z,4,1+Math.random()*1.3);break;
case 'Fractured Earth':for(let j=0;j<3;j++)frostZone(p.x+(Math.random()-.5)*10,p.z+(Math.random()-.5)*10,2.7,.9+Math.random()*.8);break;
case 'Eternal Winter':if(m.index%2===0){frostRing();frostZone(p.x,p.z,3,1.2,true);}else{for(let j=0;j<3;j++)frostShot(true,(j-1)*.25);}break;
}}

function frostCombat(dt){updateFrostShots(dt);updateFrostZones(dt);
 const dx=player.position.x-boss.position.x,dz=player.position.z-boss.position.z,d=Math.hypot(dx,dz);
 if(!frostMove){
 if(d>.01){const a=Math.atan2(dx,dz);boss.rotation.y+=Math.atan2(Math.sin(a-boss.rotation.y),Math.cos(a-boss.rotation.y))*Math.min(1,dt*7);}
 frostAI.left-=dt;
 if(frostAI.left<=0||(frostAI.state==='approach'&&d<=3.1)){
 if(frostAI.state==='approach'||frostAI.state==='strafe'||frostAI.state==='retreat'){frostState('recover',.45+Math.random()*.45);bossPlay('Idle test');return;}
 if(bossCooldown>0){bossPlay('Idle test');return;}
 frostChoose(d);return;
 }
 let x=0,z=0,speed=0;
 if(d>.01){if(frostAI.state==='approach'){x=dx/d;z=dz/d;speed=Math.min(6.8,Math.max(0,d-3.1)/dt);}else if(frostAI.state==='strafe'){x=dz/d*frostAI.side;z=-dx/d*frostAI.side;speed=2.4;}else if(frostAI.state==='retreat'){x=-dx/d;z=-dz/d;speed=2.4;}}
 bossPlay(speed<=0?'Idle test':frostAI.state==='strafe'?(frostAI.side>0?'BossStrafeRight':'BossStrafeLeft'):frostAI.state==='retreat'?'BossRetreat':speed>3?'Heavy run v3':'Heavy walk v2');
 boss.position.x=T.MathUtils.clamp(boss.position.x+x*speed*dt,-FIELD_LIMIT,FIELD_LIMIT);boss.position.z=T.MathUtils.clamp(boss.position.z+z*speed*dt,-FIELD_LIMIT,FIELD_LIMIT);return;
 }
 const m=frostMove,prev=m.t;m.t+=dt;if(['Frost Combo','Glacial Slam','Frozen Wrath'].includes(m.name))swordContact(m,m.name==='Glacial Slam'?35:22);const beat=m.beats[Math.min(m.index,m.beats.length-1)],u=T.MathUtils.clamp((m.t-beat+.55)/.9,0,1),pose=Math.sin(Math.PI*u);
 if(m.index<m.beats.length&&prev<beat&&m.t>=beat){if(frostExtra.has(m.name))extraFrost(m);else if(m.name==='Frozen Crescent'||m.name==='Crystal Barrage')frostShot(m.name==='Frozen Crescent');else if(m.name==='Glacial Wave'){for(const a of [-.24,0,.24])frostShot(true,a);}else if(m.name==='Frost Breath'){for(const a of [-.3,-.15,0,.15,.3])frostShot(false,a,'mist');}else if(m.name==='Ice Tornado'){frostShot(false,0,'tornado');}else if(m.name==='Absolute Zero'){frostRing();}else if(m.name==='Frozen Rain'){frostRain(m.target);if(m.index===m.beats.length-1&&m.mark){scene.remove(m.mark);m.mark.children.forEach(c=>c.material.dispose());m.mark=null;}}else if(m.name==='Ice Eruption'){fantasyHit(m.target.x,m.target.z,2.8,30);if(m.mark){scene.remove(m.mark);m.mark.children.forEach(c=>c.material.dispose());m.mark=null;}}cue(110,.15);m.index++;}
 if(m.t>(m.end||m.beats[m.beats.length-1]+.65)){boss.position.y=0;frostMove=null;bossPlay('Idle test');bossCooldown=.8;frostState('recover',.8+Math.random()*.55);}
}
function updateBoss(dt){try{updateBossCore(dt);}finally{resolveArchitecture(boss,1.15);resolveArchitecture(player,.42);}}
function updateBossCore(dt){updateFire(dt);updateFireSpells(dt);if(!bossMixer)return;if(debugPaused){bossMixer.update(dt);return;}hp.hidden=false;if(bossDefeated){updateFrostShots(dt);updateFrostZones(dt);if(frostMove?.mark){scene.remove(frostMove.mark);frostMove.mark.children.forEach(c=>c.material.dispose());frostMove.mark=null;}return;}if(!phaseTwo&&bossHP<=2000){if(!finalAwakened){finalAwakened=true;cue(55,.8);fireBurst(boss.position.x,boss.position.z,4);}for(let j=0;j<2;j++)fireTrail(boss.position.clone().add(new T.Vector3((Math.random()-.5)*2,Math.random()*3,(Math.random()-.5)*2)),1.7);}hitGrace=Math.max(0,hitGrace-dt);hitFlash=Math.max(0,hitFlash-dt);hp.style.borderColor=hitFlash?'#fff':'#a78a75';for(const [b,q] of swordRestore)b.quaternion.copy(q);swordRestore.clear();bossMixer.update(dt);bossCooldown=Math.max(0,bossCooldown-dt);reactionCooldown=Math.max(0,reactionCooldown-dt);for(let i=effects.length-1;i>=0;i--){const e=effects[i];e.t+=dt;const k=Math.min(1,e.t/.55);e.g.scale.setScalar(.3+e.r*k);e.g.children.forEach(m=>m.material.opacity=(1-k)*.65);if(k===1){scene.remove(e.g);e.g.children.forEach(m=>m.material.dispose());effects.splice(i,1);}}
if(phaseTwo){updateFrostShots(dt);updateFrostZones(dt);adaptiveCombat(dt);return;}
for(let i=bossProjectiles.length-1;i>=0;i--){const p=bossProjectiles[i];p.life-=dt;const before=p.g.position.clone();p.g.position.addScaledVector(p.dir,dt*9);fireTrail(p.g.position,1.15);const aim=player.position.clone().add(new T.Vector3(0,.8,0));const along=T.MathUtils.clamp(aim.clone().sub(before).dot(p.dir),0,dt*9);if(before.addScaledVector(p.dir,along).distanceTo(aim)<.55){fantasyHit(player.position.x,player.position.z,1,35);p.life=0;}if(p.life<=0){scene.remove(p.g);p.g.geometry.dispose();p.g.material.dispose();bossProjectiles.splice(i,1);}}
for(let i=bossWaves.length-1;i>=0;i--){const w=bossWaves[i];w.r+=dt*7;w.g.scale.set(w.r,1,w.r);for(let j=0;j<12;j++){const a=w.crescent?w.angle-Math.PI/3+j*(Math.PI*2/3)/11:j*6.283/12+Math.random()*.3;fireTrail(new T.Vector3(w.g.position.x+Math.sin(a)*w.r,.4,w.g.position.z+Math.cos(a)*w.r),1.3);}const d=Math.hypot(player.position.x-w.g.position.x,player.position.z-w.g.position.z);const wa=Math.atan2(player.position.x-w.g.position.x,player.position.z-w.g.position.z)-w.angle;if(!w.hit&&(!w.crescent||Math.abs(Math.atan2(Math.sin(wa),Math.cos(wa)))<=Math.PI/3)&&d>=w.r-dt*7-.65&&d<=w.r+.65){fantasyHit(player.position.x,player.position.z,1,w.damage);w.hit=true;}if(w.r>13){scene.remove(w.g);w.g.children.forEach(m=>m.material.dispose());bossWaves.splice(i,1);}}
if(breath){breathFrame(dt);return;}if(swordMove){swordFrame(dt);return;}if(charge){updateCharge(dt);return;}
if(extraMove){const prev=extraTime;extraTime+=dt;for(let i=extraMarks.length-1;i>=0;i--){const g=extraMarks[i];if((extraMove==='Meteor Rain'||extraMove==='Volcanic Storm'||extraMove==='Meteor Apocalypse'||extraMove==='Hellstorm')&&g.userData.delay-extraTime<1.1)meteorVisual(g,T.MathUtils.clamp((g.userData.delay-extraTime)/1.1,0,1));if(extraTime>=g.userData.delay){removeMeteor(g);if(catMoves.includes(extraMove)){cue(65,.25);for(let j=0;j<18;j++)fireParticle(new T.Vector3(g.position.x+Math.cos(j)*.8,.2,g.position.z+Math.sin(j)*.8),2.2,1.1,new T.Vector3(Math.cos(j)*2,7+Math.random()*5,Math.sin(j)*2));}const r=g.scale.x;if(!['Crimson Orbs','Hellfire Wave','Twin Wave','Orb Barrage','Flame Crescent'].includes(extraMove)){fantasyHit(g.position.x,g.position.z,r,({'Hellfire Burst':65,'Meteor Rain':50,'Flame Trail':45,'Ring Prison':75,'Eruption':50,'Infernal Blade':65,'Magma Eruption':55,'Volcanic Storm':55,'Meteor Apocalypse':65,'Volcanic Cataclysm':55,'Crimson Eclipse':55,'Hellstorm':45})[extraMove]||30);pulse(g.position.x,g.position.z,r);}scene.remove(g);g.children.forEach(m=>m.material.dispose());extraMarks.splice(i,1);}}if(!extraFired&&extraTime>=extraWindup){extraFired=true;if(extraMove==='Crimson Eclipse'){spawnWave();scene.background.setHex(0x351023);scene.fog.color.setHex(0x351023);}if(extraMove==='Hellstorm')spawnVolley(11);if(extraMove==='Crimson Orbs'||extraMove==='Orb Barrage')spawnVolley(extraMove==='Orb Barrage'?15:9);if(extraMove==='Hellfire Wave'||extraMove==='Twin Wave'||extraMove==='Flame Crescent')spawnWave();}if(prev<extraWindup+.75&&extraTime>=extraWindup+.75){if(extraMove==='Twin Wave')spawnWave();if(extraMove==='Orb Barrage')spawnVolley(9);}if(extraTime>=extraDuration){if(extraMove==='Crimson Eclipse'){scene.background.setHex(phaseTwo?0x526f89:0x75321d);scene.fog.color.setHex(phaseTwo?0x526f89:0x75321d);}clearMarks();extraMove='';restBoss();}return;}
if(bossTimer>0){const prev=bossTimer;bossTimer-=dt;if(bossState==='Infernal Slam'){const elapsed=(bossSlamDuration-bossTimer),previous=(bossSlamDuration-prev);const phase=v=>v<2?v*2:v<3?4+(v-2):5+(v-3);const t=phase(elapsed),old=phase(previous);const clip=bossAction.getClip().duration;bossAction.time=clip*(t<.65?.1+.3*t/.65:t<4?.4:t<5?.4+.42*(t-4):.82+.18*Math.min(1,(t-5)/.9));bossMixer.update(0);warning.visible=t<5;if(t<4){slamTarget.set(player.position.x,0,player.position.z);}marker.position.x=slamTarget.x;marker.position.z=slamTarget.z;marker.children[1].material.color.setHex(t<4?0xff2233:0xffccaa);const rise=Math.min(1,t/.65),fall=T.MathUtils.clamp((t-4)/1,0,1);boss.position.y=t<.65?7*(1-(1-rise)**2):7*(1-fall**2);const travel=T.MathUtils.clamp((t-4)/1,0,1);boss.position.x=T.MathUtils.lerp(slamStart.x,slamTarget.x,travel);boss.position.z=T.MathUtils.lerp(slamStart.z,slamTarget.z,travel);if(old<5&&t>=5){pulse(slamTarget.x,slamTarget.z,2.4);fantasyHit(slamTarget.x,slamTarget.z,2.4,80);}}else if(bossState==='Hellfire Burst'&&prev> .6&&bossTimer<=.6){pulse(boss.position.x,boss.position.z,3.4);fantasyHit(boss.position.x,boss.position.z,3.4,40);}if(bossTimer<=0){warning.visible=false;restBoss();}return;}
adaptiveCombat(dt);}

// Prefer authored FBX poses over the experimental procedural wrist steering.
async function bossAnimationClips(bones){
 const clips=originalBossClips(bones), ref=await load(fb,'T-Pose (2).fbx');
 if(ref.animations.length){const mixer=new T.AnimationMixer(ref);mixer.clipAction(ref.animations[0]).play();mixer.update(0);}
 ref.updateMatrixWorld(true);
 const source=new Map(), target=new Map();
 ref.traverse(b=>{if(b.isBone)source.set(norm(b.name),{world:b.getWorldQuaternion(new T.Quaternion()),parent:b.parent.getWorldQuaternion(new T.Quaternion())});});
 for(const [k,b] of bones)target.set(k,{world:b.getWorldQuaternion(new T.Quaternion()),parent:b.parent.getWorldQuaternion(new T.Quaternion())});
 const files=[['Idle test','boss_sword and shield idle.fbx'],['Heavy walk v2','Walking (2).fbx'],['Heavy run v3','boss_sword and shield run.fbx'],['BossStrafeLeft','boss_sword and shield strafe.fbx'],['BossStrafeRight','boss_sword and shield strafe (2).fbx'],['FrostSwing1','Heavy Weapon Swing.fbx'],['FrostSwing2','Great Sword Slash.fbx'],['FrostSwing3','Sword And Shield Attack.fbx'],['FrostSwing4','Great Sword Jump Attack.fbx'],['FrostSwing5','One Hand Club Combo.fbx'],['Stomp','Stomp.fbx'],['Kick','Great Sword Kick.fbx'],['RunJumpSlash','Standing Melee Run Jump Attack.fbx'],['BossRoll','Sprinting Forward Roll.fbx'],['AdvanceSlash','Sword And Shield Slash(2).fbx'],['ThroneRise','Sit To Stand.fbx'],['NineCast','Standing 1H Cast Spell 01.fbx'],['NineRelease','Standing 2H Magic Attack 02.fbx'],['InfernalBreath','Zombie Scream.fbx']];
 for(const [name,file] of files){try{
 const asset=await tracked(fb,'assets/'+encodeURIComponent(file)+'?v=3',{optional:!(name==='ThroneRise'||name.startsWith('FrostSwing'))}), clip=asset.animations[0],tracks=[];
 if(!clip)throw Error('Missing clip');
 for(const tr of clip.tracks){const i=tr.name.lastIndexOf('.'),k=norm(tr.name.slice(0,i)),b=bones.get(k),r=source.get(k),d=target.get(k);if(!b||!r||!d||!tr.name.endsWith('.quaternion'))continue;
 const left=d.parent.clone().invert().multiply(r.parent),right=r.world.clone().invert().multiply(d.world),values=tr.values.slice(),q=new T.Quaternion();
 for(let j=0;j<values.length;j+=4)q.fromArray(values,j).premultiply(left).multiply(right).normalize().toArray(values,j);
 tracks.push(new T.QuaternionKeyframeTrack(b.name+'.quaternion',tr.times,values));}
 if(!tracks.length)throw Error('No matching bones');
 const index=clips.findIndex(c=>c.name===name);const retargeted=new T.AnimationClip(name,clip.duration,tracks);if(index>=0)clips[index]=retargeted;else clips.push(retargeted);
 }catch(e){if(name==='ThroneRise'||name.startsWith('FrostSwing'))throw Error(file+': '+e.message);console.warn('Boss animation fallback',name,e);}}
 return clips;
}
function originalBossClips(bones){
 const base={rightarm:[0,0,70],leftarm:[0,0,-75],rightforearm:[0,35,0],leftforearm:[0,-25,0],righthand:[0,0,-12],lefthand:[0,0,8],spine:[5,0,0]};
 const pose=(p={})=>({...base,...p});
 const idle=pose(), wind=pose({rightarm:[-20,-45,45],rightforearm:[0,105,0],righthand:[0,-20,25],rightshoulder:[0,-12,0],spine:[-8,-18,0],hips:[0,-8,0],rightupleg:[-18,0,0],leftupleg:[12,0,0],rightleg:[28,0,0]}), swing=pose({rightarm:[15,55,65],rightforearm:[0,15,0],righthand:[0,20,-25],rightshoulder:[0,12,0],spine:[12,18,0],hips:[0,8,0],leftupleg:[-25,0,0],leftleg:[35,0,0]}), high=pose({rightarm:[-65,0,35],rightforearm:[0,90,0],righthand:[0,-15,20],leftarm:[-20,0,-65],spine:[-15,0,0],rightupleg:[-15,0,0],leftupleg:[-15,0,0]}), down=pose({rightarm:[25,0,75],rightforearm:[0,20,0],righthand:[0,15,-20],spine:[32,0,0],rightupleg:[-35,0,0],leftupleg:[-35,0,0],rightleg:[55,0,0],leftleg:[55,0,0]});
 function gait(t,amp,side=0){const a=Math.sin(t*Math.PI*2)*amp;return pose({rightupleg:[a,0,side],leftupleg:[-a,0,side],rightleg:[Math.max(0,-a)*1.4,0,0],leftleg:[Math.max(0,a)*1.4,0,0],leftarm:[-a*.45,0,-75],spine:[amp*.18,0,side*.2],hips:[0,a*.12,0]});}
 function clip(name,d,frames){const tracks=[];for(const [k,b] of bones){const rest=b.quaternion.clone(),parent=b.parent.getWorldQuaternion(new T.Quaternion()),inv=parent.clone().invert(),values=[];for(const [,p] of frames){const a=p[k]||[0,0,0],q=new T.Quaternion().setFromEuler(new T.Euler(...a.map(T.MathUtils.degToRad),'XYZ'));values.push(...inv.clone().multiply(q).multiply(parent).multiply(rest).normalize().toArray());}tracks.push(new T.QuaternionKeyframeTrack(b.name+'.quaternion',frames.map(f=>f[0]*d),values));}return new T.AnimationClip(name,d,tracks);}
 const attack=(name,d,w,h)=>clip(name,d,[[0,idle],[.28,w],[.40,w],[.58,h],[.76,h],[1,idle]]);
 return [clip('Idle test',2,[[0,idle],[.5,pose({spine:[8,0,0]})],[1,idle]]),...[['Heavy walk v2',1.1,24,0],['Heavy run v3',.65,48,0],['BossStrafeLeft',.9,20,-18],['BossStrafeRight',.9,20,18],['BossRetreat',1,24,0]].map(([n,d,a,side])=>clip(n,d,[0,.25,.5,.75,1].map(t=>[t,gait(n==='BossRetreat'?1-t:t,a,side)]))),attack('FrostSwing1',1.5,wind,swing),attack('FrostSwing2',1.8,high,down),attack('FrostSwing3',1.35,swing,wind),attack('FrostSwing4',2.1,high,swing),attack('Infernal Slam',2,high,down),attack('Hellfire Burst',2,high,down),clip('Awakening',3,[[0,idle],[.5,high],[1,idle]])];
}

// Phase-one fire spell visuals, independent of the player spell system.
const fireModels={}, fireSpells=[], fireCooldown={};
const fireFiles={orb:'anime_vfx(1).glb',vortex:'stylized_fire_tornado(1).glb',crescent:'golden_crescent_with_ramadan_pattern.glb',base:'magic_ring_-_red.glb',ring:'fire_portal_ramp__fantasy_obstacle_game_asset.glb'};
async function loadFireModels(){await Promise.all(Object.entries(fireFiles).map(async ([k,file])=>{try{const a=await tracked(gl,'assets/'+encodeURIComponent(file),{optional:true,background:true});fireModels[k]=a;}catch(e){console.warn('Fire asset fallback',file,e);}}));}
function fireVisual(key,size,part){const root=new T.Group();const a=fireModels[key];let obj;if(a){a.scene.updateMatrixWorld(true);if(part){const mesh=a.scene.getObjectByName(part);if(mesh){obj=mesh.clone();mesh.matrixWorld.decompose(obj.position,obj.quaternion,obj.scale);}}else obj=a.scene.clone(true);}
if(!obj)obj=new T.Mesh(key==='orb'?new T.SphereGeometry(.5,16,12):new T.TorusGeometry(.5,.08,8,32),new T.MeshBasicMaterial({color:0xff6611}));
const wrap=new T.Group();wrap.add(obj);wrap.updateMatrixWorld(true);const bounds=new T.Box3().setFromObject(wrap), center=bounds.getCenter(new T.Vector3()), dim=bounds.getSize(new T.Vector3());obj.position.sub(center);wrap.scale.setScalar(size/Math.max(dim.x,dim.y,dim.z,.001));root.add(wrap);obj.traverse(m=>{if(m.isMesh){m.material=Array.isArray(m.material)?m.material.map(x=>x.clone()):m.material.clone();for(const mat of [].concat(m.material)){if(mat.emissive){mat.emissive.setHex(0xff4400);mat.emissiveIntensity=1.3;}}}});if(a?.animations.length&&!part){const mix=new T.AnimationMixer(obj);mix.clipAction(a.animations[0]).play();root.userData.mix=mix;}return root;}
function clearFireSpells(){for(const e of fireSpells)removeFireVisual(e.g);fireSpells.length=0;}
function removeFireVisual(g){scene.remove(g);g.traverse(m=>{if(m.isMesh)for(const mat of [].concat(m.material))mat.dispose();});}
function fireSpell(name){const g=new T.Group(), origin=boss.position.clone(), aim=player.position.clone();aim.y=0;const dir=aim.clone().sub(origin);dir.y=0;dir.normalize();g.position.copy(origin);const e={g,name,dir,t:0,hit:false,trail:0};
if(name==='Infernal Fireball'){g.add(fireVisual('orb',1.3,'Object_4'));g.position.y=1.2;e.life=3;}
if(name==='Flame Vortex'){g.add(fireVisual('vortex',10.2));g.position.y=5.1;e.life=4;}
if(name==='Infernal Shockwave'){const r=fireVisual('orb',2,'Object_10');g.add(r);g.position.y=.15;e.life=2;}
if(name==='Blazing Crescent'){g.add(fireVisual('crescent',2.6));g.position.y=1.1;g.rotation.y=Math.atan2(dir.x,dir.z);e.life=3;}
if(name==='Volcanic Eruption'){g.position.copy(aim);g.add(fireVisual('base',3));const col=new T.Group();for(let i=0;i<6;i++){const r=fireVisual('ring',2.4-i*.12,'Torus.002_Material.001_0');r.rotation.x=Math.PI/2;r.position.y=.5+i*.55;col.add(r);}col.visible=false;g.add(col);e.col=col;e.life=3;}
scene.add(g);fireSpells.push(e);}
function updateFireSpells(dt){if(phaseTwo||phaseTransition||bossDefeated||debugPaused){clearFireSpells();return;}for(const k of Object.keys(fireCooldown))fireCooldown[k]=Math.max(0,fireCooldown[k]-dt);for(let i=fireSpells.length-1;i>=0;i--){const e=fireSpells[i],g=e.g;e.t+=dt;g.traverse(n=>n.userData.mix?.update(dt));let radius=1,active=true;if(e.name==='Volcanic Eruption'){active=e.t>1;e.col.visible=active;e.col.rotation.y+=dt;radius=1.5;}else if(e.name==='Infernal Shockwave'){const r=.5+e.t*6;g.scale.set(r,1,r);radius=.7;active=Math.abs(Math.hypot(player.position.x-g.position.x,player.position.z-g.position.z)-r)<radius;}else{g.position.addScaledVector(e.dir,dt*(e.name==='Flame Vortex'?2.5:8));if(e.name==='Flame Vortex')g.rotation.y+=dt;radius=e.name==='Flame Vortex'?4.2:1;}
if(active&&!e.hit){const near=e.name==='Infernal Shockwave'||Math.hypot(player.position.x-g.position.x,player.position.z-g.position.z)<radius;if(near){fantasyHit(player.position.x,player.position.z,1,37.5);e.hit=true;}}
e.trail+=dt;if(active&&e.trail>.07){e.trail=0;for(let j=0;j<3;j++){const a=Math.random()*Math.PI*2,r=e.name==='Infernal Shockwave'?g.scale.x:radius*Math.random();fireTrail(new T.Vector3(g.position.x+Math.cos(a)*r,e.name==='Volcanic Eruption'?Math.random()*3:g.position.y,g.position.z+Math.sin(a)*r),1.1);}}if(e.t>=e.life){removeFireVisual(g);fireSpells.splice(i,1);}}}

const adaptive={level:1,clock:0,hp:8000,playerHP:100,rolls:0,casts:0,far:0,wasRoll:false,wasCast:false,action:null,wait:1,last:'',magicLast:false,recent:[],rollRate:0,castRate:0,rangeRate:0,reason:'opening'};
// Rolling, local-only gameplay memory; sampled in simulation time.
const combatMemory={time:0,next:0,samples:[],events:[],last:null,profile:{guard:0,retreat:0,magic:0,roll:0,melee:0}};
function updateCombatMemory(dt,d){
 const M=combatMemory; M.time+=dt;
 const state={cast:casting>0,roll:rolling,melee:attacking};
 for(const k of ['cast','roll','melee'])if(state[k]&&!M.last?.[k])M.events.push({t:M.time,k});
 M.last=state;
 if(M.time<M.next)return M.profile;
 M.next=M.time+.2;
 const prev=M.samples.at(-1),x=player.position.x,z=player.position.z;
 const retreat=prev&&d>4&&((x-prev.x)*(x-boss.position.x)+(z-prev.z)*(z-boss.position.z))/Math.max(d,.01)>.12;
 M.samples.push({t:M.time,x,z,guard:equipment==='3'&&!!shield&&keys.has('k')&&!rolling&&!jumping&&recovery<=0,retreat:!!retreat});
 M.samples=M.samples.filter(v=>v.t>M.time-20);M.events=M.events.filter(v=>v.t>M.time-20);
 const weight=v=>Math.exp(-(M.time-v.t)/7),total=M.samples.reduce((a,v)=>a+weight(v),0);
 const fraction=k=>M.samples.reduce((a,v)=>a+(v[k]?weight(v):0),0)/Math.max(total,15);
 const count=k=>M.events.reduce((a,v)=>a+(v.k===k?weight(v):0),0);
 M.profile={guard:fraction('guard'),retreat:fraction('retreat'),magic:Math.min(1,count('cast')/4),roll:Math.min(1,count('roll')/5),melee:Math.min(1,count('melee')/5)};
 return M.profile;
}
const aiPanel=document.createElement('div');Object.assign(aiPanel.style,{position:'fixed',right:'12px',bottom:'75px',color:'white',background:'#101820cc',padding:'8px',font:'12px monospace',zIndex:10,display:'none',pointerEvents:'none'});document.body.append(aiPanel);addEventListener('keydown',e=>{if(e.code==='F7'){e.preventDefault();aiPanel.style.display=aiPanel.style.display==='none'?'block':'none';}});
// Weighted animation variety for the fictional boss encounter.
function chooseBossAnimation(A,d,level){
 const pool=[['FrostSwing1',3],['FrostSwing2',3],['FrostSwing3',3],['FrostSwing5',2],['FrostSwing4',level>=3?2:.7],['AdvanceSlash',3],['RunJumpSlash',d>3?5:0]];
 const variety=1+Math.min(2,A.rollRate+A.castRate);
 const candidates=pool.filter(([n,w])=>n!==A.last&&w>0&&bossActions[n]).map(([n,w])=>[n,w/Math.pow(variety+1,A.recent.filter(x=>x===n).length)]);
 let r=Math.random()*candidates.reduce((sum,x)=>sum+x[1],0);
 for(const [n,w] of candidates){r-=w;if(r<=0)return n;}return candidates.at(-1)[0];
}
function beginPhysicalKnockdown(){knockStage=1;knockTime=actions.Knockdown.getClip().duration;attacking=rolling=jumping=false;attackRequested=rollRequested=jumpRequested=false;casting=0;player.position.y=0;resolveArchitecture(player,.42);restoreStaffGrip();for(const [b,q] of castRestore)b.quaternion.copy(q);castRestore.clear();for(const action of fading.keys())action.stop();fading.clear();if(active)active.stop();active=undefined;play('Knockdown');}

let nineTemplate=null,nineBlades=[],nineCooldown=8;
const ninePool=[];
function takeNine(){const g=ninePool[nineBlades.length];g.visible=true;scene.add(g);nineBlades.push({g,dir:null,life:0,trail:0});}
async function initNineBlades(){
 const asset=await load(gl,'sword.glb'); const model=asset.scene;
 const remove=[];model.traverse(o=>{if(o.isLight||o.isCamera)remove.push(o);});remove.forEach(o=>o.removeFromParent());
 model.updateMatrixWorld(true);const bounds=new T.Box3().setFromObject(model),size=bounds.getSize(new T.Vector3()),center=bounds.getCenter(new T.Vector3());
 const root=new T.Group(),pivot=new T.Group();model.position.sub(center);pivot.add(model);root.add(pivot);
 // The supplied mesh extends along local negative Z; its authored transforms put the tip along world +Z.
 const axis=size.y>size.z&&size.y>size.x?'y':size.x>size.z?'x':'z';
 if(axis==='y')pivot.rotation.x=Math.PI/2;else if(axis==='x')pivot.rotation.y=-Math.PI/2;
 root.scale.setScalar(2.4/Math.max(size.x,size.y,size.z));
 model.traverse(o=>{if(o.isMesh){o.material=Array.isArray(o.material)?o.material.map(m=>m.clone()):o.material.clone();for(const m of [].concat(o.material)){if(m.emissive){m.emissive.setHex(0xff3900);m.emissiveIntensity=.8;}}}});
 nineTemplate=new T.Group();nineTemplate.add(root);
 for(let i=0;i<9;i++)ninePool.push(nineTemplate.clone(true));
}
function clearNine(){for(const b of nineBlades)scene.remove(b.g);nineBlades=[];}
function nineFrame(m,dt,turn){
 turn();
 const A=adaptive;
 if(m.t<10){
  const count=Math.min(9,Math.floor(m.t/.98));
  while(nineBlades.length<count){takeNine();}
 }else if(!m.released){m.released=true;bossPlay('NineRelease',true);bossTimer=0;bossAction.setEffectiveTimeScale(1.35);cue(140,.25);}
 if(m.released){while(nineBlades.length<9){takeNine();}}
 for(let i=0;i<nineBlades.length;i++){
  const b=nineBlades[i];if(b.done)continue;
  if(!b.dir){const a=(i-4)*.22;const offset=new T.Vector3(Math.sin(a)*6,5.4+Math.cos(a)*2,0).applyAxisAngle(new T.Vector3(0,1,0),boss.rotation.y);b.g.position.copy(boss.position).add(offset);b.g.rotation.set(-Math.PI/2,boss.rotation.y,0);
   if(m.released&&m.t>=10.45+i*.4){b.dir=player.position.clone().add(new T.Vector3(0,1,0)).sub(b.g.position).normalize();b.g.quaternion.setFromUnitVectors(new T.Vector3(0,0,1),b.dir);b.life=12;cue(240,.1);}
  }
  if(b.dir){const start=b.g.position.clone(),step=dt*(m.speed||36);b.g.position.addScaledVector(b.dir,step);b.life-=dt;const aim=player.position.clone().add(new T.Vector3(0,1,0));const q=start.addScaledVector(b.dir,T.MathUtils.clamp(aim.clone().sub(start).dot(b.dir),0,step));if(q.distanceTo(aim)<.85){applyPlayerHit(22);if(dead)return;b.life=0;}if(b.life<=0||b.g.position.y<-.5){scene.remove(b.g);b.done=true;continue;}}
  b.trail+=dt;if(b.trail>.065){b.trail=0;fireTrail(b.g.position,.95);fireTrail(b.g.position.clone().add(new T.Vector3(0,0,.6).applyQuaternion(b.g.quaternion)),.65);}
 }
 if(m.released&&nineBlades.length===9&&nineBlades.every(b=>b.done)){clearNine();A.action=null;A.wait=.8;nineCooldown=24;bossPlay('Idle test');}
}


let breathLight=null,breathCooldown=12;
function clearBreathAttack(){if(breathLight)breathLight.intensity=0;}
function startBreathAttack(A){clearBreathAttack();A.reason='Infernal Breath';bossPlay('InfernalBreath',true);bossAction.setEffectiveTimeScale(bossAction.getClip().duration/5.1);bossTimer=0;A.action={kind:'firebreath',t:0,emit:0,hit:false,angle:null};breathCooldown=18;}
function breathAttackFrame(m,dt,turn){const A=adaptive;if(!breathLight){breathLight=new T.PointLight(0xff7022,0,20,2);scene.add(breathLight);}if(m.t<1.5)turn();else if(m.angle===null)m.angle=boss.rotation.y;
 const u=T.MathUtils.clamp((m.t-1.5)/3,0,1), angle=m.angle===null?boss.rotation.y:m.angle-Math.PI/3+u*Math.PI*2/3;
 if(m.angle!==null)boss.rotation.y=angle;
 if(m.t>=4.5){clearBreathAttack();if(m.t>=5.1){A.action=null;A.wait=.8;bossPlay('Idle test');}return;}
 boss.updateMatrixWorld(true);if(m.head===undefined){m.head=null;boss.traverse(o=>{if(o.isBone&&/head$/i.test(o.name))m.head=o;});}const head=m.head;const dir=new T.Vector3(Math.sin(angle),0,Math.cos(angle));const mouth=head?head.getWorldPosition(new T.Vector3()):boss.position.clone().add(new T.Vector3(0,2.6,0));mouth.addScaledVector(dir,.35);breathLight.position.copy(mouth);breathLight.intensity=m.t<1.5?3*m.t:18+5*Math.sin(m.t*39);
 const emissionStep=lowMemoryDevice?.05:.035;m.emit+=dt;while(m.emit>=emissionStep){m.emit-=emissionStep;if(m.t<1.5){fireTrail(mouth,.3+m.t*.2);continue;}for(let i=0;i<7;i++){const r=1+i*2.5,side=(Math.random()-.5)*(.3+r*.13);const pos=mouth.clone().addScaledVector(dir,r);pos.x+=Math.cos(angle)*side;pos.z-=Math.sin(angle)*side;pos.y=T.MathUtils.lerp(mouth.y,.65,r/18)+(Math.random()-.5)*.5;fireParticle(pos,.5+r*.16,.18+Math.random()*.15,dir.clone().multiplyScalar(3).add(new T.Vector3(0,1.2,0)));}}
 if(m.angle!==null&&!m.hit){const dx=player.position.x-boss.position.x,dz=player.position.z-boss.position.z,d=Math.hypot(dx,dz),diff=a=>Math.atan2(Math.sin(a),Math.cos(a)),bearing=Math.atan2(dx,dz);if(d<18&&Math.abs(diff(bearing-m.angle))<=Math.PI/3&&Math.abs(diff(bearing-angle))<.16&&player.position.y<2&&!dodgeInvulnerable()&&hitGrace<=0){m.hit=true;applyPlayerHit(35);}}
}


const STORM_METEOR_COUNT=24, STORM_SPAWN_WINDOW=5, STORM_FALL_DURATION=1.25;
const STORM_POOL_SIZE=Math.ceil(STORM_FALL_DURATION*STORM_METEOR_COUNT/STORM_SPAWN_WINDOW)+2;
const stormPool=[], crescentPool=[]; let stormCooldown=8, crescentCooldown=5;
async function initNewMagic(){
 const asset=await optionalIce(gl,'assets/meteor.glb');
 const root=new T.Group(); const model=asset?.scene||new T.Mesh(meteorGeo,meteorMat);
 const remove=[];model.traverse(o=>{if(o.isLight||o.isCamera)remove.push(o);});remove.forEach(o=>o.removeFromParent());
 model.updateMatrixWorld(true);const bounds=new T.Box3().setFromObject(model),size=bounds.getSize(new T.Vector3());model.position.sub(bounds.getCenter(new T.Vector3()));root.add(model);root.scale.setScalar(2/Math.max(size.x,size.y,size.z,.01));
 
 for(let i=0;i<STORM_POOL_SIZE;i++){const rock=root.clone(true);stormPool.push({rock,inUse:false});}
 const group=new T.Group();
 // Local +Y travels forward, local -Z rises after the launch rotation.
 const pos=[],uv=[],idx=[];
 for(let layer=0;layer<3;layer++){
  for(let i=0;i<=64;i++){
   const x=i/32-1,curve=1-x*x,base=pos.length/3;
   for(let j=0;j<2;j++){
    const h=Math.sqrt(curve);
    pos.push(6*x,(1.8-.46*layer)*curve-j*h*[.42,1.35,2.5][layer],
      h*(.16-j*[1.65,2.2,.28][layer]));
    uv.push(i/64,j);
   }
   if(i<64)idx.push(base,base+1,base+2,base+2,base+1,base+3);
  }
 }
 const geo=new T.BufferGeometry();
 geo.setAttribute('position',new T.Float32BufferAttribute(pos,3));
 geo.setAttribute('uv',new T.Float32BufferAttribute(uv,2));geo.setIndex(idx);
 const mat=new T.ShaderMaterial({
  transparent:true,depthWrite:false,side:T.DoubleSide,forceSinglePass:true,
  uniforms:{age:{value:0}},
  vertexShader:`
   varying vec2 v; varying float seed;
   void main(){v=uv;seed=position.y*.83;
    gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);}
  `,
  fragmentShader:`
   varying vec2 v;varying float seed;uniform float age;
   float hash(vec2 p){
    vec3 q=fract(p.xyx*vec3(.1031,.103,.0973));
    q+=dot(q,q.yzx+33.33);return fract((q.x+q.y)*q.z);
   }
   float noise(vec2 p){
    vec2 a=floor(p),b=fract(p);b=b*b*(3.-2.*b);
    return mix(mix(hash(a),hash(a+vec2(1,0)),b.x),
               mix(hash(a+vec2(0,1)),hash(a+vec2(1,1)),b.x),b.y);
   }
   void main(){
    float y=v.y,t=age*4.8;
    vec2 p=vec2(v.x*27.+seed*3.,y*3.-t);
    p.x+=y*(1.6*sin(v.x*44.+t*1.3)+2.8*(noise(p*.76)-.5));
    float f=.62*noise(p)+.28*noise(p*2.21)+.10*noise(p*5.03);
    float d=.24+1.35*f-y*1.19-.27*abs(2.*v.x-1.);
    float alpha=smoothstep(.0,.13,d)*smoothstep(.0,.045,y)*(1.-smoothstep(.76,1.,y));
    if(alpha<.015)discard;
    float rim=1.-smoothstep(.07,.28,d);
    vec3 col=mix(vec3(.012,.006,.022),vec3(.76,.63,.92),rim);
    col+=vec3(.47,.35,.6)*(1.-smoothstep(.02,.105,y));
    gl_FragColor=vec4(col,alpha);
   }
  `
 });
 const flames=new T.Mesh(geo,mat);group.add(flames);crescentPool.push(group);
 const warm=[stormPool[0].rock,group];for(const g of warm){g.position.set(0,2,8);scene.add(g);}try{await renderer.compileAsync(scene,camera);renderer.render(scene,camera);}finally{for(const g of warm)scene.remove(g);}
}
function clearNewMagic(){for(const p of stormPool){scene.remove(p.rock);p.inUse=false;}for(const g of crescentPool)scene.remove(g);}
function startNewMagic(A,kind){clearNewMagic();A.reason=kind==='storm'?'Meteor Storm':'Black Flame Crescent';bossPlay(kind==='storm'?(bossActions.NineCast?'NineCast':'Hellfire Burst'):'FrostSwing2',true);bossAction.setEffectiveTimeScale(bossAction.getClip().duration/(kind==='storm'?2:1.8));bossTimer=0;A.action={kind,t:0,next:0,shots:[],fired:false};if(kind==='storm')stormCooldown=22;else crescentCooldown=16;}
function newMagicFrame(m,dt,turn){const A=adaptive;if(m.kind==='storm'){
 if(m.t<1)turn();while(m.next<STORM_METEOR_COUNT&&m.t>=1+m.next*STORM_SPAWN_WINDOW/STORM_METEOR_COUNT){const p=stormPool.find(p=>!p.inUse);if(!p)break;p.inUse=true;const i=m.next++,a=i*2.399,r=i%3===0?0:2.8;const x=T.MathUtils.clamp(player.position.x+Math.cos(a)*r,-FIELD_LIMIT,FIELD_LIMIT),z=T.MathUtils.clamp(player.position.z+Math.sin(a)*r,-FIELD_LIMIT,FIELD_LIMIT);p.rock.position.set(x,18,z);p.rock.rotation.set(0,i*2.399,0);scene.add(p.rock);m.shots.push({p,x,z,start:m.t,trail:0,done:false});}
 for(const q of m.shots){if(q.done)continue;const u=Math.min(1,(m.t-q.start)/STORM_FALL_DURATION);q.p.rock.position.y=.65+17.35*(1-u*u);q.p.rock.rotation.x+=dt*2;q.trail+=dt;if(q.trail>.09){q.trail=0;fireTrail(q.p.rock.position,1.2);}if(u>=1){q.done=true;q.p.inUse=false;scene.remove(q.p.rock);fantasyHit(q.x,q.z,1.85,30);if(dead)return;for(let i=0;i<5;i++)fireTrail(q.p.rock.position,1.5);}}
 if(m.next===STORM_METEOR_COUNT&&m.shots.every(q=>q.done)){clearNewMagic();A.action=null;A.wait=.8;bossPlay('Idle test');}return;
 }if(m.t<1.5){turn();return;}const g=crescentPool[0];if(!m.fired){m.fired=true;m.angle=Math.atan2(player.position.x-boss.position.x,player.position.z-boss.position.z);m.dir=new T.Vector3(Math.sin(m.angle),0,Math.cos(m.angle));g.position.copy(boss.position).addScaledVector(m.dir,2);g.position.y=1.0;g.rotation.set(Math.PI/2,m.angle,0,'YXZ');scene.add(g);m.life=2.5;}
 const dx=player.position.x-g.position.x,dz=player.position.z-g.position.z,along=dx*m.dir.x+dz*m.dir.z,side=dx*m.dir.z-dz*m.dir.x,step=dt*30;g.position.addScaledVector(m.dir,step);m.life-=dt;g.children[0].material.uniforms.age.value=m.t;
 const curve=1-Math.min(1,side*side/36),front=1.8*curve,back=.8625*curve;
 if(!m.hit&&Math.abs(side)<6.2&&along>=back-.65&&along<=step+front+.65&&player.position.y<2.0){m.hit=true;
  const before=playerHP;
  applyPlayerHit(65);
  if(dead)return;
  if(playerHP<before&&actions.Knockdown&&actions.GetUp){
   kickDX=m.dir.x;kickDZ=m.dir.z;kickSlide=.35;
   beginPhysicalKnockdown();
  }
 }if(m.life<=0){clearNewMagic();A.action=null;A.wait=.8;bossPlay('Idle test');}
}

let magicTestRequest=null;
const magicTestPanel=document.createElement('details');
magicTestPanel.style.cssText='position:fixed;right:12px;top:12px;z-index:50;background:#17191ee8;color:white;padding:8px;border:1px solid #8c795b;border-radius:8px;max-width:220px;font:13px system-ui';
magicTestPanel.innerHTML='<summary style="cursor:pointer">Test Magic</summary><div><button data-test="nine">Nine Blades</button><button data-test="firebreath">Infernal Breath</button><button data-test="fast">Fast Nine Blades</button><button data-test="storm">Meteor Storm</button><button data-test="crescent">Black Flame Crescent</button></div><div role="status">Phase 1 only</div>';
document.body.appendChild(magicTestPanel);
const magicTestStatus=magicTestPanel.querySelector('[role=status]');
for(const b of magicTestPanel.querySelectorAll('button'))b.addEventListener('click',e=>{e.stopPropagation();b.blur();if(!gameReady||dead||phaseTransition||phaseTwo||bossDefeated){magicTestStatus.textContent='Available during Phase 1 combat only';return;}magicTestRequest=b.dataset.test;magicTestStatus.textContent='Requested…';});
for(const event of ['pointerdown','pointerup','touchstart','touchend'])magicTestPanel.addEventListener(event,e=>e.stopPropagation());
function adaptiveCombat(dt){stormCooldown=Math.max(0,stormCooldown-dt);crescentCooldown=Math.max(0,crescentCooldown-dt);breathCooldown=Math.max(0,breathCooldown-dt);nineCooldown=Math.max(0,nineCooldown-dt);kickCooldown=Math.max(0,kickCooldown-dt);const A=adaptive,dx=player.position.x-boss.position.x,dz=player.position.z-boss.position.z,d=Math.hypot(dx,dz),angle=Math.atan2(dx,dz);const memory=updateCombatMemory(dt,d);A.clock+=dt;A.far+=d>8?dt:0;if(rolling&&!A.wasRoll)A.rolls++;if(casting>0&&!A.wasCast)A.casts++;A.wasRoll=rolling;A.wasCast=casting>0;if(A.clock>=12){const dealt=A.hp-bossHP,received=Math.max(0,A.playerHP-playerHP);if(dealt>300&&received<25)A.level=Math.min(5,A.level+1);else if(received>35)A.level=Math.max(1,A.level-1);A.rollRate=.5*A.rollRate+.5*A.rolls/Math.max(A.clock,1);A.castRate=.5*A.castRate+.5*A.casts/Math.max(A.clock,1);A.rangeRate=.5*A.rangeRate+.5*A.far/Math.max(A.clock,1);A.hp=bossHP;A.playerHP=playerHP;A.clock=0;A.rolls=0;A.casts=0;A.far=0;}A.dodgeCooldown=Math.max(0,(A.dodgeCooldown||0)-dt);const level=A.level;const turn=()=>{boss.rotation.y+=Math.atan2(Math.sin(angle-boss.rotation.y),Math.cos(angle-boss.rotation.y))*Math.min(1,dt*6);};const move=(speed,side=0)=>{if(d<.01)return;boss.position.x=T.MathUtils.clamp(boss.position.x+(dx*Math.cos(side)+dz*Math.sin(side))/d*speed*dt,-FIELD_LIMIT,FIELD_LIMIT);boss.position.z=T.MathUtils.clamp(boss.position.z+(dz*Math.cos(side)-dx*Math.sin(side))/d*speed*dt,-FIELD_LIMIT,FIELD_LIMIT);};
 aiPanel.textContent=`AI ${level}/5 | ${A.action?.kind||'recover'} | dodges ${A.rolls} | casts ${A.casts} | ${A.reason} | ${A.last} | memory G${Math.round(memory.guard*100)} R${Math.round(memory.retreat*100)} M${Math.round(memory.magic*100)}`;
 function swing(name,chain=0){if(!bossActions[name])name='FrostSwing1';playerViz.material.color.setHex(0xffcc33);bossPlay(name,true);bossTimer=0;bossAction.setEffectiveTimeScale((.75)*(phaseTwo?1.12:1)*(1+.045*(level-1)));A.action={kind:'swing',name,t:0,hit:false,chain,fx:false,aim:player.position.clone().add(new T.Vector3(0,.75,0))};A.last=name;A.recent.push(name);if(A.recent.length>5)A.recent.shift();A.magicLast=false;cue(180,.15);}
 const canNine=!phaseTwo&&nineTemplate&&bossActions.NineCast&&bossActions.NineRelease&&nineCooldown<=0;
 function startNine(reason){clearNine();A.reason=reason;A.retreatTime=0;bossPlay('NineCast');bossAction.setEffectiveTimeScale(bossAction.getClip().duration/10);bossTimer=0;const retreat=reason.startsWith('Anti-retreat');if(retreat)A.retreatCasts=(A.retreatCasts||0)+1;A.action={kind:'nine',t:0,released:false,speed:retreat?Math.min(72,36+9*(A.retreatCasts-1)):36};}
 const test=magicTestRequest;
 if(test){magicTestRequest=null;
 if(!phaseTwo && A.action?.kind!=='nine' && A.action?.kind!=='firebreath' && A.action?.kind!=='storm' && A.action?.kind!=='crescent'){
 if((test==='storm'||test==='crescent')&&stormPool.length){startNewMagic(A,test);magicTestStatus.textContent='Testing '+A.reason;return;}if(test==='firebreath'&&bossActions.InfernalBreath){startBreathAttack(A);magicTestStatus.textContent='Testing Infernal Breath';return;}
 if(test!=='firebreath'&&nineTemplate&&bossActions.NineCast&&bossActions.NineRelease){startNine('Nine Blades test');if(test==='fast')A.action.speed=72;magicTestStatus.textContent=test==='fast'?'Testing 72 m/s blades':'Testing Nine Blades';return;}
 }magicTestStatus.textContent='Unavailable: finish current magic or check assets / phase.';}
 const prev=A.retreatPosition;const away=prev&&d>4&&((player.position.x-prev.x)*dx+(player.position.z-prev.z)*dz)/Math.max(d,.01)>dt*.5;
 A.retreatPosition={x:player.position.x,z:player.position.z};
 if(!phaseTwo&&A.action?.kind==='charge'&&d>4){A.retreatTime=Math.max(0,(A.retreatTime||0)+(away?dt:-dt*0.5));}else A.retreatTime=0;
 if(canNine&&A.retreatTime>=6){turn();startNine('Anti-retreat: Nine Blades');return;}
 const m=A.action;if(m){m.t+=dt;if(m.kind==='storm'||m.kind==='crescent'){newMagicFrame(m,dt,turn);return;}if(m.kind==='nine'){nineFrame(m,dt,turn);return;}if(m.kind==='firebreath'){breathAttackFrame(m,dt,turn);return;}if(m.kind==='roll'){const u=bossAction.time/bossAction.getClip().duration;if(u<.8)move(3.2,m.side);if(u>=.98){A.action=null;A.wait=.35;bossPlay('Idle test');}return;}if(m.kind==='charge'){turn();if(bossActions.RunJumpSlash&&d>3.5&&d<7&&m.t>.25&&Math.random()<dt*(1.4+.8*Math.max(memory.magic,memory.retreat))){A.reason='running jump slash';swing('RunJumpSlash');return;}move(phaseTwo?7.2:6.2);if(d<2.35){A.reason='charge variety';swing(chooseBossAnimation(A,d,level),level>=3?1:0);}return;}if(m.kind==='strafe'){turn();move(2.3,m.side);if(m.t>.65){A.action=null;A.wait=.15;}return;}if(m.kind==='swing'){const u=bossAction.time/bossAction.getClip().duration;if(u<.28){turn();if(d>2.1)move(Math.min(3,(d-2.1)/Math.max(dt,.001)));m.aim=player.position.clone().add(new T.Vector3(0,.75,0));}if(d>1.9){const speed=m.name==='RunJumpSlash'&&u<.72?5:m.name==='AdvanceSlash'&&u<.8?2.4:m.name==='FrostSwing5'&&u<.85?1.3:m.name==='FrostSwing1'&&u<.65?1.8:0;if(speed)move(Math.min(speed,(d-1.9)/Math.max(dt,.001)));}swordContact(m,m.name==='FrostSwing4'||m.name==='RunJumpSlash'?73.5:49);if(!m.fx&&u>.58){m.fx=true;}if(u>=.99){if(m.chain>0&&d<2.8){A.reason='combo variety';swing(chooseBossAnimation(A,d,level),m.chain-1);}else{A.action=null;A.wait=1.2*(Math.max(.45,1.15-level*.12)+Math.random()*.25);bossPlay('Idle test');}}return;}if(m.kind==='kick'){const u=bossAction.time/bossAction.getClip().duration;if(u<.35&&d>1.8){turn();move(Math.min(2,(d-1.8)/Math.max(dt,.001)));}if(!m.fx&&u>=.48){m.fx=true;const before=playerHP;fantasyHit(boss.position.x,boss.position.z,2.5,30);if(playerHP<before&&!dead&&actions.Knockdown&&actions.GetUp){kickDX=dx/Math.max(d,.001);kickDZ=dz/Math.max(d,.001);kickSlide=.35;beginPhysicalKnockdown();}}if(u>=.99){A.action=null;A.wait=.8;bossPlay('Idle test');}return;}if(m.kind==='stomp'){if(!m.fx&&m.t>1.125){m.fx=true;const g=groundMark(1);g.position.set(boss.position.x,.024,boss.position.z);scene.add(g);effects.push({g,t:0,r:6});const before=playerHP;fantasyHit(boss.position.x,boss.position.z,6,35);if(playerHP<before&&!dead&&actions.Knockdown&&actions.GetUp){beginPhysicalKnockdown();}}if(m.t>3){A.action=null;A.wait=.65;bossPlay('Idle test');}return;}}
 turn();if(A.wait>0){A.wait-=dt;bossPlay('Idle test');return;}if(!phaseTwo&&bossActions.InfernalBreath&&breathCooldown<=0&&Math.random()<.25){startBreathAttack(A);return;}if(!phaseTwo&&stormPool.length&&stormCooldown<=0&&Math.random()<.30){startNewMagic(A,'storm');return;}if(!phaseTwo&&crescentPool.length&&crescentCooldown<=0&&d<35&&Math.random()<.35){startNewMagic(A,'crescent');return;}if(canNine&&Math.random()<.35){startNine('Nine Blades of Inferno');return;}if(bossActions.BossRoll&&A.dodgeCooldown<=0&&d<4&&attacking&&Math.random()<(.15+.10*memory.melee)){A.dodgeCooldown=6;A.reason='evasive roll';bossPlay('BossRoll',true);A.action={kind:'roll',t:0,side:Math.random()<.5?1.7:-1.7};return;}if(bossActions.RunJumpSlash&&d>3.5&&d<7&&Math.random()<(.35+.25*Math.max(memory.magic,memory.retreat))){A.reason='running jump slash';swing('RunJumpSlash');return;}if(bossActions.Kick&&kickCooldown<=0&&d<=2.5&&Math.random()<(.22+.35*memory.guard)){kickCooldown=9;A.reason='Great Sword Kick';bossPlay('Kick',true);bossAction.setEffectiveTimeScale(.8);bossTimer=0;A.action={kind:'kick',t:0};return;}if(!phaseTwo&&!fireCooldown['Infernal Stomp']&&d<=6&&Math.random()<(.3+.25*memory.guard)){fireCooldown['Infernal Stomp']=12;A.reason='Physical Stomp';bossPlay('Stomp',true);bossAction.setEffectiveTimeScale(.8);bossTimer=0;A.action={kind:'stomp',t:0};return;}if(d>2.5){bossPlay('Heavy run v3');A.action={kind:'charge',t:0};return;}if(Math.random()<.12){const side=Math.random()<.5?-1:1;bossPlay(side<0?'BossStrafeLeft':'BossStrafeRight');A.action={kind:'strafe',side:side*Math.PI/2,t:0};return;}A.reason='weighted variety';swing(chooseBossAnimation(A,d,level),Math.random()<.25+level*.09?Math.min(2,level-1):0);
}

// Scripted opening cinematic: visual-only, independent of combat AI.
let cineBeat=-1,cineMeteor=[],cineOverlay;
function cineFrame(dt){
 introTime+=dt;const t=introTime;
 if(!cineOverlay){cineOverlay=document.createElement('div');cineOverlay.style.cssText='position:fixed;inset:0;pointer-events:none;z-index:9999;border-top:5vh solid black;border-bottom:5vh solid black;color:white;text-align:center;font:20px Georgia';cineOverlay.innerHTML='<div style="position:absolute;bottom:3vh;width:100%">The Hellforged Colossus</div><button style="position:absolute;right:18px;top:12px;pointer-events:auto">Skip cinematic</button>';document.body.append(cineOverlay);cineOverlay.children[1].onclick=()=>introTime=999;player.position.set(0,0,10);player.rotation.y=Math.PI;boss.position.set(0,.25,-30.65);boss.rotation.y=0;play('Idle');bossMixer.stopAllAction();bossAction=null;bossState='';bossPlay('ThroneRise',true);bossAction.paused=true;bossMixer.update(0);}
 const rise=bossActions.ThroneRise, duration=rise.getClip().duration;
 if(t<2.5){rise.paused=true;rise.time=0;bossMixer.update(0);boss.position.y=.25-.55;}
 else if(t<2.5+duration){rise.paused=false;bossMixer.update(dt);boss.position.y=.25-.55*(1-T.MathUtils.clamp((t-2.5)/duration,0,1));}
 else if(t<5.5+duration){bossPlay('Heavy walk v2');bossMixer.update(dt);const u=T.MathUtils.clamp((t-2.5-duration)/3,0,1);boss.position.z=T.MathUtils.lerp(-30.65,-10,u);boss.position.y=.25*(1-u);}
 else{cineOverlay.remove();cineOverlay=null;rise.paused=false;bossMixer.stopAllAction();bossAction=null;bossState='';player.position.set(0,0,10);boss.position.set(0,0,-10);play('Idle');bossPlay('Idle test');bossTimer=0;bossCooldown=2;introActive=false;locked=true;lockYaw();gameReady=true;combatHUD.hidden=false;bossReadout.hidden=false;keys.clear();return;}
 mixer.update(dt);alignEquipment(dt);boss.updateMatrixWorld(true);updateSword(t);const focus=boss.position.clone().add(new T.Vector3(0,4,0));camera.position.lerp(focus.clone().add(new T.Vector3(9,3,13)),1-Math.exp(-dt*4));camera.lookAt(focus);refreshBladeViz();renderer.render(scene,camera);
}

async function boot(){try{await Promise.all([init(),initBoss(),...worldJobs]);if(loadFailures.length||issues.length)throw Error([...new Set([...loadFailures,...issues])].join(' | '));await Promise.all(architectureJobs.map(job=>job()));progress('Preparing ice scenery…');await loadIceScenery().catch(e=>console.warn('Ice scenery fallback:',e));showLavaArena();buildAura();warmMobileFire();progress('Preparing graphics…');camera.position.set(0,3.2,15.2);camera.lookAt(0,1.8,-10);await renderer.compileAsync(scene,camera);await initNewMagic();if(lowMemoryDevice){progress('Preparing magic effects…');const warm=[];for(const type of [1,2]){for(let i=0;i<12;i++)spellPool[type].push(buildSpell(type));warm.push(spellPool[type][0]);}for(let i=0;i<96;i++)sparkPool.push(new T.Mesh(sparkGeo,blueMat));warm.push(sparkPool[0],...ninePool);const purpleSpark=new T.Mesh(sparkGeo,purpleMat);warm.push(purpleSpark);const oldOrb=orb.visible;orb.visible=true;const fire=firePool[0]?.g;if(fire){fire.visible=true;fire.position.set(0,2,8);}try{for(let i=0;i<warm.length;i++){const g=warm[i];g.position.set((i%5-2)*.5,2+Math.floor(i/5)*.5,8);g.visible=true;scene.add(g);}await renderer.compileAsync(scene,camera);renderer.render(scene,camera);}finally{for(const g of warm)scene.remove(g);orb.visible=oldOrb;if(fire)fire.visible=false;}}refreshBladeViz();renderer.render(scene,camera);loadBar.value=100;loadPercent.textContent='100%';loadMessage.textContent='Ready';keys.clear();introActive=true;introTime=0;loading.hidden=true;refreshCombat();}catch(e){showFatal(e);console.error(e);}}boot();const clock=new T.Clock(),target=new T.Vector3(),offset=new T.Vector3();renderer.setAnimationLoop(()=>{const dt=Math.min(clock.getDelta(),.05);if(fatalLoading)return;if(volcanic.visible){for(const mix of sceneryMixers)mix.update(dt);for(let i=0;i<ep.length;i+=3){ep[i]+=.35*dt;ep[i+1]+=(.4+(i%7)*.12)*dt;if(ep[i+1]>12)ep[i+1]=.1;if(ep[i]>80)ep[i]=-80;}embers.attributes.position.needsUpdate=true;}if(introActive){try{cineFrame(dt);}catch(e){showFatal(e);}return;}if(!gameReady)return;if(phaseTransition){awakeningFrame(dt);return;}if(knockTime>0){if(kickSlide>0){const step=Math.min(dt,kickSlide);kickSlide-=step;player.position.x=T.MathUtils.clamp(player.position.x+kickDX*4*step,-FIELD_LIMIT,FIELD_LIMIT);player.position.z=T.MathUtils.clamp(player.position.z+kickDZ*4*step,-FIELD_LIMIT,FIELD_LIMIT);}keys.clear();attackRequested=rollRequested=jumpRequested=false;knockTime=Math.max(0,knockTime-dt);if(!knockTime&&knockStage===1){knockStage=2;knockTime=actions.GetUp.getClip().duration;play('GetUp');}else if(!knockTime){knockStage=0;play('Idle');}mixer.update(dt);for(const [action,left] of fading){if(left<=dt){if(action!==active)action.stop();fading.delete(action);}else fading.set(action,left-dt);}if(knockStage)groundRecoveryPose();else if(recoveryBody)recoveryBody.position.y=recoveryBaseY;alignEquipment(dt);updateBoss(dt);updateSword(clock.elapsedTime);renderer.render(scene,camera);return;}if(flaskTime>0)keys.clear();lockYaw();let x=Number(keys.has('d')||keys.has('arrowright'))-Number(keys.has('a')||keys.has('arrowleft')),z=Number(keys.has('w')||keys.has('arrowup'))-Number(keys.has('s')||keys.has('arrowdown'));if(touchMove.active){x=touchMove.x;z=touchMove.z;}const moving=!!(x||z);if(mixer){recovery=Math.max(0,recovery-dt);jumpRecovery=Math.max(0,jumpRecovery-dt);const v=new T.Vector3(x,0,-z).normalize().applyAxisAngle(new T.Vector3(0,1,0),yaw);if(!attacking){comboWindow=Math.max(0,comboWindow-dt);if(!comboWindow)comboIndex=0;}if(jumpRequested){jumpRequested=false;if(!jumping&&!rolling&&actions.Jump&&!dead){attacking=false;attackRequested=false;attackElapsed=0;slashHit=true;comboIndex=0;comboWindow=0;rollRequested=false;recovery=0;jumpRecovery=0;casting=0;released=true;for(const g of summoned)releaseSpell(g,2);summoned.length=0;orb.visible=false;for(const [b,q] of castRestore)b.quaternion.copy(q);castRestore.clear();for(const action of fading.keys())action.stop();fading.clear();if(active)active.stop();active=undefined;jumping=true;jumpElapsed=0;jumpDuration=1.0;mode='Auto';play('Jump');}}if(attackRequested&&!attacking&&!jumping){attackRequested=false;if(!rolling&&!rollRequested&&comboNames.length){if(locked)player.rotation.y=yaw+Math.PI;attacking=true;attackElapsed=0;slashHit=false;mode='Auto';attackName=comboNames[comboIndex];comboIndex=(comboIndex+1)%comboNames.length;play(attackName);}} if(rollRequested){rollRequested=false;if(!rolling&&!attacking&&recovery<=0&&actions.Roll){attackRequested=false;comboIndex=0;comboWindow=0;rolling=true;rollElapsed=0;rollTravel=0;mode='Auto';rollDir.copy(moving?v:new T.Vector3(0,0,1).applyAxisAngle(new T.Vector3(0,1,0),yaw)).normalize();player.rotation.y=Math.atan2(rollDir.x,rollDir.z);if(active===actions.Roll){active.stop();active=undefined;}play('Roll');}}if(!rolling&&!attacking&&!jumping)play(equipment==='3'&&keys.has('k')&&actions.Block?(moving&&actions.BlockMove?'BlockMove':'Block'):mode==='Auto'?(moving?('Sprint'):'Idle'):mode);if(jumping){jumpElapsed=Math.min(jumpDuration,jumpElapsed+dt);const u=jumpElapsed/jumpDuration;player.position.y=(u<.55 ? 1.3*(1-Math.pow(1-u/.55,2)) : 1.3*(1-Math.pow((u-.55)/.45,2)));if(moving){lastTravel.copy(v);player.position.addScaledVector(v,dt*(equipment==='3'&&keys.has('k')?0.85:SPRINT_SPEED));const a=Math.atan2(v.x,v.z);player.rotation.y+=Math.atan2(Math.sin(a-player.rotation.y),Math.cos(a-player.rotation.y))*Math.min(1,dt*8);}if(u>=1){jumping=false;jumpRecovery=.12;player.position.y=0;play(moving?('Sprint'):'Idle');}}else if(attacking){attackElapsed+=dt;if(!slashHit&&attackElapsed>=.18){slashHit=true;const delta=boss.position.clone().sub(player.position);const facing=new T.Vector3(0,0,1).applyQuaternion(player.quaternion);const a=player.position.clone().add(new T.Vector3(0,1.05,0));if(bossContact(a,a.clone().addScaledVector(facing,2.0),.42))damageBoss(45);}if(attackElapsed>=Math.max(0,SLASH_DURATION-(attackRequested?.04:0))){if(attackRequested){attackRequested=false;attackElapsed=0;slashHit=false;attackName=comboNames[comboIndex];comboIndex=(comboIndex+1)%comboNames.length;play(attackName);}else{attacking=false;comboWindow=.65;play(moving?('Sprint'):'Idle');}}}else if(rolling){const duration=DODGE_DURATION;rollElapsed=Math.min(duration,rollElapsed+dt);const u=T.MathUtils.clamp((rollElapsed-DODGE_STARTUP)/(DODGE_DURATION-.17-DODGE_STARTUP),0,1);const desired=DODGE_DISTANCE*u;player.position.addScaledVector(rollDir,desired-rollTravel);rollTravel=desired;if(rollElapsed>=duration){rolling=false;recovery=DODGE_RECOVERY;rollRequested=false;actions.Roll.stop();active=undefined;lastTravel.copy(rollDir);play(moving?('Sprint'):'Idle');}}else if(moving&&recovery<=0){lastTravel.copy(v);player.position.addScaledVector(v,dt*(equipment==='3'&&keys.has('k')?0.85:SPRINT_SPEED));const a=Math.atan2(v.x,v.z);player.rotation.y+=Math.atan2(Math.sin(a-player.rotation.y),Math.cos(a-player.rotation.y))*Math.min(1,dt*12);}player.position.x=T.MathUtils.clamp(player.position.x,-FIELD_LIMIT,FIELD_LIMIT);player.position.z=T.MathUtils.clamp(player.position.z,-FIELD_LIMIT,FIELD_LIMIT);resolveArchitecture(player,.42);restoreStaffGrip();for(const [b,q] of castRestore)b.quaternion.copy(q);castRestore.clear();mixer.update(dt);spellCooldown=Math.max(0,spellCooldown-dt);if(locked&&!rolling&&!jumping&&(!moving||attacking||casting||(equipment==='3'&&keys.has('k'))))player.rotation.y=yaw+Math.PI;castPose();alignEquipment(dt);spellEffects();if(casting){casting=Math.max(0,casting-dt);if(!casting){spellCooldown=.15;for(const g of summoned)releaseSpell(g,2);summoned.length=0;orb.visible=false;}}updateMagic(dt);for(const [action,left] of fading){if(left<=dt){if(action!==active)action.stop();fading.delete(action);}else fading.set(action,left-dt);}}if(!phaseTransition)updateBoss(dt);if(!dead&&!phaseTransition)updateFlask(dt);updateSword(clock.elapsedTime);lockYaw();if(locked&&!rolling&&!jumping&&(!moving||attacking||casting||(equipment==='3'&&keys.has('k')))){const a=yaw+Math.PI;player.rotation.y+=Math.atan2(Math.sin(a-player.rotation.y),Math.cos(a-player.rotation.y))*Math.min(1,dt*16);}target.copy(player.position).add(new T.Vector3(0,1.1,0));offset.set(0,4.1,10.6).applyAxisAngle(new T.Vector3(0,1,0),yaw);camera.position.lerp(target.clone().add(offset),1-Math.exp(-dt*10));camera.position.x=T.MathUtils.clamp(camera.position.x,-245,245);camera.position.z=T.MathUtils.clamp(camera.position.z,-245,245);const focus=boss.position.clone().add(new T.Vector3(0,4.1,0));camera.lookAt(locked?target.clone().lerp(focus,.54):target.clone().add(new T.Vector3(0,.6,0)));lockDot.position.copy(focus);lockDot.quaternion.copy(camera.quaternion);lockDot.visible=locked;dungeon.update(dt,clock.elapsedTime);updateSnow(dt);refreshBladeViz();renderer.render(scene,camera)});

// Temporary developer controls; remove when development is complete.
let debugPaused=false;
const debugPanel=document.createElement('div');
Object.assign(debugPanel.style,{position:'fixed',right:'12px',top:'12px',zIndex:'9999',background:'#101820dd',color:'#e0f4ff',padding:'8px',borderRadius:'8px',font:'12px sans-serif',display:'flex',gap:'6px',flexWrap:'wrap',maxWidth:'85vw'});
function debugAction(key){
 if(!gameReady||dead||bossDefeated)return;
 if(key==='F2'&&!phaseTwo&&!phaseTransition){damageBoss(Math.max(0,bossHP-4000));}
 if(key==='F6'){bladeDebug=!bladeDebug;bladeButton.textContent='F6 Blade bounds: '+(bladeDebug?'ON':'OFF');refreshBladeViz();}
 if(key==='F3'){playerHP=100;mp=100;hpFill.style.width='100%';refreshCombat();}
 if(key==='F4'&&!phaseTransition){debugPaused=!debugPaused;if(debugPaused){adaptive.action=null;adaptive.wait=.8;breath=null;hideBreathNotice();swordMove=null;for(const [b,q] of swordRestore)b.quaternion.copy(q);swordRestore.clear();warning.visible=false;clearMarks();extraMove='';if(charge){scene.remove(charge.mark);boss.remove(charge.aura);charge=null;}for(const p of bossProjectiles){scene.remove(p.g);p.g.geometry.dispose();p.g.material.dispose();}bossProjectiles=[];for(const w of bossWaves){scene.remove(w.g);w.g.children.forEach(m=>m.material.dispose());}bossWaves=[];boss.position.y=0;bossPlay('Idle test');bossTimer=0;}else bossCooldown=1;pauseButton.textContent=debugPaused?'F4 Resume boss':'F4 Pause boss';}
}
function debugButton(key,label){const b=document.createElement('button');b.textContent=label;b.type='button';b.style.cssText='padding:6px;color:#e0f4ff;background:#25374a;border:1px solid #69849b;border-radius:4px';b.onclick=()=>debugAction(key);debugPanel.append(b);return b;}
debugButton('F2','F2 Phase 2');debugButton('F3','F3 Restore HP/MP');const pauseButton=debugButton('F4','F4 Pause boss');const bladeButton=debugButton('F6','F6 Blade bounds: OFF');document.body.append(debugPanel);
addEventListener('keydown',e=>{if(['F2','F3','F4','F6'].includes(e.key)){e.preventDefault();if(!e.repeat)debugAction(e.key);}},true);


// Mobile controls use existing gameplay actions, without changing keyboard bindings.
if(lowMemoryDevice){
const panel=document.createElement('div');panel.id='touchControls';panel.innerHTML=`<div id="stick"><div id="thumb"></div></div><div id="touchActions"><button data-action="lock">Lock</button><button data-action="heal">Heal</button><button data-action="mp">Restore MP</button><button data-action="block">Block</button><button data-action="cast">Cast</button><button data-action="attack">Attack</button><button data-action="jump">Jump</button><button data-action="dodge">Dodge</button></div>`;document.body.append(panel);
const stick=panel.querySelector('#stick'),thumb=panel.querySelector('#thumb');let sid=null;function resetStick(){sid=null;touchMove.active=false;touchMove.x=touchMove.z=0;thumb.style.transform='translate(-50%,-50%)';}function moveStick(e){const r=stick.getBoundingClientRect(),x=e.clientX-r.left-r.width/2,y=e.clientY-r.top-r.height/2,max=r.width*.34,d=Math.hypot(x,y),f=Math.min(1,max/Math.max(d,1));thumb.style.transform=`translate(calc(-50% + ${x*f}px),calc(-50% + ${y*f}px))`;touchMove.x=d<8?0:x*f/max;touchMove.z=d<8?0:-y*f/max;}
stick.onpointerdown=e=>{if(sid!==null)return;e.preventDefault();sid=e.pointerId;stick.setPointerCapture(sid);touchMove.active=true;moveStick(e);};stick.onpointermove=e=>{if(e.pointerId===sid)moveStick(e);};stick.onpointerup=stick.onpointercancel=stick.onlostpointercapture=e=>{if(e.pointerId===sid)resetStick();};
for(const b of panel.querySelectorAll('button')){b.onpointerdown=e=>{e.preventDefault();if(!gameReady||dead||phaseTransition||flaskTime>0)return;b.setPointerCapture(e.pointerId);switch(b.dataset.action){case 'attack':equip('1');if(equipment==='1')requestAttack();break;case 'cast':equip('2');startSpell(2);break;case 'block':equip('3');if(equipment==='3')keys.add('k');break;case 'jump':requestJump();break;case 'dodge':requestRoll();break;case 'heal':useFlask('o');break;case 'mp':useFlask('p');break;case 'lock':locked=!locked;b.textContent=locked?'Lock ✓':'Lock';break;}};b.onpointerup=b.onpointercancel=b.onlostpointercapture=()=>{if(b.dataset.action==='block')keys.delete('k');};}addEventListener('blur',()=>{resetStick();keys.delete('k');});
function touchVisibility(){const hide=!gameReady||dead||phaseTransition||introActive;if(panel.hidden!==hide){panel.hidden=hide;if(hide){resetStick();keys.delete('k');}}requestAnimationFrame(touchVisibility);}touchVisibility();
}
