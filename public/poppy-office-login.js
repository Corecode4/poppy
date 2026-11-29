const login = document.getElementById('officeLogin');
const setup = document.getElementById('officeSetup');
const status = document.getElementById('officeLoginStatus');

async function auth(path, data) {
  const response = await fetch('/api/auth/' + path, {
    method: data ? 'POST' : 'GET',
    headers: data ? { 'Content-Type': 'application/json' } : {},
    body: data ? JSON.stringify(data) : undefined,
    cache: 'no-store',
    signal: AbortSignal.timeout(15000)
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || 'Office sign-in is unavailable.');
  return result;
}

async function signIn(event, path) {
  event.preventDefault();
  const button = event.submitter;
  button.disabled = true;
  status.textContent = 'Signing in…';
  try {
    await auth(path, Object.fromEntries(new FormData(event.currentTarget)));
    location.replace('/poppy.html');
  } catch (error) {
    status.textContent = error.message;
    button.disabled = false;
  }
}

login.onsubmit = event => void signIn(event, 'office-password');
setup.onsubmit = event => void signIn(event, 'setup');

async function loadSignIn() {
  try {
    const [config, { user }] = await Promise.all([auth('config'), auth('me')]);
    if (user?.email && user.email.toLowerCase() === config.officeEmail) {
      location.replace('/poppy.html');
      return;
    }
    if (!config.officeReady && config.production) {
      setup.elements.email.value = config.officeEmail;
      setup.hidden = false;
    } else {
      login.hidden = false;
    }
    status.textContent = '';
  } catch {
    status.textContent = 'Office sign-in is unavailable. Reload this page to try again.';
  }
}
void loadSignIn();
