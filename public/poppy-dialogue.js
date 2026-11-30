// Each effect uses the existing, permission-checked Poppy API in the caller.
export function blankDraft() {
  return { step:'idle', problem:'', propertyCode:'', name:'', note:'', question:'' };
}

function codeMentions(text) {
  const spoken = text.toUpperCase().replace(/\b(ZERO|ONE|TWO|THREE|FOUR|FIVE|SIX|SEVEN|EIGHT|NINE)\b/g,
    digit => String('ZERO ONE TWO THREE FOUR FIVE SIX SEVEN EIGHT NINE'.split(' ').indexOf(digit)));
  const found = [];
  for (const m of spoken.matchAll(/\b([A-Z]{2,5}|[A-Z](?:[ .]+[A-Z]){1,4})(?:\s*[-–]\s*|\s*)(\d(?:\s*\d){1,5})\b/g)) {
    if (!/^(room|unit|floor|code|at|in|on)$/i.test(m[1])) found.push(m[1].replace(/[ .]/g,'')+'-'+m[2].replace(/\s/g,''));
  }
  return [...new Set(found)];
}
export function propertyCode(text) { return codeMentions(text)[0] || ''; }

const lessonIntents = new Map([['check my case','status'],['message the worker','message'],['report a problem','clarify'],['help','help']]);
export function learnedIntent(lessons, text) {
  const key = text.trim().toLowerCase().replace(/[.!?]+$/,'');
  return lessons.find(item => item.phrase === key && [...lessonIntents.values()].includes(item.intent))?.intent;
}
export function teach(lessons, item) {
  return [...lessons.filter(old => old.phrase !== item.phrase),item].slice(-24);
}
const pause = /(?:^(?:yes[, ]+|actually[, ]+|please )?(?:wait|hold on)\b|\b(?:don['’]?t (?:send|submit|file)|do not (?:send|submit|file)|not yet)\b)/i;
function withoutAmbiguousLocation(text) {
  // Preserve the complaint and drop the disputed location from its description.
  const parts = text.split(/\s+(?:at|in|for)\s+(?=(?:property\s+)?[a-z]{2,5}\s*[-–]?\s*\d)/i);
  return parts.length > 1 ? description(parts[0]) : description(text).replace(/\b[a-z]{2,5}\s*[-–]\s*\d{2,6}\b/gi,'').replace(/\s+(?:or|and)\s*[.,!?]*$/i,'').trim();
}
function statedName(text) {
  const value = text.match(/\b(?:my name is|i['’]m|this is|name is|call me|ich heiße)\s+([\p{L}][\p{L}'’-]*(?:\s+[\p{L}][\p{L}'’-]*){0,3})(?=\s+(?:from|at|in|and|reporting|calling|hier|aus)\b|[,.!?]|$)/iu)?.[1];
  return value && !/^(?:calling|staying|having|checking|writing|here|currently|at|in|unable)\b/i.test(value) ? value : '';
}
function description(text) {
  return text.replace(/^(?:hi[,! ]*|hello[,! ]*)/i, '')
    .replace(/^(?:my name is|i['’]m|this is)\s+[^,]+,\s*/i, '')
    .replace(/[ ]{2,}/g, ' ').trim();
}
const confirmed = /^(?:yes(?: please)?|confirm(?:ed)?|send(?: it| the report| the message)?|go ahead|that's (?:right|correct)|submit)[.! ]*$/i;
const cancel = /^(?:no(?: thanks)?|cancel(?: it| the report)?|discard(?: it)?|never mind|nevermind|start over)[.! ]*$/i;

export function quickIntent(text) {
  if (/\b(?:tell|notify|message|let|inform|note for|pass .*to)\b.*\b(?:worker|technician|plumber|maintenance|electrician|cleaner)\b/i.test(text)) return 'message';
  if (/\b(?:status|update on|eta|progress|when (?:will|is).*(?:arriv|com)|heard back|track my|check my case|check if .* (?:coming|arriving|assigned)|how long until)\b/i.test(text)) return 'status';
  if (/^(?:hello|hi|hey|help|what can you do|thanks|thank you)[.!? ]*$/i.test(text)) return 'help';
  if (/^(?:help me|i have (?:a |an )?(?:problem|issue)|something(?: is|'s) (?:wrong|broken)|it (?:broke|doesn.t work))[.!? ]*$/i.test(text)) return 'clarify';
  return '';
}
export function advance(draft, text, { intent, hasCase=false, question='' }={}) {
  const said = text.trim();
  const next = {...draft};
  function result(reply,effect=null) { return {draft:next,reply,effect}; }
  function reset(reply) { return {draft:blankDraft(),reply,effect:null}; }
  function review() {
    if (!next.problem) { next.step='detail'; return result('What happened, and where in the property did you notice it?'); }
    if (!next.propertyCode) { next.step='code'; return result('Which property is this at? You can say or type the property code, like BER-204.'); }
    if (!next.name) { next.step='name'; return result('What name should the office put on this report?'); }
    next.step='confirmReport';
    return result('I have “'+next.problem+'” for '+next.propertyCode+', under '+next.name+'. Shall I send the report to the office?');
  }
  if (cancel.test(said) || /^(?:actually[, ]+|please )cancel(?: it| the report)?[.! ]*$/i.test(said)) return reset('I discarded the draft.');
  if (/\b(?:smell(?:s)? (?:of )?gas|gas leak|building is on fire|smoke coming from|someone is trapped)\b/i.test(said)) {
    if (next.step === 'idle') { next.problem = said.slice(0,1200); next.propertyCode=propertyCode(said); next.step='detail'; }
    return result('If anyone is in immediate danger, move to safety and call local emergency services now. Poppy cannot dispatch emergency responders. Your draft is here when you are safe.');
  }
  if (pause.test(said)) return result('I’ve paused. Nothing was sent. You can correct the draft or ask me to read it back.');
  if (/^(?:what (?:did i (?:say|tell you)|do you remember)|read (?:it|that|my draft) back|repeat my (?:draft|report))[?!. ]*$/i.test(said))
    return result([next.problem,next.propertyCode,next.name,next.note].filter(Boolean).join(' · ') || 'There is no draft in this chat.');
  if (next.step === 'confirmLesson') {
    if (confirmed.test(said)) return {draft:blankDraft(),reply:'I’ll remember that phrase in this tab.',lesson:next.lesson};
    return reset('I left that phrase out of memory.');
  }
  if (next.step === 'idle' && /^when i say\b/i.test(said)) {
    const parts = said.match(/^when i say\s+["“']?([\p{L}][\p{L} -]{1,47}?)["”']?\s*[,;]?\s+i mean\s+["“']?([\p{L} ]+)["”']?[.!? ]*$/iu);
    const intent = parts && lessonIntents.get(parts[2].trim().toLowerCase());
    if (!intent) return result('I can learn a shortcut for “check my case”, “message the worker”, “report a problem”, or “help”.');
    next.step='confirmLesson'; next.lesson={phrase:parts[1].trim().toLowerCase(),intent};
    return result('Remember “'+next.lesson.phrase+'” as “'+parts[2].trim()+'” for this tab?');
  }
  if (next.step === 'confirmReport' && confirmed.test(said)) return result('', 'create');
  if (next.step === 'confirmNote' && confirmed.test(said)) return result('', 'sendNote');
  if (next.step === 'note') {
    next.note=said.slice(0,1000);
    next.step='confirmNote';
    return result('Your message is “'+next.note+'”. Shall I send it to the team on your case?');
  }
  if (next.step === 'confirmNote') {
    next.step='note';
    return result('What would you like the message to say instead? You can also say cancel.');
  }
  const codes=codeMentions(said);
  const correctionMarker=said.split(/\b(?:sorry|i meant|i mean|actually|correction)\b/i);
  const correctedCodes=correctionMarker.length>1 ? codeMentions(correctionMarker.at(-1)) : [];
  if (codes.length>1 && correctedCodes.length!==1) {
    if (!next.problem) next.problem=withoutAmbiguousLocation(said).slice(0,1200);
    next.name ||= statedName(said);
    next.step='code'; next.propertyCode='';
    return result('I heard '+codes.join(' and ')+'. Which single property should I use?');
  }
  const code=correctedCodes[0] || codes[0];
  const problemText = correctionMarker.length > 1 && correctedCodes.length === 1 && codes.length > 1
    ? correctionMarker[0].replace(/\s+(?:at|in)\s+[^,;]+[,; ]*$/i,'').trim()
    : said;
  if (code) next.propertyCode=code;
  const suppliedName = statedName(said);
  if (suppliedName && (!next.name || next.step === 'code')) next.name = suppliedName;
  if (next.step === 'idle' && suppliedName && /^(?:my name is|call me|this is|i['’]m)\s+/i.test(said) &&
      said.replace(/^(?:my name is|call me|this is|i['’]m)\s+/i,'').replace(/[,.!? ]+$/,'') === suppliedName) return review();
  if (next.step === 'name') {
    const name=said.replace(/^(?:my name is|i am|i’m|i'm|call me)\s+/i,'').replace(/[.!?]+$/,'').trim();
    if (!/^[\p{L}][\p{L} .’'-]{0,79}$/u.test(name) || name.split(/\s+/).length>5 || /^(?:yes|no|sorry|okay|i don.t know|what|why|who|how|send|cancel|hmm|uh)\b/i.test(name) || code) return result('What name should I use for this report?');
    next.name=name;
    return review();
  }
  if (next.step==='code') return review();
  if (next.step==='confirmReport') {
    const detail = said.match(/^(?:actually[, ]+|correction[, :] +|i meant\s+)(.+)/i);
    if (detail && !code && !statedName(said) && /\b(?:sink|tap|door|light|heater|shower|ceiling|leak|broken|radiator|lock|window|drain)\b/i.test(detail[1])) {
      next.problem=detail[1].slice(0,1200); return review();
    }
    if (code) return review();
    const correction=said.match(/^(?:my name is|change (?:the |my )?name to)\s+(.+)/i);
    if(correction) { next.name=correction[1].slice(0,100); return review(); }
    if (/^(?:edit|change|correct)/i.test(said)) { next.step='replace'; return result('Tell me the corrected description. I’ll read it back before sending.'); }
    return result('Say “send it” to file the report, “edit” to change the description, or “cancel”.');
  }
  if(next.step==='detail' || next.step==='replace') {
    next.problem=(next.step==='detail' && next.problem ? next.problem+' '+said : said).slice(0,1200);
    return review();
  }
  switch (intent || quickIntent(said) || 'report') {
    case 'cancel': return reset('I discarded the draft.');
    case 'help': return result('I can report a property problem, check a case, or pass a message to the worker. You can also teach me a shortcut: “When I say repair news, I mean check my case.”');
    case 'status': return result('',hasCase?'lookup':'identify');
    case 'message': {
      if(!hasCase) return result('', 'identifyNote');
      const content=said.match(/(?:worker|technician|plumber|maintenance|electrician|cleaner|tell them|let them|ask them)\s*(?:know|that|to say|a message)?\s*[:,]?\s+(.+)/i)?.[1]?.trim();
      if (!content || /^(please|a message|a note)[.!?]*$/i.test(content)) {
        next.step='note'; return result('What would you like the worker to know?');
      }
      next.note=content.slice(0,1000); next.step='confirmNote';
      return result('I’ll pass on “'+next.note+'”. Shall I send it?');
    }
    case 'clarify':
      next.step='detail';
      next.question=question || 'Where in the property is the problem, and what did you notice?';
      return result(next.question);
    default: next.problem=description(problemText).slice(0,1200); return review();
  }
}
