import {createHash} from 'node:crypto';

const writes=new Set(['createProject','createTask','updateTask','updateTaskStatus','updateProject','assignSprintTasks','createSprint','updateSprint','startSprint','completeSprint','deleteSprint','removeSprintTask','createComment']);
const reads=new Set(['taskOptions','projectTasks','projectOptions','userProjects','projectDetail','projectSprints','listQueryableModels','queryData']);
const editableFields = {
  createTask: [
    'title', 'description', 'start_date', 'due_date', 'priority_id', 'type_id', 'assign_users',
  ],
  updateProject: [
    'title', 'description', 'emoji', 'start_date', 'due_date',
    'status_id', 'priority_id',
  ],
  updateTask: [
    'title', 'description', 'emoji', 'start_date', 'due_date',
    'status_id', 'priority_id', 'type_id', 'task_category_id',
    'parent_id', 'owned_id', 'assign_users', 'unassign_users',
    'tag_ids', 'remove_tag_ids',
  ],
  updateTaskStatus: ['status_id', 'start_date', 'due_date'],
  updateSprint: ['name', 'goal', 'start_date', 'end_date', 'duration'],
  startSprint: ['goal', 'start_date', 'end_date', 'duration'],
  completeSprint: ['retrospective'],
  assignSprintTasks: ['task_ids'],
  removeSprintTask: ['task'],
};
const fields = [
  'itProjectTaskDispatch',
  'itProjectProjectDispatch',
];
const canonical=value=>JSON.stringify(value,(_key,item)=>item && typeof item==='object' && !Array.isArray(item)?Object.fromEntries(Object.keys(item).sort().map(key=>[key,item[key]])):item);
const hash=value=>createHash('sha256').update(canonical(value)).digest('hex');
const fail=(message,status=409)=>Object.assign(new Error(message),{status});
const symbolic=value=>canonical(value)?.includes('@review:');
const replace=(value,ids)=>JSON.parse(JSON.stringify(value,(_key,item)=>typeof item==='string' && ids[item]?ids[item]:item));

