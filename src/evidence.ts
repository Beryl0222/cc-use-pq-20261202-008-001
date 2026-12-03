import { createHash } from 'node:crypto';
import { compareText,need } from './model.js';
import type { Analysis, DialogueTurn, Document, Mention, Review, Statement, TurnAttribution } from './model.js';

export function digest(value:unknown) {
  function stable(item:unknown):string {
    if (Array.isArray(item)) return '['+item.map(stable).join(',')+']';
    if(item!==null&&typeof item==='object') {
      const pairs=Object.entries(item).filter(([,v])=>v!==undefined).sort(([a],[b])=>compareText(a,b));
      return '{'+pairs.map(([k,v])=>JSON.stringify(k)+':'+stable(v)).join(',')+'}';
    }
    return JSON.stringify(item)??'null';
  }
  return createHash('sha256').update(stable(value)).digest('hex');
}

export function statementBasis(doc:Document,result:Analysis,claim:Statement,registryDigest:string) {
  const {id,revision,lineage}=doc;
  const scope=result.scopes.find(value=>value.id===claim.scope);
  const turn=claim.turn?result.turns.find(value=>value.id===claim.turn):undefined;
  return digest({id,revision,lineage,registryDigest,claim,scope,turn,
    raw:doc.text.slice(claim.start,claim.end)});
}

export interface DialogueEvidence {
  turn:string;
  dialogue:string;
  index:number;
  speakerCandidates:string[];
  addresseeCandidates:string[];
  speakerCertainty:'resolved'|'possible';
  addresseeCertainty:'resolved'|'possible'|null;
  priorTurns:string[];
  nestedScopes:string[];
  derived:boolean;
}

export interface Evidence {
  document:string;
  title:string;
  revision:number;
  lineage:string;
  kind:Document['kind'];
  statement:Statement;
  basis:string;
  resolution:'unreviewed'|'accepted'|'resolved'|'suppressed';
  person:string|null;
  addressee:string|null;
  personCandidates:string[];
  addresseeCandidates:string[];
  personCertainty:'resolved'|'possible'|null;
  addresseeCertainty:'resolved'|'possible'|null;
  dialogue:DialogueEvidence|null;
  review:string|null;
}

function certaintyOf(entries:TurnAttribution[], person:string):'resolved'|'possible' {
  return entries.some(e=>e.person===person&&e.certainty==='resolved')?'resolved':'possible';
}

function hydrateDialogue(turn:DialogueTurn, allTurns:DialogueTurn[], derived:boolean):DialogueEvidence {
  const speaker=turn.speaker;
  const addressee=turn.addressee;
  const resolvedSpeaker=speaker.find(e=>e.certainty==='resolved');
  const resolvedAddressee=addressee.find(e=>e.certainty==='resolved');
  const priorTurns=allTurns
    .filter(other=>other.dialogue===turn.dialogue&&other.index<turn.index)
    .map(other=>other.id);
  return {
    turn:turn.id,dialogue:turn.dialogue,index:turn.index,
    speakerCandidates:[...new Set(speaker.map(e=>e.person))].sort(compareText),
    addresseeCandidates:[...new Set(addressee.map(e=>e.person))].sort(compareText),
    speakerCertainty:resolvedSpeaker?'resolved':speaker.length?'possible':'resolved',
    addresseeCertainty:resolvedAddressee?'resolved':addressee.length?'possible':null,
    priorTurns,
    nestedScopes:turn.nestedScopes,
    derived,
  };
}

export function formEvidence(doc:Document,result:Analysis,registryDigest:string,
  reviews:Review[]=[]):Evidence[] {
  const byId=new Map<string,Review>();
  for(const item of reviews) {
    need(item.document===doc.id&&item.revision===doc.revision,'review-scope','复核引用了另一文稿或版本',409);
    need(!byId.has(item.statement),'review-conflict','同一展册不能使用互相冲突的复核',409);
    byId.set(item.statement,item);
  }
  const turnById=new Map(result.turns.map(t=>[t.id,t]));
  const reviewedTurns=new Set<string>();
  for(const statement of result.statements) {
    if(statement.turn&&byId.has(statement.id)) reviewedTurns.add(statement.turn);
  }
  // 复核只约束相邻轮次的候选，不重写它们的事实；内层转述先闭合，上一层轮次仍可接续。
  const constrainedTurns=new Set<string>();
  for(const turnId of reviewedTurns) {
    const turn=turnById.get(turnId)!;
    for(const other of result.turns) {
      if(other.dialogue!==turn.dialogue) continue;
      if(Math.abs(other.index-turn.index)<=1) constrainedTurns.add(other.id);
    }
  }
  const records=result.statements.map(statement=>{
    const basis=statementBasis(doc,result,statement,registryDigest);
    const review=byId.get(statement.id);
    if(review) {
      byId.delete(statement.id);
      checkReview(statement,basis,review,result);
    }
    const turn=statement.turn?turnById.get(statement.turn):undefined;
    const turnResolvedSpeaker=turn?.speaker.find(e=>e.certainty==='resolved')?.person??null;
    const subjectCandidates=statement.subject?.candidates??[];
    const turnSpeakerCandidates=turn?[...new Set(turn.speaker.map(e=>e.person))]:[];
    const addresseeCandidates=statement.addressee?.candidates??
      (turn?[...new Set(turn.addressee.map(a=>a.person))].sort(compareText):[]);
    const derived=Boolean(turn&&constrainedTurns.has(turn.id)&&!reviewedTurns.has(turn.id));
    // 轮次说话人确知时优先采用，其次句中主语，最后保留轮次的“可能”候选。
    let person:string|null;
    if(review?.action==='resolve') person=review.person!;
    else person=turnResolvedSpeaker??statement.subject?.person??null;
    if(!person&&turn) {
      const possible=turn.speaker.find(e=>e.certainty==='possible');
      if(possible) person=possible.person;
    }
    let addressee=statement.addressee?.person??null;
    if(!addressee&&turn) {
      const resolved=turn.addressee.find(e=>e.certainty==='resolved');
      if(resolved) addressee=resolved.person;
    }
    const personCertainty:Evidence['personCertainty']=
      review?.action==='resolve'?'resolved':
      person&&turn?certaintyOf(turn.speaker,person):
      person?'resolved':null;
    const addresseeCertainty:Evidence['addresseeCertainty']=
      addressee&&turn?certaintyOf(turn.addressee,addressee):addressee?'resolved':null;
    const allPersonCandidates=[...new Set([
      ...subjectCandidates,...turnSpeakerCandidates,...(person?[person]:[]),
    ])].sort(compareText);
    const resolution=({accept:'accepted',resolve:'resolved',suppress:'suppressed'} as const)[review?.action??'accept'];
    const dialogue=turn?hydrateDialogue(turn,result.turns,derived):null;
    return {document:doc.id,title:doc.title,revision:doc.revision,lineage:doc.lineage,kind:doc.kind,
      statement,basis,person,addressee,
      personCandidates:allPersonCandidates,
      addresseeCandidates,personCertainty,addresseeCertainty,dialogue,
      resolution:review?resolution:'unreviewed',review:review?.id??null} satisfies Evidence;
  });
  need(byId.size===0,'missing-statement','复核引用的原始断言不存在',409);
  return records;
}

