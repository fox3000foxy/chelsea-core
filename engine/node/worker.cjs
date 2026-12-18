const {parentPort,workerData}=require('node:worker_threads');
const v=require(workerData.addon);let h;
parentPort.on('message',({id,op,args})=>{try{let result;if(op==='create'){h=v.create(...args);}else{if(!h)throw Error('Closed engine');result=v[op](h,...args);if(op==='close')h=null;}parentPort.postMessage({id,result});}catch(e){parentPort.postMessage({id,error:e.message});}});
