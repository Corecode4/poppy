import type { ComplaintCategory, SupportedLanguage } from '../db/types.ts';

export type RequiredIntakeField = 'symptoms' | 'onset' | 'location' | 'access_preferences';

export const CATEGORY_LABELS: Readonly<Record<SupportedLanguage, Readonly<Record<ComplaintCategory, string>>>> = {
  de: {
    water_leak: 'Wasserschaden / Undichtigkeit',
    heating: 'Heizung & Warmwasser',
    electrical: 'Elektrik & Strom',
    locks: 'Schlösser & Türen',
    appliances: 'Haushaltsgeräte',
    general_maintenance: 'Allgemeine Instandhaltung',
    emergency_hazard: 'Akuter Notfall / Gefahrenlage'
  },
  en: {
    water_leak: 'Water leak / Plumbing',
    heating: 'Heating & Hot Water',
    electrical: 'Electrical',
    locks: 'Locks & Doors',
    appliances: 'Appliances',
    general_maintenance: 'General Maintenance',
    emergency_hazard: 'Immediate Emergency Hazard'
  }
};

export const MISSING_FIELD_QUESTIONS: Readonly<
  Record<SupportedLanguage, Readonly<Record<RequiredIntakeField, string>>>
> = {
  de: {
    symptoms: 'Was genau ist defekt oder passiert, und welche Anzeichen beobachten Sie?',
    onset: 'Seit wann besteht das Problem (z. B. seit heute Morgen oder seit einigen Tagen)?',
    location: 'In welchem Raum bzw. an welcher Stelle in der Wohnung tritt das Problem auf?',
    access_preferences:
      'Wann ist der Zugang zur Wohnung für den Handwerker am besten möglich (z. B. werktags vormittags)?'
  },
  en: {
    symptoms: 'What exactly is wrong or happening, and what symptoms do you observe?',
    onset: 'When did the issue start (e.g., this morning, yesterday, or several days ago)?',
    location: 'Which room or specific area inside the unit is affected?',
    access_preferences:
      'What days/times work best for contractor access to the unit (e.g., weekday mornings)?'
  }
};

export const EMERGENCY_SAFETY_TEMPLATES: Readonly<
  Record<
    SupportedLanguage,
    {
      readonly gas: string;
      readonly fire: string;
      readonly electrical: string;
      readonly flooding: string;
      readonly generic: string;
    }
  >
> = {
  de: {
    gas: 'NOTFALL GASGERUCH: Verlassen Sie sofort das Gebäude, betätigen Sie keine Lichtschalter, offenen Flammen oder elektrischen Geräte und wählen Sie außerhalb des Gebäudes umgehend 112 (Feuerwehr) sowie den Gas-Notdienst.',
    fire: 'NOTFALL FEUER/RAUCH: Bringen Sie sich und andere sofort in Sicherheit, schließen Sie Türen hinter sich, benutzen Sie keinen Aufzug und wählen Sie umgehend den Notruf 112.',
    electrical:
      'NOTFALL STROMGEFAHR: Berühren Sie keine funkenden Leitungen, Steckdosen oder feuchte elektrische Anlagen. Halten Sie Abstand und wählen Sie bei akuter Gefahr oder Brandgeruch sofort 112.',
    flooding:
      'NOTFALL STARKER WASSERAUSLAUF: Halten Sie Abstand zu überfluteten Steckdosen/Stromquellen, bringen Sie sich in Sicherheit und kontaktieren Sie sofort den Notdienst Ihrer Immobilie sowie bei akuter Gefahr 112.',
    generic:
      'AKUTER NOTFALL: Bitte bringen Sie sich sofort in Sicherheit, führen Sie keine riskanten Eigenreparaturen durch und wenden Sie sich umgehend an den Notruf 112 sowie den Notdienst Ihrer Immobilie.'
  },
  en: {
    gas: 'EMERGENCY GAS HAZARD: Leave the building immediately, do not flip light switches or use electrical devices/open flames, and call 112 (emergency services) and the emergency gas service from outside.',
    fire: 'EMERGENCY FIRE/SMOKE: Evacuate immediately, close doors behind you, do not use elevators, and call 112 (emergency services) right away.',
    electrical:
      'EMERGENCY ELECTRICAL HAZARD: Do not touch sparking wires, outlets, or wet electrical equipment. Keep clear and call 112 immediately if there is active sparking, shock risk, or burning smell.',
    flooding:
      'EMERGENCY ACTIVE FLOODING: Stay clear of water near electrical outlets/appliances, ensure personal safety, and call your property emergency contact immediately (or 112 if there is immediate danger).',
    generic:
      'IMMEDIATE EMERGENCY: Ensure your safety right away, do not attempt dangerous DIY repairs, and contact emergency services (112) and your property emergency contact immediately.'
  }
};