function admissible(mention:Mention|null,person:string|undefined,result?:Analysis,statement?:Statement) {
  if(!person) return false;
  if(mention?.status==='ambiguous'&&mention.candidates.includes(person)) return true;
  // 轮次归属产生的候选同样允许编辑确认。
  if(result&&statement?.turn) {
    const turn=result.turns.find(t=>t.id===statement.turn);
    if(turn?.speaker.some(e=>e.person===person)) return true;
  }
  return false;
}

export function checkReview(statement:Statement,expected:string,review:Review,result?:Analysis) {
  need(review.basis===expected,'stale-evidence','复核依据与当前原文、归属或词表版本不一致',409);
  if(review.action==='resolve') {
    need(admissible(statement.subject,review.person,result,statement),
      'invalid-resolution','只能从歧义人物的有效候选中确认',409);
  }
}

function usable(item:Evidence) {
  return item.resolution!=='suppressed'&&item.person!==null&&
    (item.statement.voice==='narration'||item.statement.voice==='documented')&&
    (item.statement.position==='affirmed'||item.statement.position==='negated')&&
    item.statement.years!==null;
}

function ordered(a:Evidence,b:Evidence) {
  return compareText(a.document,b.document)||a.revision-b.revision||a.statement.start-b.statement.start||
    a.statement.trigger.start-b.statement.trigger.start;
}

interface ConflictRow {
  group:string;first:number;last:number;
  affirmingLineages:string[];denyingLineages:string[];
  conditional:boolean;
  witnesses:{document:string;revision:number;basis:string;statement:string;position:string;
    evidence:string;certainty:string;candidates:string[]}[];
}

export function conflicts(items:Evidence[]) {
  const groups=new Map<string,{affirm:Evidence[];deny:Evidence[]}>();
  for(const item of items) {
    if(!usable(item)) continue;
    const key=item.person+'/'+item.statement.verb;
    let group=groups.get(key);
    if(!group) {
      group={affirm:[],deny:[]};
      groups.set(key,group);
    }
    (item.statement.position==='affirmed'?group.affirm:group.deny).push(item);
  }
  const report:ConflictRow[]=[];
  for(const [group,{affirm,deny}] of groups) {
    if(!affirm.length||!deny.length) continue;
    const years=new Map<string,{first:number;last:number;affirm:Set<string>;deny:Set<string>;witnesses:Set<string>;conditional:boolean}>();
    for(const yes of affirm) {
      for(const no of deny) {
        if(yes.lineage===no.lineage) continue;
        const first=Math.max(yes.statement.years!.first,no.statement.years!.first);
        const last=Math.min(yes.statement.years!.last,no.statement.years!.last);
        if(first>last) continue;
        const index=first+'-'+last;
        const uncertain=yes.personCertainty!=='resolved'||no.personCertainty!=='resolved';
        const row=years.get(index)??{first,last,affirm:new Set(),deny:new Set(),witnesses:new Set(),conditional:false};
        row.affirm.add(yes.lineage);
        row.deny.add(no.lineage);
        row.witnesses.add(yes.basis);
        row.witnesses.add(no.basis);
        row.conditional=row.conditional||uncertain;
        years.set(index,row);
      }
    }
    for(const row of [...years.values()].sort((a,b)=>a.first-b.first||a.last-b.last)) {
      const entries=items.filter(item=>row.witnesses.has(item.basis)).sort(ordered);
      report.push({group,first:row.first,last:row.last,
        affirmingLineages:[...row.affirm].sort(compareText),denyingLineages:[...row.deny].sort(compareText),
        conditional:row.conditional,
        witnesses:entries.map(item=>({document:item.document,revision:item.revision,basis:item.basis,
          statement:item.statement.id,position:item.statement.position,evidence:item.statement.evidence,
          certainty:item.personCertainty??'resolved',candidates:item.personCandidates}))});
    }
  }
  return report.sort((a,b)=>compareText(a.group,b.group)||a.first-b.first||a.last-b.last);
}
