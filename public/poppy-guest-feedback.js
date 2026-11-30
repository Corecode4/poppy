export function guestFollowup(text) {
  if (/\b(?:fixed|repaired|resolved|broken|leaking|working)\b/i.test(text) &&
      /\b(?:but|maybe|might|not sure|actually|on second thought|hold on|wait)\b/i.test(text)) return 'clarify';
  if (/^(?:no[, ]+)?(?:it(?: is|'s)? |the (?:issue|problem|[a-z]+) (?:is |keeps )?)?(?:still (?:broken|leaking|not working|unresolved)|not (?:fixed|resolved|working)|(?:happened|came back) again|(?:broken|leaking) again|(?:started|is) leaking again|noch nicht behoben|immer noch kaputt)\b/i.test(text)) return 'unresolved';
  if (/^(?:yes[, ]+)?(?:it(?: is|'s)|the (?:issue|problem) is|everything is) (?:fully )?(?:fixed|resolved|working (?:now|again))[.! ]*$/i.test(text)) return 'resolved';
  return '';
}