export function createMcpReview({store,client,plan,destination=''}) {
  const locks=new Set();
  const summaryOf=m=>m?.postMeetingBatch?.status==='done'?m.postMeetingBatch.summary:m?.summary;
  const context=()=>({destination,projectId:client.projectId,taskTypeId:client.taskTypeId,taskCategoryId:client.taskCategoryId,taskStatusName:client.taskStatusName});
  const revision=(m,s)=>hash({summary:{...s,dbSummaryId:undefined},transcripts:m.transcripts,context:context()});
  function register(meeting,summary) {
    if (!summary || !meeting?.hostId) return null;
    const key=revision(meeting,summary);
    if (!store.get(meeting.id)?.mcpReviews?.[key]) store.transact(()=>{
      const current=store.get(meeting.id);current.mcpReviews ||= {};
      current.mcpReviews[key]={revision:key,hostId:meeting.hostId,status:'pending',createdAt:new Date().toISOString(),operations:[],reads:[]};
    });
    return store.get(meeting.id).mcpReviews[key];
  }
  function current(id) {
    const meeting=store.get(id);
    if (!meeting) throw fail('Rapat tidak ditemukan.',404);
    if (!meeting.hostId) throw fail('Identitas host rapat tidak tersedia; pengiriman diblokir.',409);
    if (!summaryOf(meeting)) throw fail('Notulen belum tersedia untuk ditinjau.',409);
    return {meeting,summary:summaryOf(meeting),record:register(meeting,summaryOf(meeting))};
  }
  const save=(id,key,update)=>store.transact(()=>Object.assign(store.get(id).mcpReviews[key],update));
  function publicRecord(record,actor,meeting) {
    const host=actor===store.get(meeting.id)?.hostId;
    if(!host)throw fail('Hanya host rapat yang dapat mengakses tinjauan MCP.',403);
    return {isHost:true,revision:record.revision,planDigest:record.planDigest || '',status:record.status,
      canDecide:host && ['pending','ready','rejected','blocked'].includes(record.status),
      operations:host?record.operations:[],
      evidence:host?(summaryOf(meeting)?.sourceEvidence?.items || []):[],
      options:host?record.options || {}:{},
      error:record.error || null,
      decidedBy:record.decidedBy || null,decidedAt:record.decidedAt || null,
      results:host?record.results || []:[],note:record.note || null};
  }
  async function prepare(id,actor) {
    const {meeting,summary,record}=current(id);
    if(actor!==meeting.hostId)throw fail('Hanya host rapat yang dapat mengakses tinjauan MCP.',403);
    if(record.status==='sending' && !locks.has(id)) save(id,record.revision,{status:'needs_check',error:'Pengiriman terputus. Periksa hasil di IT Project; sistem tidak mengirim ulang otomatis.'});
    if (record.status === 'blocked') {
      return publicRecord(record, actor, meeting);
    }
    if (record.status !== 'pending') {
      return publicRecord(record, actor, meeting);
    }
    if(locks.has(id))return publicRecord(record,actor,meeting);
    const summaryClaims=['actionItems','taskUpdates','taskEdits','projectCreations','projectUpdates','sprintOperations'].flatMap(field=>summary?.[field] || []);
    if(!client.authenticated) {
      if(!summaryClaims.length) {
        const markers=Object.fromEntries(fields.map(field=>[field,meeting[field] || {}]));
        const planDigest=hash({operations:[],conditions:[],markers});
        save(id,record.revision,{status:'ready',operations:[],reads:[],markers,options:{},planDigest,note:null,error:null});
        return publicRecord(record,actor,meeting);
      }
      save(id,record.revision,{status:'blocked',error:'Koneksi akun IT Project belum tersedia.'});
      return publicRecord(record,actor,meeting);
    }
    locks.add(id);
    try {
      const shadow={meetings:structuredClone(store.meetings),get(key){return this.meetings.get(key)},transact(fn){return fn()}};
      const operations=[],conditions=[],optionSnapshots={};
      const proxy=new Proxy(client,{get(target,key){
        if(writes.has(key))return async args=>{
          const operation={method:key,args:structuredClone(args),ref:`@review:${operations.length}`};operations.push(operation);
          return {data:{data:{id:operation.ref,title:args.title,created_at:new Date().toISOString()}}};
        };
        if(reads.has(key))return async(...args)=>{
          if(symbolic(args))throw fail('Opsi proyek baru belum tersedia; tinjau task setelah proyek dibuat.');
          const result=await target[key](...args);
          conditions.push({method:key,args:structuredClone(args),digest:hash(result.data)});

          if(['taskOptions','projectOptions','projectSprints','projectTasks','projectDetail'].includes(key)){
            optionSnapshots[key]=result.data?.data ?? result.data;
          }

          return result;
        };
        const value=Reflect.get(target,key);if(typeof value==='function')throw fail('Operasi MCP tidak dikenal.',400);return value;
      }});
      let note=null;
      try{await plan(shadow.get(id),structuredClone(summary),proxy,shadow);}catch(error){
        if(operations.length && operations.every(op=>op.method==='createProject')) note='Tinjauan ini hanya membuat proyek. Task untuk proyek baru memerlukan tinjauan berikutnya setelah opsi proyek tersedia.';
        else throw error;
      }
      if(revision(store.get(id),summaryOf(store.get(id)))!==record.revision)throw fail('Notulen berubah saat menyiapkan tinjauan. Muat ulang.');
      const claims=['actionItems','taskUpdates','taskEdits','projectCreations','projectUpdates'].flatMap(field=>summary[field] || []);
      if(!operations.length && claims.length)throw fail('Tidak ada perubahan yang dapat disiapkan. Periksa target proyek/task dan hasil sinkronisasi sebelumnya.');
      const markers=Object.fromEntries(fields.map(field=>[field,shadow.get(id)[field] || {}]));
      const planDigest=hash({operations,conditions,markers});
      save(id,record.revision,{status:'ready', operations, reads:conditions, markers, options:optionSnapshots, planDigest, note, error:null,});
    } catch(error){save(id,record.revision,{status:'blocked',error:error.message});}
    finally{locks.delete(id);}
    return publicRecord(record,actor,meeting);
  }
  async function decide(id,actor,body) {
    const {meeting,summary,record}=current(id);
    if(actor!==meeting.hostId)throw fail('Hanya host rapat yang boleh menyetujui.',403);
    if(typeof body.decision!=='boolean')throw fail('Pilih Ya atau Tidak.',400);
    if(body.revision!==record.revision || body.planDigest!==record.planDigest)throw fail('Versi tinjauan sudah berubah. Muat ulang.');
    if(record.status==='sent')return publicRecord(record,actor,meeting);
    if(locks.has(id) || ['sending','needs_check'].includes(record.status))throw fail('Hasil pengiriman perlu diperiksa; tidak dikirim ulang otomatis.');
    if(!body.decision && ['pending','blocked','ready','rejected'].includes(record.status)){save(id,record.revision,{status:'rejected',decidedBy:actor,decidedAt:new Date().toISOString()});return publicRecord(record,actor,meeting);}
    if(!['ready','rejected'].includes(record.status) || !record.planDigest)throw fail('Rencana belum siap ditinjau.');
    const approvedIndexes = body.approvedIndexes === undefined
      ? record.operations.map((_, index) => index)
      : body.approvedIndexes;

    if (
      !Array.isArray(approvedIndexes) ||
      approvedIndexes.some(index =>
        !Number.isInteger(index) || index < 0 || index >= record.operations.length
      )
    ) {
      throw fail('Daftar item yang disetujui tidak valid.', 400);
    }

    const uniqueIndexes = [...new Set(approvedIndexes)];
    if (!uniqueIndexes.length) {
      save(id, record.revision, {
        status: 'rejected',
        decidedBy: actor,
        decidedAt: new Date().toISOString(),
        note: 'Tidak ada item yang dipilih untuk dikirim.',
      });
      return publicRecord(record, actor, meeting);
    }

    const edits = body.edits && typeof body.edits === 'object' && !Array.isArray(body.edits)
      ? body.edits
      : {};

    const selectedOperations = uniqueIndexes.map(index => {
      const original = record.operations[index];
      const patch = edits[index] || {};

      if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
        throw fail(`Perubahan item ${index + 1} tidak valid.`, 400);
      }

      const allowedFields = new Set(editableFields[original.method] || []);
      for (const [key, value] of Object.entries(patch)) {
        if (!allowedFields.has(key)) {
          throw fail(`Field '${key}' tidak dapat diedit pada aksi ${original.method}.`, 400);
        }

        const validValue =
          typeof value === 'string' ||
          typeof value === 'boolean' ||
          (Array.isArray(value) && value.every(item => typeof item === 'string')) ||
          (value && typeof value === 'object' && !Array.isArray(value));

        if (!validValue) {
          throw fail(`Nilai field '${key}' tidak valid.`, 400);
        }
      }

      return {
        index,
        operation: {
          ...structuredClone(original),
          args: { ...original.args, ...patch },
        },
      };
    });

    locks.add(id);
    let sending=false;
    try {
      for(const condition of record.reads){
        const result=await client[condition.method](...condition.args);
        const currentDigest = hash(result.data);

        if (currentDigest !== condition.digest) {
          console.warn('[MCP REVIEW] Snapshot MCP berubah saat persetujuan.', {
            meetingId: id,
            method: condition.method,
            args: condition.args,
            expectedDigest: condition.digest,
            actualDigest: currentDigest,
          });

          save(id,record.revision,{
            status:'pending',
            planDigest:'',
            operations:[],
            error:'Data IT Project berubah. Tinjau rencana terbaru.'
          });

          throw fail('Data IT Project berubah. Muat ulang untuk meninjau kembali.');
        }
        }
      if(store.get(id)?.hostId!==actor)throw fail('Host rapat berubah; persetujuan harus diberikan host saat ini.',403);
      if(revision(store.get(id),summaryOf(store.get(id)))!==record.revision)throw fail('Notulen berubah; perlu persetujuan baru.');
      save(id,record.revision,{status:'sending',decidedBy:actor,decidedAt:new Date().toISOString(),results:[]});sending=true;
      const ids={};
      for(const {index,operation} of selectedOperations) {
        if(store.get(id)?.hostId!==actor)throw fail('Host berubah saat pengiriman. Periksa hasil parsial.');
        if(revision(store.get(id),summaryOf(store.get(id)))!==record.revision)throw fail('Notulen berubah ketika pengiriman berlangsung. Periksa hasil parsial.');
        const args=replace(operation.args,ids);
        if(symbolic(args))throw fail('Target aksi belum terkonfirmasi.');
        save(id,record.revision,{activeOperation:index});
        const result=await client[operation.method](args);
        const data=result?.data?.data || result?.data?.project || result?.data;
        if(['createTask','createProject','createSprint'].includes(operation.method)){
          if(!data?.id)throw fail('Layanan menerima aksi tetapi ID hasil tidak tersedia. Periksa IT Project.');
          ids[operation.ref]=data.id;
        }
        store.transact(()=>{
          const m=store.get(id),r=m.mcpReviews[record.revision];r.results.push({index,method:operation.method,status:'sent',id:data?.id || null});
          for(const field of fields){
            const entries=replace(record.markers[field],ids);
            m[field] ||= {};
            for(const [key,entry] of Object.entries(entries))if(!symbolic(entry))m[field][key]=entry;
          }
        });
      }
      if(record.note){
        save(id,record.revision,{status:'pending',completedPlans:[...(record.completedPlans || []),{planDigest:record.planDigest,results:record.results,decidedBy:actor,decidedAt:record.decidedAt}],operations:[],reads:[],planDigest:'',error:null});
      } else save(id,record.revision,{status:'sent',sentAt:new Date().toISOString(),activeOperation:null,error:null});
    } catch (error) {
      if (sending) {
        const failedIndex = record.activeOperation ?? null;
        const failedOperation = Number.isInteger(failedIndex)
          ? record.operations[failedIndex]
          : null;

        console.error('[MCP REVIEW] Operasi pengiriman gagal.', {
          meetingId: id,
          operationIndex: failedIndex,
          method: failedOperation?.method || null,
          message: error.message,
        });

        save(id, record.revision, {
          status: 'needs_check',
          error: 'Pengiriman berhenti pada ' +
            (failedOperation?.method || 'operasi MCP') +
            ': ' + error.message +
            '. Periksa IT Project sebelum mencoba lagi.',
        });
      } else {
        throw error;
      }
    } finally{locks.delete(id);}
    return publicRecord(record,actor,meeting);
  }
  return {register,review:prepare,decide};
}
