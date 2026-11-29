const guestApp = new URLSearchParams(location.search).get('surface') === 'android';
if (!guestApp && 'serviceWorker' in navigator) {
  navigator.serviceWorker.register('/poppy-sw.js', { scope: '/' }).catch(() => {});
}

const installButton = document.getElementById('installPoppy');
if (installButton && guestApp) {
  installButton.hidden = true;
  for (const link of document.querySelectorAll('a[href="/"]')) link.href = '/?surface=android';
}
if (installButton && !guestApp) {
  let prompt;
  const standalone = window.matchMedia('(display-mode: standalone)');
  installButton.hidden = standalone.matches;

  window.addEventListener('beforeinstallprompt', event => {
    event.preventDefault();
    prompt = event;
  });
  window.addEventListener('appinstalled', () => {
    installButton.hidden = true;
    prompt = undefined;
  });
  installButton.addEventListener('click', async () => {
    if (prompt) {
      const request = prompt;
      prompt = undefined;
      try {
        await request.prompt();
        await request.userChoice;
        return;
      } catch {}
    }
    document.getElementById('installHelp').showModal();
  });
}
