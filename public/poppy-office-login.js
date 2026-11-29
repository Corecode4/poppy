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
  status.textContent = 'Signing inâ€¦';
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
  const accessToken = new URLSearchParams(location.hash.slice(1)).get('office');
  let linkError = '';
  if (accessToken) {
    history.replaceState(null, '', location.pathname + location.search);
    status.textContent = 'Opening Poppy records…';
    try {
      await auth('office-link/redeem', { token: accessToken });
      location.replace('/poppy.html');
      return;
    } catch (error) { linkError = error.message; }
  }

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
    status.textContent = linkError;
  } catch {
    status.textContent = 'Office sign-in is unavailable. Reload this page to try again.';
  }
}
void loadSignIn();