export const INTAKE_MESSAGES = {
  de: {
    maliciousRejected:
      'Ihre Eingabe enthielt unzulässige Steueranweisungen und wurde aus Sicherheitsgründen blockiert. Bitte beschreiben Sie ausschließlich das technische Anliegen in Ihrer Wohnung.',
    duplicateFound: (ref: string, title: string) =>
      `Es gibt bereits einen ähnlichen offenen Vorgang (${ref}: „${title}“). Sie können diese Meldung explizit damit verknüpfen statt sie zu überschreiben.`,
    incompleteSaved: (ref: string, questions: readonly string[]) =>
      `Ihre Meldung (${ref}) wurde erfasst. Bevor wir einen Handwerker beauftragen, benötigen wir noch folgende Angaben: ${questions.join(' ')}`,
    readyForDispatch: (ref: string, routeLabel: string, slaIso: string) =>
      `Ihre Meldung (${ref}) wurde als ${routeLabel} eingestuft und vollständig erfasst (Ziel-SLA: ${slaIso}). Die Bearbeitung wurde gestartet.`,
    emergencyEscalated: (ref: string, safetyText: string, contactLine: string) =>
      `${safetyText}${contactLine} Ihr Notfallvorgang wurde unter ${ref} mit höchster Priorität an die Verwaltung eskaliert.`
  },
  en: {
    maliciousRejected:
      'Your submission contained disallowed control instructions and was blocked for security. Please describe only the maintenance issue in your unit.',
    duplicateFound: (ref: string, title: string) =>
      `A similar open complaint already exists (${ref}: "${title}"). You may explicitly link this report to it rather than silently merging.`,
    incompleteSaved: (ref: string, questions: readonly string[]) =>
      `Your complaint (${ref}) was saved. Before dispatching a contractor, please provide: ${questions.join(' ')}`,
    readyForDispatch: (ref: string, routeLabel: string, slaIso: string) =>
      `Your complaint (${ref}) was triaged as ${routeLabel} with verified facts (target SLA: ${slaIso}) and queued for dispatch.`,
    emergencyEscalated: (ref: string, safetyText: string, contactLine: string) =>
      `${safetyText}${contactLine} Your emergency case has been logged under ${ref} and escalated immediately to property management.`
  }
} as const;

const UNSAFE_DIY_PATTERNS: readonly RegExp[] = [
  /\b(?:open|disassemble|rewire|touch|splice)\s+(?:the\s+)?(?:breaker\s+box|fuse\s+box|live\s+wire|electrical\s+panel|gas\s+pipe|boiler\s+burner)\b/i,
  /\b(?:use\s+a\s+(?:lighter|match)|check\s+for\s+gas\s+with\s+flame)\b/i,
  /\b(?:sicherungskasten\s+öffnen|stromführende\s+kabel\s+anfassen|gasleitung\s+selbst\s+öffnen)\b/i
];

export function containsUnsafeDiyInstruction(text: string): boolean {
  return UNSAFE_DIY_PATTERNS.some((pattern) => pattern.test(text));
}
