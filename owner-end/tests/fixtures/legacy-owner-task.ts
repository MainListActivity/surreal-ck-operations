/** Test-only compatibility fixture. Construct an already-open task using the
 * current real owner command, then emulate its pre-Stage2 on-disk shape in the
 * isolated company fork. New-task team enforcement is covered separately. */
import {expect} from 'bun:test';
import {RecordId,type Surreal} from 'surrealdb';

export async function legacyOwnerTask(db:Surreal,taskId:string):Promise<void>{
 const id=new RecordId('company_meta','dual:task:'+taskId);
 const row=await db.select<Record<string,unknown>>(id);
 expect(row).toMatchObject({kind:'dual_task',taskId,state:'open',version:1,teamBindingRequired:true});
 expect(row?.lease).toBeUndefined();
 expect(row?.participantSessions).toBeUndefined();
 expect(row?.executorSessionId).toBeUndefined();
 await db.query('UPDATE ONLY $id UNSET teamBindingRequired RETURN NONE;',{id});
 expect((await db.select<Record<string,unknown>>(id))?.teamBindingRequired).toBeUndefined();
}
