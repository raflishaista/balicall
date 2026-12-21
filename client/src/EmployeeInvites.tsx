import { useEffect, useRef, useState } from 'react';
import { apiRequest, meetingPath } from './api';
export function EmployeeInvites({meetingId,token}:{meetingId:string;token:string}){
  const [open,setOpen]=useState(false),[employees,setEmployees]=useState<{employee_id:string;name:string;department:string}[]>([]),[selected,setSelected]=useState<string[]>([]),[busy,setBusy]=useState(false),[message,setMessage]=useState('');
  const lock=useRef(false),root=useRef<HTMLDivElement>(null),button=useRef<HTMLButtonElement>(null),panel=useRef<HTMLDivElement>(null);
  useEffect(()=>{
    if(!open)return;
    panel.current?.querySelector<HTMLButtonElement>('button')?.focus();
    const dismissOutside=(event:PointerEvent)=>{if(event.target instanceof Node && !root.current?.contains(event.target))setOpen(false);};
    document.addEventListener('pointerdown',dismissOutside);
    const controller=new AbortController();
    void apiRequest<{employees:typeof employees}>('/employees',{signal:controller.signal}).then(data=>{if(!controller.signal.aborted)setEmployees(data.employees);}).catch(()=>{if(!controller.signal.aborted)setMessage('Direktori belum tersambung.');});
    return()=>{document.removeEventListener('pointerdown',dismissOutside);controller.abort();};
  },[open]);
  return <div ref={root} className="notification-center" onKeyDown={e=>{if(e.key==='Escape'){setOpen(false);button.current?.focus();}}}><button ref={button} className="button-secondary" type="button" aria-expanded={open} onClick={()=>setOpen(v=>!v)}>Undang karyawan</button>{open&&<div className="notification-inbox" ref={panel} role="region" aria-label="Undang karyawan"><h2>Undang karyawan</h2><button className="text-button" type="button" onClick={()=>{setOpen(false);button.current?.focus();}}>Tutup</button><p>Undangan masuk ke inbox akun dan perangkat yang mengaktifkan Web Push.</p>{employees.map(employee=><label className="employee-invite-choice" key={employee.employee_id}><input type="checkbox" disabled={busy||!selected.includes(employee.employee_id)&&selected.length>=20} checked={selected.includes(employee.employee_id)} onChange={e=>setSelected(old=>e.target.checked?[...old,employee.employee_id]:old.filter(id=>id!==employee.employee_id))}/><span>{employee.name}<small>{employee.employee_id} · {employee.department}</small></span></label>)}{message&&<p role="status">{message}</p>}<button className="button-primary" type="button" disabled={busy||!selected.length} onClick={()=>{if(lock.current)return;lock.current=true;setBusy(true);void apiRequest(meetingPath(meetingId,'employee-invites'),{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify({employeeIds:selected})}).then(()=>{setMessage('Undangan tersimpan di inbox penerima.');setSelected([]);}).catch(e=>setMessage(e.message)).finally(()=>{lock.current=false;setBusy(false);});}}>Kirim undangan</button></div>}</div>;
}
