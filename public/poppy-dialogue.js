// Each effect uses the existing, permission-checked Poppy API in the caller.
export function blankDraft() {
  return { step:'idle', problem:'', propertyCode:'', name:'', note:'', question:'' };
}

export function propertyCode(text) {
  const spoken = text.toUpperCase().replace(/\b(ZERO|ONE|TWO|THREE|FOUR|FIVE|SIX|SEVEN|EIGHT|NINE)\b/g,
    digit => String('ZERO ONE TWO THREE FOUR FIVE SIX SEVEN EIGHT NINE'.split(' ').indexOf(digit)));
  const match = spoken.match(/\b([A-Z]{2,5}|[A-Z](?:[ .]+[A-Z]){1,4})(?:\s*[-–]\s*|\s*)(\d(?:\s*\d){1,5})\b/);
  if (!match || /^(room|unit|floor|code|at|in|on)$/i.test(match[1])) return '';
  return match[1].replace(/[ .]/g,'')+'-'+match[2].replace(/\s/g,'');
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
  if (cancel.test(said)) return reset('I discarded the draft.');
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
  const code=propertyCode(said);
  if (code) next.propertyCode=code;
  const suppliedName = statedName(said);
  if (suppliedName && (!next.name || next.step === 'code')) next.name = suppliedName;
  if (next.step === 'name') {
    const name=said.replace(/^(?:my name is|i am|i’m|i'm|call me)\s+/i,'').replace(/[.!?]+$/,'').trim();
    if (!name || name.length>100 || code) return result('What name should I use for this report?');
    next.name=name;
    return review();
  }
  if (next.step==='code') return review();
  if (next.step==='confirmReport') {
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
    case 'help': return result('I can report a property problem, check a case, or pass a message to the worker. What would you like me to take care of?');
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
    default: next.problem=description(said).slice(0,1200); return review();
  }
}
