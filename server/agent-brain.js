import { spokenVisit, workerOutcome } from '../public/poppy-worker-turn.js';

const MINUTE = 60000;
const MAX_VISIT = 365 * 86400000;
const DEFAULT_ZONE = 'Europe/Berlin';
const VISIT = /\b(?:visit|attend|come|arrive|stop by|appointment|reschedule|tomorrow|today|monday|tuesday|wednesday|thursday|friday|saturday|sunday|morgen|heute|termin|uhr)\b/i;
const ACCEPTED = /\b(?:accept|i can|i.c?ll|on (?:my|the) way|taking it|übernehme|komme)\b/i;
const CALLBACK = /\b(?:call (?:me|us) back|call back|check (?:in|back)|follow[ -]up|ruf(?:e|en)? (?:mich |uns )?(?:später an|zurück))\b/i;
const CALLBACK_QUESTION = 'When should I call you back? You can give me a time or say how many minutes from now.';
const PARTS_QUESTION = 'When can I check back about the part? If you do not know yet, say so.';
const REPAIR_QUESTION = 'Can you confirm the reported problem is fully fixed and the repair has been tested?';
const CONFIRM = /^(?:yes|yes[, ]+(?:it is|i (?:can )?confirm|that.s correct)|i confirm|ja|bestätigt)[.! ]*$/i;
const PARTS = /\b(?:waiting for|parts? on order|parts? delayed|on backorder|ersatzteil|warte auf)\b/i;
const INCOMPLETE = /\b(?:temporary (?:fix|repair|patch)|workaround|awaiting (?:a |the )?(?:part|test|approval)|(?:need(?:s)?|remains?) to (?:be )?(?:test|verify|monitor)|untested|(?:test|repair) (?:failed|pending)|provisorisch|übergangslösung|ungetestet)\b/i;
const NEGATIVE = /\b(?:not fixed|still (?:broken|leaking|not working)|not resolved|keeps (?:leaking|happening)|happened again|(?:but|however)\b.{0,100}\b(?:broke|leaks?|failed|fails|stopped|returned)|still (?:an issue|a problem)|weiterhin|noch nicht|immer noch)\b/i;

const DURATIONS = { one:1, two:2, three:3, four:4, five:5, six:6, seven:7, eight:8, nine:9, ten:10,
  eleven:11, twelve:12, thirteen:13, fourteen:14, fifteen:15, sixteen:16, seventeen:17, eighteen:18, nineteen:19,
  twenty:20, thirty:30, forty:40, fifty:50, sixty:60, eine:1, einer:1, zwei:2, drei:3, vier:4, fünf:5, zehn:10 };
const UNCERTAIN_TIME = /\b(?:not|can't|cannot|won't|instead of|maybe|possibly|probably|tentative|vielleicht|eventuell)\b/i;

function relativeCallback(text, now) {
  const duration = /\b(?:in|after)\s+(\d{1,3}|[\p{L}]+)\s+(minutes?|hours?|minuten?|stunden?)\b/iu.exec(text);
  if (!duration || /(?:\bor\b|\boder\b|\d\s*[-–]\s*\d|\b(?:and|und)\s+\w+\s+(?:minutes?|hours?|minuten?|stunden?)\b)/i.test(text) || UNCERTAIN_TIME.test(text)) return null;
  const amount = Number(duration[1]) || DURATIONS[duration[1].toLowerCase()];
  const minutes = amount * (/^(?:h|st)/i.test(duration[2]) ? 60 : 1);
  return minutes > 0 && minutes <= 7 * 24 * 60 ? now + minutes * MINUTE : null;
}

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
  if (UNCERTAIN_TIME.test(text) || /\b(?:or|oder)\b/i.test(text)) return null;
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

export function assessWorkerFeedback(input, { now = Date.now(), timezone = DEFAULT_ZONE, appointmentAt, purpose = 'dispatch', scheduled = false, priorQuestion = '', interpretation } = {}) {
  const note = String(input || '').trim().slice(0, 1000);
  const outcome = workerOutcome(note);
  const parts = PARTS.test(note) || priorQuestion === PARTS_QUESTION;
  const callback = !appointmentAt && (CALLBACK.test(note) || priorQuestion === CALLBACK_QUESTION || interpretation === 'callback');
  const timeInReply = appointmentAt || appointmentFromSpeech(note, now, timezone);
  const checkBack = (parts || callback) ? relativeCallback(note, now) || timeInReply : null;
  const appointment = !parts && !callback ? timeInReply : null;
  const done = !INCOMPLETE.test(note) && !checkBack && !PARTS.test(note) && !NEGATIVE.test(note) &&
    (outcome === 'resolved' || (priorQuestion === REPAIR_QUESTION && CONFIRM.test(note)));
  const declined = !callback && outcome === 'unavailable' && !appointment && !/\b(?:but|instead|reschedul\w*)\b/i.test(note);
  let question = '';
  if (!done && !declined && !appointment && !checkBack) {
    if (parts) question = priorQuestion === PARTS_QUESTION && /\b(?:do not know|don.t know|unsure|not yet|weiß nicht)\b/i.test(note) ? '' : PARTS_QUESTION;
    else if (callback || INCOMPLETE.test(note)) question = CALLBACK_QUESTION;
    else if (interpretation === 'repair_complete' && !NEGATIVE.test(note) && outcome !== 'in-progress' && priorQuestion !== REPAIR_QUESTION) question = REPAIR_QUESTION;
    else if (VISIT.test(note) || interpretation === 'visit' || (!scheduled && purpose === 'dispatch' && ACCEPTED.test(note))) question = 'What date and time can you attend? Please include the hour and say morning or afternoon.';
    else if (!outcome && !ACCEPTED.test(note)) question = 'Is the issue fully fixed, still in progress, or are you unable to take it?';
  }
  return { note, done, declined, appointment, question, parts, checkBack };
}
