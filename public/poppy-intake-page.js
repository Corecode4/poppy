import { INTAKE_UI_COPY, validateClientPhotoFile } from '/poppy-intake-client.js';

const $ = (id) => document.getElementById(id);
let pendingDuplicateId = null;
let photoPayload = null;

function renderCopy(lang) {
  const c = INTAKE_UI_COPY[lang];
  document.documentElement.lang = lang;
  $('intakeHeading').textContent = c.heading;
  $('intakeSubhead').textContent = c.subhead;
  $('lblSymptoms').textContent = c.symptoms;
  $('lblOnset').textContent = c.onset;
  $('lblLocation').textContent = c.location;
  $('lblAccess').textContent = c.access;
  $('lblPhoto').textContent = c.photo;
  $('submitIntakeBtn').textContent = c.submit;
  $('linkDuplicateBtn').textContent = c.linkDuplicate;
  $('createSeparateBtn').textContent = c.createSeparate;
}

renderCopy('de');
$('intakeLang').onchange = () => renderCopy($('intakeLang').value);

$('photoInput').onchange = async () => {
  const file = $('photoInput').files?.[0];
  photoPayload = null;
  $('photoPreview').textContent = '';
  if (!file) return;
  const check = validateClientPhotoFile(file);
  if (!check.ok) {
    $('photoPreview').textContent = check.error;
    $('photoInput').value = '';
    return;
  }
  const dataUrl = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error('Could not read file'));
    reader.readAsDataURL(file);
  });
  photoPayload = { mimeType: file.type, dataBase64: dataUrl.split(',')[1] };
  const img = document.createElement('img');
  img.src = dataUrl;
  img.alt = 'Uploaded evidence preview';
  $('photoPreview').append(img);
};

async function sendIntake(duplicateAction = 'prompt', duplicateOfComplaintId = null) {
  const res = await fetch('/api/intake/complaints', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      organizationId: $('orgId').value.trim(),
      language: $('intakeLang').value,
      channel: 'web_text',
      symptoms: $('symptoms').value.trim(),
      onsetDescription: $('onset').value.trim() || null,
      locationInUnit: $('location').value.trim() || null,
      accessPreferences: $('access').value.trim() || null,
      photo: photoPayload,
      duplicateAction,
      duplicateOfComplaintId
    })
  });
  const data = await res.json();
  const box = $('intakeStatus');
  box.hidden = false;
  box.className = 'alert' + (data.route === 'emergency' ? ' emergency' : '');
  box.textContent = data.userMessage || data.error || 'Submission processed.';
  if (data.outcome === 'duplicate_confirmation_required' && data.duplicateCandidates?.[0]) {
    pendingDuplicateId = data.duplicateCandidates[0].complaintId;
    $('duplicatePrompt').textContent = data.userMessage;
    $('duplicateBox').hidden = false;
  } else {
    $('duplicateBox').hidden = true;
  }
}

$('intakeForm').onsubmit = (e) => {
  e.preventDefault();
  void sendIntake('prompt', null);
};
$('linkDuplicateBtn').onclick = () => void sendIntake('link', pendingDuplicateId);
$('createSeparateBtn').onclick = () => void sendIntake('create_new', null);
