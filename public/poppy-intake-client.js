export const INTAKE_UI_COPY = {
  de: {
    heading: 'Schadens- & Wartungsmeldung',
    subhead: 'Strukturierte Erfassung mit Sicherheitsprüfung, SLA-Einstufung und sicherem Fotoupload.',
    symptoms: 'Symptome / Beschreibung *',
    onset: 'Seit wann besteht das Problem?',
    location: 'Ort in der Wohnung (z. B. Bad, Küche)',
    access: 'Zugangswünsche / Erreichbarkeit',
    photo: 'Optionales Foto (JPEG, PNG oder WebP, max. 5 MB)',
    submit: 'Meldung prüfen & absenden',
    linkDuplicate: 'Mit bestehendem Vorgang verknüpfen',
    createSeparate: 'Trotzdem als neuen Vorgang anlegen'
  },
  en: {
    heading: 'Maintenance Complaint Intake',
    subhead: 'Structured intake with deterministic emergency safety routing, SLA tracking, and private photo upload.',
    symptoms: 'Symptoms / Description *',
    onset: 'When did the issue start?',
    location: 'Location inside unit (e.g., bathroom, kitchen)',
    access: 'Access preferences / availability',
    photo: 'Optional photo (JPEG, PNG, or WebP, max 5 MB)',
    submit: 'Validate & submit complaint',
    linkDuplicate: 'Link to existing open case',
    createSeparate: 'Create as a separate case'
  }
};

export function validateClientPhotoFile(file) {
  if (!file) return { ok: true };
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) {
    return { ok: false, error: 'Only JPEG, PNG, or WebP images are supported.' };
  }
  if (file.size <= 0 || file.size > 5 * 1024 * 1024) {
    return { ok: false, error: 'Photo must be under 5 MB.' };
  }
  return { ok: true };
}
