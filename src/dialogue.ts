import { compareText, includes, shares } from './model.js';
import type {
  Dialogue, DialogueMark, DialogueTurn, Document, Mention, Span, TurnAttribution, TurnMark, YearRange,
} from './model.js';
import type { Clause } from './quotes.js';
import type { ParsedScope } from './quotes.js';
import type { Attribution } from './attribution.js';

export interface SolvedDialogues {
  dialogues: Dialogue[];
  turns: DialogueTurn[];
  byScope: Map<string, DialogueTurn>;
  speakerOf: Map<string, Mention>;
  addresseeOf: Map<string, Mention>;
}

interface Seed {
  turn: DialogueTurn;
  scope: ParsedScope;
  frame: Clause[];
  explicitSpeaker: Mention[];
  explicitAddressee: Mention[];
  cueSpeakerIds: string[];
  cueAddresseeIds: string[];
  markSpeakerIds: string[];
  markAddresseeIds: string[];
  frameSpeakers: Mention[];
  frameAddressees: Mention[];
  frameNames: Mention[];
  asks: boolean;
  answers: boolean;
  says: boolean;
  reported: boolean;
  continuation: boolean;
  speakerEvidence: Span[];
  addresseeEvidence: Span[];
}

const askCue=/问|诘|询/;
const answerCue=/答|对曰|应|回/;
const sayCue=/曰|语|谓|言|云/;
const reportCue=/述|转述|引|尝言|旧语|有言/;
const continueCue=/又|续|接着|随后|再/;
// 这些言语动词后的宾语是受话人，前面的主语是说话人。
const addressVerbs=/问|诘|询|谓|语/;

function uniqueIds(values:(string|undefined|null)[]):string[] {
  return [...new Set(values.filter((v):v is string => Boolean(v)))].sort(compareText);
}

function mentionIds(mentions:Mention[]):string[] {
  return uniqueIds(mentions.flatMap(m => m.person ? [m.person] : m.candidates));
}

function pick(mentions:Mention[]):Mention|null {
  if(!mentions.length) return null;
  const resolved=mentions.find(m => m.status==='resolved'&&m.person);
  if(resolved) return resolved;
  const ids=mentionIds(mentions);
  if(ids.length===1 && mentions.some(m=>m.person===ids[0])) return mentions.find(m=>m.person===ids[0])!;
  const base=mentions.at(-1)!;
  if(ids.length>1) return {...base,person:null,status:'ambiguous' as const,candidates:ids};
  return base;
}

type Certainty=TurnAttribution['certainty'];

function synthetic(person:string, certainty:Certainty, basis:string, span:Span):TurnAttribution {
  return {person,certainty,basis,span};
}

function fromMention(mention:Mention, basis:string, span:Span):TurnAttribution[] {
  if(mention.person) return [synthetic(mention.person,'resolved',basis,span)];
  return mention.candidates.map(person=>synthetic(person,'possible',basis,span));
}

function mergeAttribution(existing:TurnAttribution[], incoming:TurnAttribution[]):TurnAttribution[] {
  const map=new Map<string,TurnAttribution>();
  for(const item of [...existing,...incoming]) {
    const prior=map.get(item.person);
    if(!prior || (prior.certainty==='possible'&&item.certainty==='resolved')) map.set(item.person,item);
  }
  return [...map.values()].sort((a,b)=>compareText(a.person,b.person));
}

function attribute(entries:TurnAttribution[]):Mention|null {
  if(!entries.length) return null;
  const resolved=entries.filter(e=>e.certainty==='resolved').map(e=>e.person);
  const ids=uniqueIds(entries.map(e=>e.person));
  const anchor=entries[0].span;
  if(resolved.length===1) {
    return {start:anchor.start,end:anchor.end,surface:'',person:resolved[0],candidates:[resolved[0]],
      status:'resolved',how:'speaker-cue'};
  }
  return {start:anchor.start,end:anchor.end,surface:'',person:null,candidates:ids,
    status:ids.length?'ambiguous':'unattributed',how:'speaker-cue'};
}

