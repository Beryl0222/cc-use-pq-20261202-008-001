import test from 'node:test';
import assert from 'node:assert/strict';
import { analyse } from '../src/analysis.js';
import { document } from '../src/input.js';
import { conflicts,digest,formEvidence } from '../src/evidence.js';
import { Search } from '../src/search.js';
import { packet,verifyPacket } from '../src/packets.js';
import type { Document,Registry } from '../src/model.js';
import {
  catalog,dialogueMaterial,dialogueRaw,dialogueRegistry,era,segment,source,
} from './support.js';

const parse=(doc:Document,reg:Registry)=>analyse(document(doc,reg),reg);

test('multi-party dialogue resolves speakers and addressees without parity guessing',()=>{
  const fixture=dialogueMaterial();
  const result=parse(fixture.doc,fixture.registryInput);
  assert.deepEqual(result.issues,[]);
  assert.equal(result.dialogues.length,1);
  const dialogue=result.dialogues[0];
  assert.equal(dialogue.id,'D1');
  assert.equal(dialogue.explicit,true);
  assert.deepEqual(dialogue.participants,['AncientXu','Fei','Lin','Zhou']);
  assert.equal(result.turns.length,6);

  const resolved=(t:(typeof result.turns)[number],role:'speaker'|'addressee')=>
    role==='speaker'
      ? t.speaker.filter(e=>e.certainty==='resolved').map(e=>e.person).sort()
      : t.addressee.filter(e=>e.certainty==='resolved').map(e=>e.person).sort();

  // 第一轮：框架“徐澄问沈斐”点明说话与受话双方。
  assert.deepEqual(resolved(result.turns[0],'speaker'),['AncientXu']);
  assert.deepEqual(resolved(result.turns[0],'addressee'),['Fei']);
  assert.equal(result.turns[0].startsDialogue,true);
  // 答轮：受话人回答上一轮提问者，不按奇偶硬分。
  assert.deepEqual(resolved(result.turns[1],'speaker'),['Fei']);
  // “又曰”是同一人连续说，而不是轮到另一方。
  assert.equal(result.turns[2].continuation,true);
  assert.deepEqual(resolved(result.turns[2],'speaker'),['Fei']);
  assert.ok(result.turns[2].speaker.some(e=>e.basis==='sequence:continuation'));
  // 内层转述：林愿引述周默旧语，受话人不被当作外层馆员。
  assert.deepEqual(resolved(result.turns[3],'speaker'),['Lin']);
  assert.deepEqual(resolved(result.turns[4],'speaker'),['Zhou']);
  assert.deepEqual(result.turns[3].nestedScopes,[result.turns[4].scope]);
  // 转述结束，上一层双方接续说话，受话人仍是沈斐。
  assert.deepEqual(resolved(result.turns[5],'speaker'),['AncientXu']);
  assert.deepEqual(resolved(result.turns[5],'addressee'),['Fei']);
});

test('first and second person pronouns bind to the turn speaker and addressee',()=>{
  const fixture=dialogueMaterial();
  const result=parse(fixture.doc,fixture.registryInput);
  const register=result.statements.find(s=>s.evidence.includes('尔登记'))!;
  assert.equal(register.subject?.person,'Fei');      // “尔”指受话人沈斐
  assert.equal(register.addressee?.person,'Fei');
  const restore=result.statements.find(s=>s.evidence.includes('吾修复'))!;
  assert.equal(restore.subject?.person,'Fei');        // “吾”指说话人沈斐
  const depart=result.statements.find(s=>s.evidence.includes('我远行'))!;
  assert.equal(depart.subject?.person,'Zhou');        // 转述内层“我”指周默
  const leave=result.statements.find(s=>s.evidence.includes('汝离馆'))!;
  assert.equal(leave.subject?.person,'Fei');          // “汝”指受话人沈斐
  assert.equal(leave.addressee?.person,'Fei');
});

test('ambiguous turns keep all viable candidates and cite the enabling source spans',()=>{
  const reg=catalog();
  // 无任何现场言语标记的两个连续裸引语：只能给“可能”，不能按奇偶定死。
  const raw='甲人乙人在馆。“修复古函。”“登记旧册。”';
  const a=segment(raw,'修复古函。'),b=segment(raw,'登记旧册。');
  const doc=source('Bare',raw,{anchor:era,cues:[
    {...a,world:'documented',anchor:era},{...b,world:'documented',anchor:era}]});
  const result=parse(doc,reg);
  const turns=result.turns;
  assert.equal(turns.length,2);
  assert.ok(turns.every(t=>t.speaker.every(e=>e.certainty==='possible')||t.speaker.length===0));
  // 有现场依据的同连说：明确 resolved，不降级为轮次猜测。
  const fixture=dialogueMaterial();
  const withMark=structuredClone(fixture.doc);
  withMark.turnMarks=[{id:'M1',start:fixture.spans.t3.start,end:fixture.spans.t3.end,
    dialogue:'D1',continuation:true}];
  const marked=parse(withMark,fixture.registryInput);
  const continued=marked.turns.find(t=>t.start===fixture.spans.t3.start)!;
  assert.equal(continued.continuation,true);
  assert.deepEqual(continued.speaker.filter(e=>e.certainty==='resolved').map(e=>e.person),['Fei']);
});

