import { spokenVisit, workerOutcome } from '../public/poppy-worker-turn.js';

const MINUTE = 60000;
const MAX_VISIT = 365 * 86400000;
const DEFAULT_ZONE = 'Europe/Berlin';
const VISIT = /\b(?:visit|attend|come|arrive|stop by|appointment|reschedule|tomorrow|today|monday|tuesday|wednesday|thursday|friday|saturday|sunday|morgen|heute|termin|uhr)\b/i;
const ACCEPTED = /\b(?:accept|i can|i.c?ll|on (?:my|the) way|taking it|übernehme|komme)\b/i;
const PARTS = /\b(?:waiting for|parts? on order|parts? delayed|on backorder|ersatzteil|warte auf)\b/i;
const NEGATIVE = /\b(?:not fixed|still (?:broken|leaking|not working)|not resolved|keeps (?:leaking|happening)|happened again|still (?:an issue|a problem)|weiterhin|noch nicht|immer noch)\b/i;

const formatters = new Map();
function civilParts(date, timezone) {
  let format = formatters.get(timezone);
  if (!format) formatters.set(timezone, format = new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone, year:'numeric', month:'numeric', day:'numeric', hour:'numeric', minute:'numeric', hourCycle:'h23'
  }));
  return Object.fromEntries(format.formatToParts(date).filter(part => part.type !== 'literal').map(part => [part.type, Number(part.value)]));
}

function inZone(parts, timezone) {
  const asUtc = ({year, month, day, hour, minute}) => Date.UTC(year, month - 1, day, hour, minute);
  const requested = asUtc(parts);
  let value = requested;
  for (let index = 0; index < 3; index++) value += requested - asUtc(civilParts(value, timezone));
  const actual = civilParts(value, timezone);
  if (Object.keys(parts).some(key => actual[key] !== parts[key])) return null;
  // Ask for clarification if the wall time is repeated during the autumn clock change.
  if ([-60, 60].some(offset => asUtc(civilParts(value + offset * MINUTE, timezone)) === requested)) return null;
  return value;
}

export function appointmentFromSpeech(text, now, timezone = DEFAULT_ZONE) {
  if (/\b(?:not|can't|cannot|won't|instead of|maybe|possibly|probably|tentative|vielleicht|eventuell)\b/i.test(text)) return null;
  const explicit = text.match(/\b(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?(?:\s*(Z|[+-]\d{2}:?\d{2}))?/i);
  let time;
  if (explicit) {
    const [,year,month,day,hour,minute,seconds,offset] = explicit;
    time = offset ? Date.parse(year+'-'+month+'-'+day+'T'+hour+':'+minute+':'+(seconds || '00')+offset.toUpperCase()) :
      inZone({ year:+year, month:+month, day:+day, hour:+hour, minute:+minute }, timezone);
  } else {
    const current = civilParts(now, timezone);
    const wallClock = new Date(current.year, current.month - 1, current.day, current.hour, current.minute);
    const visit = spokenVisit(text, wallClock);
    if (!visit) return null;
    time = inZone({ year:visit.getFullYear(), month:visit.getMonth()+1, day:visit.getDate(), hour:visit.getHours(), minute:visit.getMinutes() }, timezone);
  }
  return Number.isFinite(time) && time > now && time < now + MAX_VISIT ? time : null;
}

export function assessWorkerFeedback(input, { now = Date.now(), timezone = DEFAULT_ZONE, appointmentAt, purpose = 'dispatch', scheduled = false, priorQuestion = '' } = {}) {
  const note = String(input || '').trim().slice(0, 1000);
  const outcome = workerOutcome(note);
  const parts = PARTS.test(note) || priorQuestion.startsWith('When can I check back about the part?');
  const timeInReply = appointmentAt || appointmentFromSpeech(note, now, timezone);
  const appointment = parts ? null : timeInReply;
  const done = outcome === 'resolved' && !NEGATIVE.test(note);
  const declined = outcome === 'unavailable' && !appointment && !/\b(?:but|instead|reschedul\w*)\b/i.test(note);
  let question = '';
  if (!done && !declined && !appointment) {
    if (parts) question = priorQuestion || timeInReply ? '' : 'When can I check back about the part? If you do not know yet, say so.';
    else if (VISIT.test(note) || (!scheduled && purpose === 'dispatch' && ACCEPTED.test(note))) question = 'What date and time can you attend? Please include the hour and say morning or afternoon.';
    else if (!outcome && !ACCEPTED.test(note)) question = 'Is the issue fully fixed, still in progress, or are you unable to take it?';
  }
  const checkBack = parts ? timeInReply : null;
  return { note, done, declined, appointment:checkBack ? null : appointment, question, parts, checkBack };
}
