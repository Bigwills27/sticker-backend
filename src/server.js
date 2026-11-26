import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createReadStream } from 'node:fs';
import { readFile,writeFile,mkdir,rm,stat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { AppError,classifyUrl,downloadMedia,prepareMedia,identifiers } from './media.js';
import { discover } from './discovery.js';
import { createMediaBundle } from './bundle.js';
import { selectBatchCandidates } from './whatsapp-batches.js';
import { clientAddress } from './admin.js';
const root=path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const dataDir=path.resolve(root,process.env.DATA_DIR||'./data');await mkdir(dataDir,{recursive:true});
export function createStickerServer({discoverMedia=discover,download=downloadMedia,services=null,frontendOrigins=process.env.FRONTEND_ORIGIN||'http://localhost:5173'}={}){
const jobs=new Map(),recent=new Map(),inFlightByClient=new Map();
const lanes={quick:{active:0,limit:2,queue:[]},video:{active:0,limit:1,queue:[]},bundle:{active:0,limit:1,queue:[]}};
const maxStoredBytes=512*1024*1024;
let storedBytes=0;
const origins=new Set(frontendOrigins.split(',').map(x=>x.trim().replace(/\/+$/,'')).filter(Boolean));
if(process.env.NODE_ENV!=='production'&&process.env.RENDER!=='true'){
 for(const origin of ['http://127.0.0.1:5173','http://localhost:4173','http://127.0.0.1:4173'])origins.add(origin);
}
const TTL=60*60*1000;
function publicJob(j){const {inputUrl,fileBytes,...publicFields}=j;return publicFields;}
async function readStickerJob(id){
 const job=jobs.get(id);
 if(!job||job.status!=='succeeded'||!job.result?.stickerFile||!job.result.validated)throw new AppError('STICKER_EXPIRED','This sticker is unavailable. Fetch it again before sending.',404);
 const bytes=await readFile(path.join(dataDir,id,'sticker.webp')).catch(()=>null);
 if(!bytes||bytes.length>500*1024)throw new AppError('STICKER_UNAVAILABLE','This sticker cannot be sent to WhatsApp.');
 return bytes;
}
function readBatchCandidates(input){return selectBatchCandidates(input,jobs.get(input.discoveryJobId));}
function json(res,status,body){const data=JSON.stringify(body);res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store','Content-Length':Buffer.byteLength(data)});res.end(data);}
async function body(req,maxSize=16384){let chunks=[],size=0;for await(const c of req){size+=c.length;if(size>maxSize)throw new AppError('BODY_TOO_LARGE','The request is too large.');chunks.push(c)}try{return JSON.parse(Buffer.concat(chunks).toString())}catch{throw new AppError('INVALID_BODY','Send a valid JSON request.')}}
function admit(lane,address){
 if(jobs.size>=200||lane.queue.length>=8)throw new AppError('QUEUE_FULL','Sticker Studio is busy. Try again shortly.',429);
 if((inFlightByClient.get(address)||0)>=4)throw new AppError('JOB_LIMIT','Too many jobs are in progress from this connection. Try again shortly.',429);
 inFlightByClient.set(address,(inFlightByClient.get(address)||0)+1);
}
function reserveFiles(job,bytes){
 if(storedBytes+bytes>maxStoredBytes)throw new AppError('STORAGE_BUSY','Temporary file storage is full. Try again shortly.',503);
 job.fileBytes=bytes;storedBytes+=bytes;
}
function submitBundle(input,address){
 const previous=jobs.get(input?.discoveryJobId);
 if(!previous||previous.status!=='needs_selection'||previous.result?.scope!=='video'||previous.inputUrl!==input.url)throw new AppError('INVALID_SELECTION','These results have expired or do not match your video. Scan the video again.');
 const available=previous.result.candidates.filter(row=>row.available&&row.mediaUrl);
 let candidates=available;
 if(input.candidateIds!==undefined){
  if(!Array.isArray(input.candidateIds)||!input.candidateIds.length||input.candidateIds.some(id=>typeof id!=='string'))throw new AppError('INVALID_SELECTION','Choose at least one available sticker or photo.');
  const byId=new Map(available.map(row=>[row.id,row]));
  candidates=[...new Set(input.candidateIds)].map(id=>{const row=byId.get(id);if(!row)throw new AppError('INVALID_SELECTION','One of the selected files is unavailable or does not belong to these results.');return row;});
 }
 if(!candidates.length)throw new AppError('NO_MEDIA','This scan has no downloadable files.');
 const lane=lanes.bundle;admit(lane,address);
 const job={id:randomUUID().replaceAll('-',''),status:'queued',createdAt:Date.now(),inputUrl:input.url};jobs.set(job.id,job);
 lane.queue.push({job,kind:'bundle',candidates,videoId:previous.result.videoId,address});pump(lane);return publicJob(job);
}
function submit(input,address,{example=false}={}){
 if(!input||typeof input.url!=='string'||input.url.length>8192)throw new AppError('INVALID_URL','Paste a TikTok comment link.');
 if(input.scope!==undefined&&input.scope!=='video')throw new AppError('INVALID_SCOPE','Use a comment link, or choose to browse its video.');
 let kind=example?'example':classifyUrl(input.url),source=input.url,provenance=null;
 if(Boolean(input.candidateId)!==Boolean(input.discoveryJobId))throw new AppError('INVALID_SELECTION','Choose a sticker from your current results.');
 if(input.candidateId){const previous=jobs.get(input.discoveryJobId);const row=previous?.result?.candidates?.find(x=>x.id===input.candidateId);if(!row||previous.inputUrl!==input.url||previous.status!=='needs_selection')throw new AppError('INVALID_SELECTION','This selection has expired. Fetch the comment again.');if(!row.available||!row.mediaUrl)throw new AppError('MEDIA_UNAVAILABLE','TikTok did not expose the original file for this comment.');source=row.mediaUrl;kind='media';provenance={...row,exactCommentMatched:previous.result.scope==='comment'&&previous.result.exactCommentMatched&&previous.result.commentId===row.commentId};}
 const knownVideo=kind==='comment'&&identifiers(input.url);
 const lane=knownVideo&&(input.scope==='video'||knownVideo.videoId&&!knownVideo.commentId)?lanes.video:lanes.quick;
 const key=JSON.stringify([kind,input.scope,input.url,input.discoveryJobId,input.candidateId]);
 const previous=recent.get(key);
 if(previous&&(['queued','running'].includes(previous.status)||Date.now()-previous.finishedAt<120000))return publicJob(previous);
 admit(lane,address);
 const job={id:randomUUID().replaceAll('-',''),status:'queued',createdAt:Date.now(),inputUrl:input.url};jobs.set(job.id,job);
 recent.set(key,job);lane.queue.push({job,source,kind,selected:!!input.candidateId,provenance,scope:input.scope,address,key});pump(lane);return publicJob(job);
}
async function pump(lane){if(lane.active>=lane.limit||!lane.queue.length)return;lane.active++;let {job,source,kind,selected,provenance,scope,candidates,videoId,address,key}=lane.queue.shift();job.status='running';
 const startedAt=Date.now();const timings={queueMs:startedAt-job.createdAt};
 try{
  if(kind==='bundle'){
   job.stage=`Preparing 0 of ${candidates.length} files`;
   const {bytes,report}=await createMediaBundle(candidates,{videoId,download,onProgress:progress=>{job.progress=progress;job.stage=`Preparing ${progress.completed} of ${progress.total} files`;}});
   reserveFiles(job,bytes.length);
   const folder=path.join(dataDir,job.id);await mkdir(folder,{recursive:true});await writeFile(path.join(folder,'media.zip'),bytes);
   job.result={...report,archiveFile:`/files/${job.id}/media.zip`,sourceMode:'bulk_originals'};job.status='succeeded';
  }
  if(kind==='comment') {
   job.stage='Reading TikTok comments';const found=await discoverMedia(source,{scope});timings.discoveryMs=Date.now()-startedAt;timings.pages=found.coverage?.requests;
   if(found.candidates.some(row=>row.videoId!==found.videoId||(found.scope==='comment'&&(!found.exactCommentMatched||row.commentId!==found.commentId))))throw new AppError('COMMENT_MISMATCH','The returned media could not be verified against your link. Please try again.',502);
   if(found.scope==='comment'&&found.exactCommentMatched&&found.candidates.length===1&&found.candidates[0].available){
    provenance={...found.candidates[0],exactCommentMatched:true};source=provenance.mediaUrl;kind='media';
   }else{job.result=found;job.status='needs_selection';}
  }
  if(kind!=='comment'&&kind!=='bundle') {
   job.stage=kind==='example'?'Opening saved sticker':'Downloading sticker';
   const downloadStarted=Date.now();
   const original=kind==='example'?await readFile(path.join(root,'samples','animated.webp')):await download(source);
   timings.downloadMs=Date.now()-downloadStarted;const conversionStarted=Date.now();
   job.stage=provenance?.type==='photo'?'Preparing original photo':'Converting sticker';
   const {bytes,metadata}=await prepareMedia(original,{type:provenance?.type});
   timings.conversionMs=Date.now()-conversionStarted;reserveFiles(job,original.length+(bytes?.length||0));
   const folder=path.join(dataDir,job.id);await mkdir(folder,{recursive:true});
   const ext={jpeg:'jpg',png:'png',gif:'gif',webp:'webp'}[metadata.original.format];
   await writeFile(path.join(folder,`original.${ext}`),original);if(bytes)await writeFile(path.join(folder,'sticker.webp'),bytes);
   const exactCommentMatched=!!provenance?.exactCommentMatched;
   const sourceDetails=provenance?{videoId:provenance.videoId,commentId:provenance.commentId,author:provenance.author,text:provenance.text,type:provenance.type}:null;
   job.result={...metadata,originalFile:`/files/${job.id}/original.${ext}`,stickerFile:bytes?`/files/${job.id}/sticker.webp`:null,source:sourceDetails,sourceMode:kind==='example'?'saved_example':exactCommentMatched?'exact_comment':selected?'selected_candidate':'live_media',exactCommentMatched};
   await writeFile(path.join(folder,'metadata.json'),JSON.stringify(job.result,null,2));job.status='succeeded';
  }
 }catch(e){job.status='failed';job.error={code:e.code||'PROCESSING_FAILED',message:e instanceof AppError?e.message:'Something went wrong while processing this sticker. Please try again.'};}
 finally{
  if(job.status==='failed'&&job.fileBytes){
   await rm(path.join(dataDir,job.id),{recursive:true,force:true}).catch(()=>{});
   storedBytes-=job.fileBytes;delete job.fileBytes;
  }
  job.finishedAt=Date.now();
  if(key&&(job.status==='failed'||job.result?.coverage?.complete===false&&!job.result.exactCommentMatched))recent.delete(key);
  if(process.env.STICKER_TIMINGS==='1')console.info('[sticker-job]',JSON.stringify({scope:scope||'default',kind,status:job.status,error:job.error?.code,totalMs:job.finishedAt-job.createdAt,...timings}));
  delete job.stage;
  const remaining=inFlightByClient.get(address)-1;
  if(remaining)inFlightByClient.set(address,remaining);else inFlightByClient.delete(address);
  lane.active--;pump(lane);
 }
}
const server=http.createServer(async(req,res)=>{
 const origin=req.headers.origin;
 if(origin&&!origins.has(origin))return json(res,403,{error:{code:'ORIGIN_DENIED',message:'This frontend origin is not configured.'}});
 if(origin){res.setHeader('Access-Control-Allow-Origin',origin);res.setHeader('Vary','Origin');}
 res.setHeader('X-Content-Type-Options','nosniff');
 if(req.method==='OPTIONS'){res.writeHead(204,{'Access-Control-Allow-Methods':'GET, POST, OPTIONS','Access-Control-Allow-Headers':'Content-Type, X-CSRF-Token'});return res.end();}
 try{
  const pathname=new URL(req.url,'http://localhost').pathname;
  if(req.method==='GET'&&pathname==='/api/health')return json(res,200,{ok:true,version:'1.0.0'});
  if(pathname.startsWith('/api/admin/')||pathname.startsWith('/api/whatsapp/')){
   if(services){if(await services.handle(req,res,pathname,{json,body,readStickerJob,readBatchCandidates}))return;}
   else if(pathname==='/api/whatsapp/status'&&req.method==='GET')return json(res,200,{available:false});
   else throw new AppError('WHATSAPP_NOT_CONFIGURED','WhatsApp administration is not ready. Check the backend configuration.',503);
  }
  if(req.method==='POST'&&pathname==='/api/stickers/extract'){const job=submit(await body(req),clientAddress(req));return json(res,202,{...job,statusUrl:`/api/jobs/${job.id}`});}
  if(req.method==='POST'&&pathname==='/api/stickers/bundle'){const job=submitBundle(await body(req,512*1024),clientAddress(req));return json(res,202,{...job,statusUrl:`/api/jobs/${job.id}`});}
  if(req.method==='POST'&&pathname==='/api/examples/convert'){const job=submit({url:'saved-example'},clientAddress(req),{example:true});return json(res,202,{...job,statusUrl:`/api/jobs/${job.id}`});}
  let m=pathname.match(/^\/api\/jobs\/([a-f0-9]{32})$/);
  if(req.method==='GET'&&m){const j=jobs.get(m[1]);if(!j)throw new AppError('JOB_NOT_FOUND','This result has expired. Please fetch it again.',404);return json(res,200,publicJob(j));}
  m=pathname.match(/^\/files\/([a-f0-9]{32})\/(sticker\.webp|original\.(webp|png|jpg|gif)|metadata\.json|media\.zip)$/);
  if(req.method==='GET'&&m){if(jobs.get(m[1])?.status!=='succeeded')throw new AppError('FILE_NOT_FOUND','This file is no longer available.',404);const file=path.join(dataDir,m[1],m[2]);let size;try{size=(await stat(file)).size}catch{throw new AppError('FILE_NOT_FOUND','This file is no longer available.',404)}res.writeHead(200,{'Content-Type':m[2].endsWith('.zip')?'application/zip':m[2].endsWith('.json')?'application/json':`image/${m[2].endsWith('.jpg')?'jpeg':m[2].split('.').pop()}`,'Content-Length':size,'Content-Disposition':`attachment; filename="${m[2]}"`,'Cache-Control':'private, max-age=300'});const stream=createReadStream(file);stream.on('error',error=>res.destroy(error));res.on('close',()=>stream.destroy());stream.pipe(res);return;}
  throw new AppError('NOT_FOUND','This endpoint does not exist.',404);
 }catch(e){json(res,e.status||500,{error:{code:e.code||'INTERNAL_ERROR',message:e instanceof AppError?e.message:'The request could not be completed.'}});}
});
server.requestTimeout=30000;
const cleaner=setInterval(()=>{
 const now=Date.now();
 for(const [key,job] of recent)if(job.finishedAt&&now-job.finishedAt>=120000)recent.delete(key);
 for(const [id,job] of jobs){
  if(!job.finishedAt||now-job.finishedAt<=TTL)continue;
  jobs.delete(id);storedBytes-=job.fileBytes||0;
  rm(path.join(dataDir,id),{recursive:true,force:true}).catch(()=>{});
 }
},60000);cleaner.unref();
server.on('close',()=>clearInterval(cleaner));
return server;
}
export const server=createStickerServer();
if(process.argv[1]===fileURLToPath(import.meta.url)){
 let services=null;
 const origins=new Set((process.env.FRONTEND_ORIGIN||'http://localhost:5173').split(',').map(value=>value.trim().replace(/\/+$/,'')).filter(Boolean));
 if(process.env.NODE_ENV!=='production'&&process.env.RENDER!=='true'){
  for(const value of ['http://localhost:5173','http://127.0.0.1:5173','http://localhost:4173','http://127.0.0.1:4173'])origins.add(value);
 }
 if(process.env.WHATSAPP_ENABLED==='1'){
  try{const {createServices}=await import('./services.js');services=await createServices({origins});}
  catch{console.error('[admin] Configuration or database initialization failed. Check DATABASE_URL, ADMIN_JWT_SECRET and WHATSAPP_ENCRYPTION_KEY.');}
 }
 const app=createStickerServer({services});
 app.listen(Number(process.env.PORT||8080),process.env.HOST||'0.0.0.0',()=>console.log(`Sticker Studio API: http://localhost:${process.env.PORT||8080}`));
 if(services)services.start().catch(()=>console.error('[whatsapp] Saved connection could not resume. Reconnect from the admin dashboard.'));
 let shuttingDown=false;
 async function shutdown(){
  if(shuttingDown)return;shuttingDown=true;
  const deadline=setTimeout(()=>process.exit(1),25000);deadline.unref();
  await new Promise(resolve=>app.close(resolve));
  try{await services?.close()}catch{console.error('[whatsapp] Shutdown could not finish cleanly.');}
  clearTimeout(deadline);
 }
 process.once('SIGTERM',shutdown);process.once('SIGINT',shutdown);
}