// 解析框架小句中“X 问/谓 Y 曰 …”的角色：动词前为主语（说话人），
// 紧跟问/谓类受事动词的名词为受话人，曰/言/云之后是引语内容而非人物。
function frameRoles(doc:Document, frame:Clause[], attributor:Attribution, anchor:YearRange|null) {
  const speakers:Mention[]=[];
  const addressees:Mention[]=[];
  for(const clause of frame) {
    const text=doc.text.slice(clause.start,clause.end);
    const names=attributor.detect(doc,clause,anchor)
      .map(found=>attributor.resolveMention(found,anchor));
    for(const name of names) {
      const before=text.slice(0,name.start-clause.start);
      // 名字紧接受事动词（同小句、无句读隔断）即为受话人。
      if(addressVerbs.test(before)&&!/[。！？；;，,]/.test(before.slice(-1))) {
        addressees.push(name);
      } else {
        speakers.push(name);
      }
    }
  }
  return {speakers,addressees};
}

export function solveDialogues(doc:Document, parsed:ParsedScope[], clauseList:Clause[],
  attributor:Attribution, scopeSpeaker:Map<string,Mention|null>, scopeAddressee:Map<string,Mention|null>,
  issues:{code:string;start:number;end:number}[]): SolvedDialogues {
  const byId=new Map(parsed.map(scope=>[scope.id,scope]));
  const quoteScopes=parsed.filter(scope=>scope.depth>0).sort((a,b)=>a.start-b.start||b.end-a.end);
  const clausesByScope=new Map<string,Clause[]>();
  for(const clause of clauseList) {
    const list=clausesByScope.get(clause.scope)??[];
    list.push(clause);
    clausesByScope.set(clause.scope,list);
  }
  const childrenOf=new Map<string,ParsedScope[]>();
  for(const scope of quoteScopes) {
    const list=childrenOf.get(scope.parent!)??[];
    list.push(scope);
    childrenOf.set(scope.parent!,list);
  }
  for(const list of childrenOf.values()) list.sort((a,b)=>a.start-b.start);

  const dialogueAt=(span:Span):DialogueMark|undefined =>
    doc.dialogues.find(mark=>includes(span,mark));
  const marksAt=(span:Span):TurnMark[] =>
    doc.turnMarks.filter(mark=>includes(mark,span)||shares(mark,span));

  const seeds=new Map<string,Seed>();
  const ordered:Seed[]=[];
  for(const scope of quoteScopes) {
    const parent=byId.get(scope.parent!)!;
    const siblings=childrenOf.get(parent.id)??[];
    const ownIndex=siblings.findIndex(s=>s.id===scope.id);
    const previousSiblingEnd=ownIndex>0?siblings[ownIndex-1].end:parent.start;
    const frame=(clausesByScope.get(parent.id)??[])
      .filter(clause=>clause.start>=previousSiblingEnd&&clause.end<=scope.start);
    const frameText=frame.map(c=>doc.text.slice(c.start,c.end)).join('');
    const innerText=doc.text.slice(scope.start,scope.end);
    const asks=askCue.test(frameText)||/[？?]/.test(innerText);
    const answers=answerCue.test(frameText);
    const says=sayCue.test(frameText);
    const reported=reportCue.test(frameText)||(childrenOf.get(scope.id)??[]).length>0;
    const continuation=continueCue.test(frameText);

    const explicitSpeaker:Mention[]=[];
    const explicitAddressee:Mention[]=[];
    // cue 是文稿自带的权威标注；turnMark 是编辑提名的候选，可能不止一个。
    const cueSpeakerIds:string[]=[];
    const cueAddresseeIds:string[]=[];
    const markSpeakerIds:string[]=[];
    const markAddresseeIds:string[]=[];
    const speakerEvidence:Span[]=[];
    const addresseeEvidence:Span[]=[];
    const cueSpeaker=scopeSpeaker.get(scope.id)??null;
    const cueAddressee=scopeAddressee.get(scope.id)??null;
    if(cueSpeaker) {
      explicitSpeaker.push(cueSpeaker);
      if(cueSpeaker.person) cueSpeakerIds.push(cueSpeaker.person);
      speakerEvidence.push({start:scope.start-1,end:scope.start});
    }
    if(cueAddressee) {
      explicitAddressee.push(cueAddressee);
      if(cueAddressee.person) cueAddresseeIds.push(cueAddressee.person);
      addresseeEvidence.push({start:scope.start-1,end:scope.start});
    }

    const roles=frameRoles(doc,frame,attributor,scope.anchor);
    const frameSpeakers=roles.speakers;
    const frameAddressees=roles.addressees;
    for(const name of frameSpeakers) speakerEvidence.push({start:name.start,end:name.end});
    for(const name of frameAddressees) addresseeEvidence.push({start:name.start,end:name.end});
    const frameNames=[...frameSpeakers,...frameAddressees];

    let markContinuation=false;
    for(const mark of marksAt(scope)) {
      if(mark.speaker) {
        const mention=attributor.named(mark.speaker,scope.anchor,mark);
        explicitSpeaker.push(mention);
        markSpeakerIds.push(mark.speaker);
        speakerEvidence.push({start:mark.start,end:mark.end});
      }
      if(mark.addressee) {
        const mention=attributor.named(mark.addressee,scope.anchor,mark);
        explicitAddressee.push(mention);
        markAddresseeIds.push(mark.addressee);
        addresseeEvidence.push({start:mark.start,end:mark.end});
      }
      markContinuation=markContinuation||(mark.continuation??false);
    }

    const mark=dialogueAt(scope);
    const participants=uniqueIds([
      ...(mark?.participants??[]),
      ...mentionIds(explicitSpeaker),...mentionIds(explicitAddressee),...mentionIds(frameNames),
    ]);
    const turn:DialogueTurn={
      id:scope.id, dialogue:mark?.id??'', index:0, scope:scope.id, depth:scope.depth,
      start:scope.start,end:scope.end,participants,
      speaker:[],addressee:[],evidenceSpans:[],nestedScopes:[],
      continuation:continuation||markContinuation, startsDialogue:false,
    };
    const seed:Seed={turn,scope,frame,explicitSpeaker,explicitAddressee,
      cueSpeakerIds:[...new Set(cueSpeakerIds)],cueAddresseeIds:[...new Set(cueAddresseeIds)],
      markSpeakerIds:[...new Set(markSpeakerIds)],markAddresseeIds:[...new Set(markAddresseeIds)],
      frameSpeakers,frameAddressees,frameNames,
      asks,answers,says,reported,continuation:continuation||markContinuation,
      speakerEvidence,addresseeEvidence};
    seeds.set(scope.id,seed);
    ordered.push(seed);
  }

  for(const mark of doc.turnMarks) {
    const host=quoteScopes.find(scope=>includes(mark,scope));
    if(!host) issues.push({code:'turn-mark-unmatched',start:mark.start,end:mark.end});
  }

  // 对话归组：显式对话区间优先；否则嵌套引语并入其外层对话，
  // 同一段落、同一顶层对话下的连续轮次（含内层转述）自动成组。
  const rootParentOf=(scope:ParsedScope):string=>{
    let current=scope;
    while(current.depth>1) current=byId.get(current.parent!)!;
    return current.parent!;
  };
  const dialogueIdOf=(seed:Seed):string=>{
    const explicit=dialogueAt(seed.scope)?.id;
    if(explicit) return explicit;
    return 'auto-'+seed.scope.passage+'-'+rootParentOf(seed.scope);
  };
  const groups=new Map<string,Seed[]>();
  ordered.forEach(seed=>{
    const id=dialogueIdOf(seed);
    seed.turn.dialogue=id;
    const list=groups.get(id)??[];
    list.push(seed);
    groups.set(id,list);
  });

  const descendants=(scopeId:string):string[]=>{
    const out:string[]=[];
    const walk=(id:string)=>{
      for(const child of childrenOf.get(id)??[]) {out.push(child.id);walk(child.id);}
    };
    walk(scopeId);
    return out;
  };

  for(const [dialogueId,members] of groups) {
    members.forEach((seed,index)=>seed.turn.index=index);
    if(members[0]) members[0].turn.startsDialogue=true;
    const pool=uniqueIds(members.flatMap(s=>s.turn.participants));

    const prevSibling=(seed:Seed):Seed|undefined=>{
      const siblings=(childrenOf.get(seed.scope.parent!)??[])
        .map(s=>seeds.get(s.id))
        .filter((s):s is Seed=>s!==undefined&&s.turn.dialogue===seed.turn.dialogue);
      const idx=siblings.indexOf(seed);
      return idx>0?siblings[idx-1]:undefined;
    };

    for(const seed of members) {
      const t=seed.turn;
      t.nestedScopes=descendants(seed.scope.id);
      t.evidenceSpans=[...seed.speakerEvidence,...seed.addresseeEvidence,
        ...seed.frame.map(c=>({start:c.start,end:c.end}))];

      // 互不相容的“权威”说话关系（文稿 cue 或同一轮多个唯一指定）就地标歧，不改写其他轮次。
      const authoritativeSpeaker=[...new Set([...seed.cueSpeakerIds,...seed.markSpeakerIds])];
      const authoritativeAddressee=[...new Set([...seed.cueAddresseeIds,...seed.markAddresseeIds])];
      const hardSpeaker=authoritativeSpeaker;
      const hardAddressee=authoritativeAddressee;
      if(hardSpeaker.length>1) {
        for(const mention of seed.explicitSpeaker)
          issues.push({code:'incompatible-speaker',start:mention.start,end:mention.end||mention.start+1});
      }
      if(hardAddressee.length>1) {
        for(const mention of seed.explicitAddressee)
          issues.push({code:'incompatible-addressee',start:mention.start,end:mention.end||mention.start+1});
      }
      // 文稿 cue 是权威 resolved 证据。
      for(const mention of seed.explicitSpeaker.filter(m=>m.person&&seed.cueSpeakerIds.includes(m.person)))
        t.speaker=mergeAttribution(t.speaker,fromMention(mention,'explicit-cue',
          {start:mention.start,end:mention.end||mention.start+1}));
      for(const id of seed.cueSpeakerIds)
        t.speaker=mergeAttribution(t.speaker,[synthetic(id,'resolved','explicit-cue',
          {start:seed.scope.start-1,end:seed.scope.start})]);
      for(const id of seed.cueAddresseeIds)
        t.addressee=mergeAttribution(t.addressee,[synthetic(id,'resolved','explicit-cue',
          {start:seed.scope.start-1,end:seed.scope.start})]);
      // 编辑轮次标记：唯一即 resolved，多个则都降为 possible 候选，互斥时另行标注。
      const markSpeakerCertainty:Certainty=seed.markSpeakerIds.length>1?'possible':'resolved';
      for(const id of seed.markSpeakerIds)
        t.speaker=mergeAttribution(t.speaker,[synthetic(id,markSpeakerCertainty,'explicit-turn-mark',
          {start:seed.scope.start-1,end:seed.scope.start})]);
      const markAddresseeCertainty:Certainty=seed.markAddresseeIds.length>1?'possible':'resolved';
      for(const id of seed.markAddresseeIds)
        t.addressee=mergeAttribution(t.addressee,[synthetic(id,markAddresseeCertainty,'explicit-turn-mark',
          {start:seed.scope.start-1,end:seed.scope.start})]);
      for(const mention of seed.explicitAddressee.filter(m=>m.person&&seed.cueAddresseeIds.includes(m.person)))
        t.addressee=mergeAttribution(t.addressee,fromMention(mention,'explicit-cue',
          {start:mention.start,end:mention.end||mention.start+1}));
      // 框架中的人名只有在“曰/问/答”等现场言语标记下才算说话证据，裸引语不臆测。
      const spokenFrame=(seed.says||seed.asks||seed.answers)&&hardSpeaker.length<=1;
      if(spokenFrame) for(const name of seed.frameSpeakers) {
        t.speaker=mergeAttribution(t.speaker,fromMention(name,'frame-alias',{start:name.start,end:name.end}));
      }
      if(seed.asks||seed.says) for(const name of seed.frameAddressees) {
        t.addressee=mergeAttribution(t.addressee,fromMention(name,'frame-alias',{start:name.start,end:name.end}));
      }

      const prev=prevSibling(seed);
      const prevSpeaker=prev?attribute(prev.turn.speaker):null;
      const prevAddressee=prev?attribute(prev.turn.addressee):null;

      if(seed.answers&&prevAddressee?.person&&!hardSpeaker.length) {
        t.speaker=mergeAttribution(t.speaker,[synthetic(prevAddressee.person,
          prevAddressee.status==='resolved'?'resolved':'possible','sequence:answer',
          {start:seed.frame[0]?.start??seed.scope.start,end:seed.frame[0]?.end??seed.scope.start+1})]);
      }
      // 框架已点明受话人时，不得再用上一轮说话人覆盖。
      if(seed.asks&&prevSpeaker?.person&&!hardAddressee.length&&!t.addressee.length) {
        t.addressee=mergeAttribution(t.addressee,[synthetic(prevSpeaker.person,
          prevSpeaker.status==='resolved'?'resolved':'possible','sequence:question',
          {start:seed.frame[0]?.start??seed.scope.start,end:seed.frame[0]?.end??seed.scope.start+1})]);
      }
      if(seed.continuation&&prev&&!hardSpeaker.length) {
        // “又曰/续说”默认同一人连说；上一轮若已互斥，则把其各候选降为“可能”，
        // 既保留接续关系，又不把冲突事实改写成某一位。
        const predecessor=prev.turn.speaker.length?prev.turn.speaker
          :[synthetic(prevSpeaker?.person??'','possible','sequence:continuation',
            {start:seed.scope.start,end:seed.scope.start+1})].filter(e=>e.person);
        const conflicted=new Set(predecessor.map(e=>e.person)).size>1;
        for(const entry of predecessor) {
          t.speaker=mergeAttribution(t.speaker,[synthetic(entry.person,
            conflicted||entry.certainty==='possible'?'possible':'resolved','sequence:continuation',
            {start:seed.frame[0]?.start??seed.scope.start,end:seed.frame[0]?.end??seed.scope.start+1})]);
        }
      }
      // 无现场依据时不按奇偶硬分；仅在两人对话且前一轮说话人确知时给出“可能”候选。
      if(!t.speaker.length&&!seed.reported&&prevSpeaker?.person&&pool.length===2) {
        const other=pool.find(p=>p!==prevSpeaker.person);
        if(other) t.speaker=mergeAttribution(t.speaker,[synthetic(other,'possible','sequence:alternation',
          {start:seed.scope.start,end:seed.scope.start+1})]);
      }
      if(!t.speaker.length&&spokenFrame) {
        for(const name of seed.frameSpeakers)
          t.speaker=mergeAttribution(t.speaker,fromMention(name,'frame-alias',{start:name.start,end:name.end}));
      }
      if(seed.asks&&!t.addressee.length) {
        for(const name of seed.frameAddressees)
          t.addressee=mergeAttribution(t.addressee,fromMention(name,'frame-alias',{start:name.start,end:name.end}));
      }
      // 解出的说话/受话人回填本论候选人物。
      t.participants=uniqueIds([
        ...t.participants,
        ...t.speaker.map(e=>e.person),...t.addressee.map(e=>e.person),
      ]);
    }
    // 内层转述轮的人物并入外层对话候选池（含跨组嵌套）。
    const nestedParticipants=members.flatMap(seed=>descendants(seed.scope.id)
      .flatMap(id=>seeds.get(id)?.turn.participants??[]));
    const fullPool=uniqueIds([...members.flatMap(s=>s.turn.participants),...nestedParticipants]);
    for(const seed of members) seed.turn.participants=uniqueIds([...seed.turn.participants,...fullPool]);
  }

  const turns=ordered.map(s=>s.turn);
  const byScope=new Map(turns.map(t=>[t.scope,t]));
  const speakerOf=new Map<string,Mention>();
  const addresseeOf=new Map<string,Mention>();
  for(const seed of ordered) {
    const speaker=attribute(seed.turn.speaker);
    const addressee=attribute(seed.turn.addressee);
    if(speaker) speakerOf.set(seed.scope.id,speaker);
    if(addressee) addresseeOf.set(seed.scope.id,addressee);
  }

  const dialogues:Dialogue[]=[...groups.entries()].map(([id,members])=>{
    const mark=doc.dialogues.find(d=>d.id===id);
    const start=mark?.start??members[0].scope.start;
    const end=mark?.end??members.at(-1)!.scope.end;
    return {id,start,end,explicit:Boolean(mark),
      participants:uniqueIds(members.flatMap(m=>m.turn.participants)),
      turns:members.map(m=>m.turn.id)};
  }).sort((a,b)=>a.start-b.start||compareText(a.id,b.id));

  return {dialogues,turns,byScope,speakerOf,addresseeOf};
}
