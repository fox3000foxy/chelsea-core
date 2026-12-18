const {Worker}=require('node:worker_threads');const path=require('node:path');
class Voracle {
 constructor(addon){this.worker=new Worker(path.join(__dirname,'worker.cjs'),{workerData:{addon:path.resolve(addon)}});this.pending=new Map();this.id=0;this.closed=false;this.worker.on('message',({id,result,error})=>{const p=this.pending.get(id);if(!p)return;this.pending.delete(id);error?p.reject(Error(error)):p.resolve(result);});const fail=e=>{this.closed=true;for(const p of this.pending.values())p.reject(e);this.pending.clear();};this.worker.on('error',fail);this.worker.on('exit',code=>fail(Error('Worker exited: '+code)));}
 static async create(addon,models,target){const v=new Voracle(addon);try{await v.call('create',path.resolve(models),target);return v;}catch(e){await v.worker.terminate();throw e;}}
 call(op,...args){if(this.closed)return Promise.reject(Error('Closed engine'));return new Promise((resolve,reject)=>{const id=++this.id;this.pending.set(id,{resolve,reject});try{this.worker.postMessage({id,op,args});}catch(e){this.pending.delete(id);reject(e);}});}
 process(x){return this.call('process',x);} finish(){return this.call('finish');} reset(){return this.call('reset');} target(t){return this.call('target',t);} async close(){if(this.closed)return;try{await this.call('close');}finally{this.closed=true;await this.worker.terminate();}}
}
module.exports={Voracle};
