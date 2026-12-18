const {Chelsea}=require('./index.cjs');const assert=require('node:assert/strict');
function frame(seed=12345,n=960){let s=seed;const x=new Float32Array(n);for(let i=0;i<n;i++){s=(s*1103515245+12345)&0x7fffffff;x[i]=(s/1073741824-1)*0.1;}return x;}
async function rejects(promise,substr,what){try{await promise;}catch(e){assert.match(e.message,new RegExp(substr.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')),what+': '+e.message);return;}assert.fail(what+': expected rejection');}
(async()=>{const t=new Float32Array(256);t[0]=1;const v=await Chelsea.create(process.argv[2],process.argv[3],t);try{
assert.equal(await v.embeddingCount(),0);assert.deepEqual(await v.embeddingList(),[]);assert.equal(await v.selectedEmbedding(),'');
await v.registerEmbedding('alt',t);assert.equal(await v.embeddingExists('alt'),true);assert.equal(await v.embeddingCount(),1);assert.deepEqual(await v.embeddingList(),['alt']);
const got=await v.getEmbedding('alt');assert.equal(got.length,256);assert.equal(got[0],1);assert.equal(got[1],0);
await rejects(v.getEmbedding('missing'),'Unknown embedding','get unknown');
await rejects(v.registerEmbedding('bad',new Float32Array(255)),'Invalid Float32Array','wrong dim');
const bad=new Float32Array(256);bad[0]=1;bad[3]=NaN;await rejects(v.registerEmbedding('bad2',bad),'finite','NaN rejected');
await rejects(v.registerEmbedding('alt',t),'already registered','duplicate');
await v.registerEmbedding('alt',t,true);
await v.selectEmbedding('alt');assert.equal(await v.selectedEmbedding(),'alt');
await rejects(v.removeEmbedding('alt'),'Cannot remove the selected','remove selected');
await v.target(t);assert.equal(await v.selectedEmbedding(),'');
await v.removeEmbedding('alt');assert.equal(await v.embeddingExists('alt'),false);
await rejects(v.removeEmbedding('alt'),'Unknown embedding','remove unknown');
await rejects(v.configure({steps:0}),'Invalid audio','steps=0');
await rejects(v.configure({pitch:NaN}),'Invalid audio','NaN pitch');
await v.configure({}); // valid configure resets finished state
const x=frame();let total=0;for(let i=0;i<50;i++){const y=await v.process(x);assert(y.every(Number.isFinite));total+=y.length;}
const tail=await v.finish();assert(tail.length>0);total+=tail.length;assert.equal((await v.finish()).length,0);
await rejects(v.process(x),'960','process after finish');
await v.reset();assert((await v.process(x))!=null);
console.log('PASS',total);}finally{await v.close();}})().catch(e=>{console.error(e);process.exitCode=1;});
