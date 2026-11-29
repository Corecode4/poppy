const COMPLETE = /\b(?:fixed|resolved|repaired|completed|finished|works? (?:again|now)|(?:work|job|task|repair|issue) (?:is )?done|behoben|repariert|erledigt)\b/i;
const UNCERTAIN = /\b(?:not|never|still|pending|partly|partially|almost|nearly|unless|if|probably|hopefully|will|should|could|would|noch|nicht)\b|n[’']t|\b(?:finished|completed) (?:the )?(?:inspection|diagnos\w*|first step|assessment)\b/i;
const DECLINED = /\b(?:decline|(?:can(?:not|'t)|unable to|won't) (?:accept|take|attend|visit|come|help)|not available|no time|kann nicht kommen)\b/i;

export function workerOutcome(text) {
  if (DECLINED.test(text)) return 'unavailable';
  if (COMPLETE.test(text) && !UNCERTAIN.test(text)) return 'resolved';
  if (/\b(?:working on|in progress|still|waiting|need(?:s)? (?:a |the )?(?:part|more time)|noch|warte)\b/i.test(text)) return 'in-progress';
  return '';
}

const hourNames = ['zero','one','two','three','four','five','six','seven','eight','nine','ten','eleven','twelve'];
export function spokenVisit(text, now = new Date()) {
  const explicit = text.match(/\b(20\d\d-\d\d-\d\d)[ T](\d\d:\d\d)(?:(Z|[+-]\d\d:?\d\d))?/i);
  if (explicit) {
    const date = new Date(explicit[1] + 'T' + explicit[2] + ':00' + (explicit[3] || ''));
    return date > now ? date : null;
  }
  const relative = text.toLowerCase().match(/\b(today|tomorrow|heute|morgen)\s+(?:at\s+|um\s+)?(\d{1,2}|[a-z]+)(?::(\d{2}))?\s*(a\.?m\.?|p\.?m\.?|uhr)?\b/i);
  if (!relative) return null;
  let hour = /^\d+$/.test(relative[2]) ? Number(relative[2]) : hourNames.indexOf(relative[2]);
  const minute = Number(relative[3] || 0), marker = relative[4]?.toLowerCase();
  if (!marker && !relative[3] && hour < 13) return null;
  if (marker && marker !== 'uhr') {
    if (hour < 1 || hour > 12) return null;
    hour = hour % 12 + (marker[0] === 'p' ? 12 : 0);
  }
  if (hour < 0 || hour > 23 || minute > 59) return null;
  const date = new Date(now);
  if (['tomorrow','morgen'].includes(relative[1])) date.setDate(date.getDate()+1);
  date.setHours(hour,minute,0,0);
  return date > now ? date : null;
}