test('turn marks can nominate candidates, speaker/addressee relations and a new dialogue start',()=>{
  const fixture=dialogueMaterial();
  const reg=fixture.registryInput;
  const doc=structuredClone(fixture.doc);
  // 第一段对话在最后一问之前结束，最后一问另起新对话。
  doc.dialogues=[{id:'D1',start:fixture.dialogueStart,end:fixture.spans.outerLin.end,
    participants:['AncientXu','Fei','Lin','Zhou']},
    {id:'D2',start:fixture.spans.t5.start,end:fixture.spans.t5.end,participants:['AncientXu','Fei']}];
  doc.turnMarks=[
    {id:'TM1',start:fixture.spans.t1.start,end:fixture.spans.t1.end,dialogue:'D1',
      speaker:'AncientXu',addressee:'Fei'},
    {id:'TM2',start:fixture.spans.t5.start,end:fixture.spans.t5.end,dialogue:'D2',
      speaker:'AncientXu',addressee:'Fei'},
  ];
  const result=parse(doc,reg);
  const ids=result.dialogues.map(d=>d.id).sort();
  assert.deepEqual(ids,['D1','D2']);
  const second=result.dialogues.find(d=>d.id==='D2')!;
  assert.equal(second.turns.length,1);
  // 新对话从该轮重新计数。
  assert.equal(result.turns.find(t=>t.dialogue==='D2')!.index,0);
  assert.equal(result.turns.find(t=>t.dialogue==='D2')!.startsDialogue,true);
});

test('incompatible explicit speaker relations are flagged locally and do not rewrite other turns',()=>{
  const fixture=dialogueMaterial();
  const reg=fixture.registryInput;
  const doc=structuredClone(fixture.doc);
  // 同一轮给出两个互不相容的明确说话人，标记放在不重叠的子区间。
  doc.turnMarks=[
    {id:'X1',start:fixture.spans.t2.start,end:fixture.spans.t2.start+2,dialogue:'D1',speaker:'AncientXu'},
    {id:'X2',start:fixture.spans.t2.start+2,end:fixture.spans.t2.end,dialogue:'D1',speaker:'Lin'},
  ];
  const result=parse(doc,reg);
  assert.ok(result.issues.some(i=>i.code==='incompatible-speaker'));
  // 冲突只在该轮就地标注：两个互斥说话人都保留为“可能”，框架推断的沈斐被抑制。
  const t2=result.turns.find(t=>t.start===fixture.spans.t2.start)!;
  const explicit=t2.speaker.filter(e=>e.basis.startsWith('explicit')).map(e=>e.person).sort();
  assert.deepEqual(explicit,['AncientXu','Lin']);
  assert.ok(t2.speaker.every(e=>e.certainty==='possible'));
  assert.ok(!t2.speaker.some(e=>e.person==='Fei'));
  // 紧邻的连说轮不被改写成某一位，而是把上一轮的两个候选都降为“可能”。
  const t3=result.turns.find(t=>t.start===fixture.spans.t3.start)!;
  assert.deepEqual(t3.speaker.map(e=>e.person).sort(),['AncientXu','Lin']);
  assert.ok(t3.speaker.every(e=>e.certainty==='possible'));
  // 无冲突的另一份材料里，各轮已核事实保持原样，不被这条冲突整体改写。
  const clean=parse(fixture.doc,reg);
  const t1=clean.turns.find(t=>t.start===fixture.spans.t1.start)!;
  const cleanT3=clean.turns.find(t=>t.start===fixture.spans.t3.start)!;
  assert.deepEqual(t1.speaker.filter(e=>e.certainty==='resolved').map(e=>e.person),['AncientXu']);
  assert.deepEqual(cleanT3.speaker.filter(e=>e.certainty==='resolved').map(e=>e.person),['Fei']);
});

test('modern visitor lines never enter historical counter-evidence',()=>{
  const fixture=dialogueMaterial();
  const reg=fixture.registryInput;
  const result=parse(fixture.doc,reg);
  const modern=result.statements.filter(s=>s.voice==='visitor'||s.voice==='tradition');
  assert.equal(modern.length,1); // 仅最内层周默“远行”一句产生断言，声音仍被压在访客框架内
  // 访客为古人配的台词即使贴了内层标签，也不得提升为历史声音，不能进入历史反证。
  const evidence=formEvidence(fixture.doc as Document,result,digest(reg));
  const historical=evidence.filter(e=>e.statement.voice==='narration'||e.statement.voice==='documented');
  assert.ok(historical.every(e=>e.statement.voice!=='visitor'&&e.statement.voice!=='tradition'));
  const zhou=evidence.find(e=>e.statement.evidence.includes('我远行'))!;
  assert.equal(zhou.statement.voice,'visitor');
  assert.equal(zhou.person,'Zhou');
  // 反证集合不会包含这条现代/传说声音。
  const report=conflicts(evidence);
  assert.ok(report.every(row=>!row.witnesses.some(w=>w.statement===zhou.statement.id)));
});

test('a single-turn review constrains neighbours without overwriting their sealed facts',()=>{
  const fixture=dialogueMaterial();
  const reg=fixture.registryInput;
  const doc=fixture.doc as Document;
  const result=parse(doc,reg);
  const target=result.statements.find(s=>s.evidence.includes('吾修复'))!;
  // 该轮说话人确知为沈斐；构造一条合法复核（先置为歧义以便 resolve 不适用，故用 accept 验证邻轮标记）。
  const evidence=formEvidence(doc,result,digest(reg));
  const row=evidence.find(e=>e.statement.id===target.id)!;
  assert.equal(row.person,'Fei');
  const review={id:'RV1',document:doc.id,revision:1,statement:target.id,basis:row.basis,
    action:'accept' as const,note:'确认沈斐答轮'};
  const reviewed=formEvidence(doc,result,digest(reg),[review]);
  const neighbours=reviewed.filter(e=>e.dialogue&&Math.abs(e.dialogue.index-row.dialogue!.index)<=1);
  assert.ok(neighbours.some(e=>e.dialogue!.derived===true));
  // 被复核轮本身不算“派生”。
  assert.equal(reviewed.find(e=>e.statement.id===target.id)!.dialogue!.derived,false);
});

test('search distinguishes resolved from merely possible speaker and addressee',()=>{
  const fixture=dialogueMaterial();
  const reg=fixture.registryInput;
  const doc=fixture.doc as Document;
  const result=parse(doc,reg);
  const evidence=formEvidence(doc,result,digest(reg));
  const search=new Search(evidence);
  // 沈斐作为确知说话人：答轮与“又曰”连说轮。
  const byFeiResolved=search.run({person:'Fei',certainty:'resolved'});
  assert.ok(byFeiResolved.total>=2);
  assert.ok(byFeiResolved.matches.every(m=>m.row.person==='Fei'&&m.row.personCertainty==='resolved'));
  // 徐澄作为确知说话人：两轮提问。
  const byXu=search.run({person:'AncientXu',certainty:'resolved'});
  assert.ok(byXu.total>=2);
  assert.ok(byXu.matches.every(m=>m.row.person==='AncientXu'));
  // 按受话人检索：沈斐作为确知受话人的两轮提问可被找到。
  const addressed=search.run({addressee:'Fei',certainty:'resolved'});
  assert.ok(addressed.total>=2);
  assert.ok(addressed.matches.every(m=>m.row.addressee==='Fei'));
  // “可能”检索只返回含该候选而非确知的轮次。
  const possibleFei=search.run({person:'Fei',certainty:'possible'});
  assert.ok(possibleFei.matches.every(m=>m.row.personCandidates.includes('Fei')));
});

test('packets carry prior turns and nested quotations for independent re-checking',()=>{
  const fixture=dialogueMaterial();
  const reg=fixture.registryInput;
  const doc=fixture.doc as Document;
  const result=parse(doc,reg);
  const evidence=formEvidence(doc,result,digest(reg));
  const nested=evidence.find(e=>e.statement.evidence.includes('我远行'))!;
  const part=packet(doc,result,nested,'Dlg',digest('x'));
  assert.ok(part.dialogue);
  assert.equal(part.dialogue!.nested.length,0); // 最内层自身无更深嵌套
  const outer=evidence.find(e=>e.statement.evidence.includes('吾收藏'))!;
  const outerPacket=packet(doc,result,outer,'Dlg',digest('x'));
  assert.ok(outerPacket.dialogue!.priorTurns.length>=1);
  assert.equal(verifyPacket(part).valid,true);
});

test('dialogue markers and turn markers are validated against the text and registry',()=>{
  const reg=dialogueRegistry();
  const bad=source('Bad',dialogueRaw,{anchor:era,dialogues:[
    {id:'D9',start:0,end:5,participants:['Ghost']}]});
  assert.throws(()=>document(bad,reg),
    (e:unknown)=>typeof e==='object'&&e!==null&&'code' in e&&e.code==='missing-person');
  const orphan=source('Orphan',dialogueRaw,{anchor:era,turnMarks:[
    {id:'O1',start:0,end:3,dialogue:'Nope'}]});
  assert.throws(()=>document(orphan,reg),
    (e:unknown)=>typeof e==='object'&&e!==null&&'code' in e&&e.code==='unknown-dialogue');
  const overlap=source('Overlap',dialogueRaw,{anchor:era,dialogues:[
    {id:'A',start:0,end:10,participants:['Fei']},
    {id:'B',start:5,end:12,participants:['Fei']}]});
  assert.throws(()=>document(overlap,reg),
    (e:unknown)=>typeof e==='object'&&e!==null&&'code' in e&&e.code==='overlapping-dialogue');
});
