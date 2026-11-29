import { PORTAL_I18N } from './poppy-portal-i18n.js';
import { PortalLiveSyncController } from './poppy-portal-sync.js';

const $ = (id) => document.getElementById(id);

const state = {
  lang: 'de',
  authConfig: { production: false },
  session: null,
  activeTab: null,
  syncController: null,
  casesQuery: { q: '', status: 'all', urgency: 'all', page: 1, pageSize: 5 },
  casesData: null,
  selectedCaseId: null,
  selectedCaseDetail: null,
  contractorQuery: { q: '', status: 'all', page: 1, pageSize: 5 },
  contractorData: null,
  managerData: null,
  reportsData: null,
  auditQuery: { q: '', page: 1, pageSize: 10 },
  auditData: null,
  notificationsData: null,
  pendingDuplicate: null,
  pendingPhoto: null,
  pendingVoiceCall: null,
  lastReportResult: null
};

function t(key) {
  return PORTAL_I18N[state.lang]?.[key] ?? PORTAL_I18N.en[key] ?? key;
}

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'className') node.className = v;
    else if (k === 'textContent') node.textContent = String(v);
    else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'checked' || k === 'disabled' || k === 'required' || k === 'hidden' || k === 'selected') {
      node[k] = Boolean(v);
    } else if (k === 'value') {
      node.value = String(v);
    } else {
      node.setAttribute(k, String(v));
    }
  }
  const list = Array.isArray(children) ? children : [children];
  for (const child of list) {
    if (child === null || child === undefined || child === false) continue;
    node.append(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return node;
}

function setMutationBanner(syncState, message) {
  const box = $('mutationBanner');
  box.hidden = false;
  box.setAttribute('data-sync-state', syncState);
  $('mutationBannerText').textContent = message;
}

function clearMutationBanner() {
  $('mutationBanner').hidden = true;
}

const inviteCode = new URLSearchParams(location.hash.slice(1)).get('invite');
let selectedOrg = new URLSearchParams(location.search).get('org');
const usePassword = () => state.authConfig.production && !state.authConfig.emailDelivery;
async function portalSessionAfterLogin() {
  if (inviteCode && new URLSearchParams(location.hash.slice(1)).has('invite')) {
    const accepted = await apiJson('/api/portal/invites/accept', { method: 'POST', body: JSON.stringify({ code: inviteCode }) });
    if (!accepted.ok) return accepted;
    selectedOrg = accepted.data.organizationId;
    history.replaceState(null, '', location.pathname + '?org=' + encodeURIComponent(selectedOrg));
  }
  return apiJson('/api/portal/session');
}
async function apiJson(url, options = {}) {
  const res = await fetch(url, {
    credentials: 'same-origin',
    ...options,
    headers: { 'content-type': 'application/json', ...(selectedOrg ? {'X-Poppy-Organization': selectedOrg} : {}), ...(options.headers || {}) }
  });
  let body = {};
  try {
    body = await res.json();
  } catch {
    body = {};
  }
  return { ok: res.ok, status: res.status, data: body };
}

async function runMutation(fn, confirmedMsg) {
  setMutationBanner('pending', t('statePending'));
  try {
    const res = await fn();
    if (!res.ok) {
      setMutationBanner('failed', `${t('stateFailed')}: ${res.data?.error || res.data?.userMessage || res.status}`);
      return res;
    }
    setMutationBanner('confirmed', confirmedMsg || t('stateConfirmed'));
    return res;
  } catch (err) {
    setMutationBanner('failed', `${t('stateFailed')}: ${err instanceof Error ? err.message : String(err)}`);
    return { ok: false, status: 0, data: {} };
  }
}

function getRequestedRoleFromPath() {
  const path = window.location.pathname.toLowerCase();
  if (path.endsWith('/tenant')) return 'tenant';
  if (path.endsWith('/contractor')) return 'contractor';
  if (path.endsWith('/manager')) return 'manager';
  return null;
}

function canonicalRole(role) {
  return role === 'owner' ? 'manager' : role;
}

function applyStaticLabels() {
  document.documentElement.lang = state.lang;
  $('skipLink').textContent = t('skip');
  $('authBrandSub').textContent = t('brandSub');
  $('sidebarBrandSub').textContent = t('brandSub');
  $('authHeading').textContent = t('signInTitle');
  $('authSub').textContent = t('signInSub');
  $('authEmailLbl').textContent = t('emailLabel');
  $('authPasswordLbl').textContent = t('passwordLabel');
  $('authCodeLbl').textContent = t('codeLabel');
  $('authStartBtn').textContent = usePassword() ? t('signInPasswordBtn') : t('requestCodeBtn');
  $('authVerifyBtn').textContent = t('verifyCodeBtn');
  $('signOutBtn').textContent = t('signOut');
  $('authLangSelect').value = state.lang;
  $('portalLangSelect').value = state.lang;
  $('demoBanner').textContent = t('demoBanner');
  updateSyncPill(state.syncController?.state || 'disconnected');
}

function updateSyncPill(connState) {
  const pill = $('syncPill');
  pill.setAttribute('data-connection', connState);
  const label =
    connState === 'live'
      ? t('syncLive')
      : connState === 'polling'
        ? t('syncPolling')
        : connState === 'reconnecting'
          ? t('syncReconnecting')
          : t('syncOffline');
  $('syncPillText').textContent = label;
}

function renderRoleNav() {
  const nav = $('roleNav');
  nav.textContent = '';
  const role = canonicalRole(state.session.role);
  const tabs = PORTAL_I18N[state.lang].tabs[role] || [];
  if (!state.activeTab || !tabs.some(([id]) => id === state.activeTab)) {
    state.activeTab = tabs[0]?.[0] || 'cases';
  }

  tabs.forEach(([tabId, label], idx) => {
    const selected = state.activeTab === tabId;
    const btn = el(
      'button',
      {
        type: 'button',
        role: 'tab',
        id: `tab-${tabId}`,
        'data-tab': tabId,
        'aria-selected': selected ? 'true' : 'false',
        tabindex: selected ? '0' : '-1',
        onClick: () => selectTab(tabId),
        onKeydown: (e) => {
          if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
            e.preventDefault();
            const next = tabs[(idx + 1) % tabs.length][0];
            selectTab(next);
            nav.querySelector(`[data-tab="${next}"]`)?.focus();
          } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
            e.preventDefault();
            const prev = tabs[(idx - 1 + tabs.length) % tabs.length][0];
            selectTab(prev);
            nav.querySelector(`[data-tab="${prev}"]`)?.focus();
          } else if (e.key === 'Home') {
            e.preventDefault();
            selectTab(tabs[0][0]);
            nav.querySelector(`[data-tab="${tabs[0][0]}"]`)?.focus();
          } else if (e.key === 'End') {
            e.preventDefault();
            const last = tabs[tabs.length - 1][0];
            selectTab(last);
            nav.querySelector(`[data-tab="${last}"]`)?.focus();
          }
        }
      },
      [
        el('span', { textContent: label }),
        tabId === 'notifications' && (state.session.unreadNotifications || 0) > 0
          ? el('span', { className: 'nav-badge', textContent: String(state.session.unreadNotifications) })
          : null
      ]
    );
    nav.append(btn);
  });
}

async function selectTab(tabId) {
  state.activeTab = tabId;
  renderRoleNav();
  await loadActiveTabData();
}

async function loadActiveTabData() {
  const main = $('portalMain');
  const requestedRole = getRequestedRoleFromPath();
  const actualRole = canonicalRole(state.session.role);

  if (requestedRole && requestedRole !== actualRole) {
    main.textContent = '';
    main.append(
      el('section', { className: 'card', 'data-testid': 'role-denied' }, [
        el('h2', { textContent: t('accessDeniedTitle') }),
        el('p', { className: 'card-sub', textContent: t('accessDeniedBody') }),
        el('div', { style: 'margin-top:14px' }, [
          el('button', {
            type: 'button',
            className: 'btn-primary',
            textContent: t('goOwnPortal'),
            onClick: () => {
              window.history.replaceState({}, '', `/portal/${actualRole}`);
              void loadActiveTabData();
            }
          })
        ])
      ])
    );
    return;
  }

  main.textContent = '';
  main.append(el('div', { className: 'loading-state', textContent: t('loading') }));

  try {
    if (state.activeTab === 'notifications') {
      const res = await apiJson('/api/portal/notifications');
      if (!res.ok) throw new Error(res.data.error || t('errorLoad'));
      state.notificationsData = res.data;
      state.session.unreadNotifications = res.data.unreadCount;
      $('notifShortcutText').textContent = `🔔 ${res.data.unreadCount}`;
      renderNotificationsView(main);
      return;
    }

    if (actualRole === 'tenant') {
      if (state.activeTab === 'cases') {
        await fetchCases();
        if (state.selectedCaseId) await fetchCaseDetail(state.selectedCaseId);
        renderTenantCasesView(main);
      } else if (state.activeTab === 'report') {
        renderTenantReportView(main);
      } else if (state.activeTab === 'voice') {
        renderTenantVoiceView(main);
      }
      return;
    }

    if (actualRole === 'contractor') {
      await fetchContractorOverview();
      if (state.activeTab === 'inbox') renderContractorInboxView(main);
      else if (state.activeTab === 'availability') renderContractorAvailabilityView(main);
      return;
    }

    if (actualRole === 'manager') {
      if (state.activeTab === 'cases') {
        await Promise.all([fetchCases(), fetchManagerOverview()]);
        if (state.selectedCaseId) await fetchCaseDetail(state.selectedCaseId);
        renderManagerCasesView(main);
      } else if (state.activeTab === 'audit') {
        await fetchManagerAudit();
        renderManagerAuditView(main);
      } else if (state.activeTab === 'reports') {
        const r = await apiJson('/api/portal/manager/reports');
        if (!r.ok) throw new Error(r.data.error || 'Failed to load operational reports');
        state.reportsData = r.data;
        renderManagerReportsView(main);
      } else {
        await fetchManagerOverview();
        if (state.activeTab === 'dashboard') renderManagerDashboardView(main);
        else if (state.activeTab === 'exceptions') renderManagerExceptionsView(main);
        else if (state.activeTab === 'properties') renderManagerPropertiesView(main);
        else if (state.activeTab === 'team') renderManagerTeamView(main);
        else if (state.activeTab === 'vendors') renderManagerVendorsView(main);
        else if (state.activeTab === 'policy') renderManagerPolicyView(main);
      }
    }
  } catch (err) {
    main.textContent = '';
    main.append(
      el('div', { className: 'error-state', role: 'alert', textContent: `${t('errorLoad')} (${err instanceof Error ? err.message : String(err)})` })
    );
  }
}

async function fetchCases() {
  const qs = new URLSearchParams({
    q: state.casesQuery.q,
    status: state.casesQuery.status,
    urgency: state.casesQuery.urgency,
    page: String(state.casesQuery.page),
    pageSize: String(state.casesQuery.pageSize)
  });
  const res = await apiJson(`/api/portal/cases?${qs}`);
  if (!res.ok) throw new Error(res.data.error || 'Failed to load cases');
  state.casesData = res.data;
}

async function fetchCaseDetail(id) {
  const res = await apiJson(`/api/portal/cases/${id}`);
  if (res.ok) state.selectedCaseDetail = res.data;
  else state.selectedCaseDetail = null;
}

async function fetchContractorOverview() {
  const qs = new URLSearchParams({
    q: state.contractorQuery.q,
    status: state.contractorQuery.status,
    page: String(state.contractorQuery.page),
    pageSize: String(state.contractorQuery.pageSize)
  });
  const res = await apiJson(`/api/portal/contractor/overview?${qs}`);
  if (!res.ok) throw new Error(res.data.error || 'Failed to load contractor inbox');
  state.contractorData = res.data;
}

async function fetchManagerOverview() {
  const res = await apiJson('/api/portal/manager/overview');
  if (!res.ok) throw new Error(res.data.error || 'Failed to load manager console');
  state.managerData = res.data;
  if (res.data.slaDashboard) {
    state.session.organization.autonomyEnabled = Boolean(res.data.slaDashboard.autonomy_enabled);
  }
}

async function fetchManagerAudit() {
  const qs = new URLSearchParams({
    q: state.auditQuery.q,
    page: String(state.auditQuery.page),
    pageSize: String(state.auditQuery.pageSize)
  });
  const res = await apiJson(`/api/portal/manager/audit?${qs}`);
  if (!res.ok) throw new Error(res.data.error || 'Failed to load audit log');
  state.auditData = res.data;
}

async function refreshSessionAndCurrentTab() {
  const s = await apiJson('/api/portal/session');
  if (s.ok) {
    state.session = s.data;
    $('notifShortcutText').textContent = `🔔 ${s.data.unreadNotifications || 0}`;
    renderRoleNav();
    // Never clobber interactive form tabs during background SSE refreshes
    if (!['report', 'voice', 'availability'].includes(state.activeTab)) {
      await loadActiveTabData();
    }
  }
}

function buildSearchToolbar(queryObj, onApply, includeUrgency = true) {
  const searchInput = el('input', {
    className: 'field-input',
    type: 'search',
    value: queryObj.q,
    placeholder: t('searchPlaceholder'),
    'aria-label': t('searchPlaceholder')
  });
  const statusSelect = el(
    'select',
    { className: 'field-select', 'aria-label': t('allStatuses') },
    [
      ['all', t('allStatuses')],
      ['intake', 'intake'],
      ['awaiting_assignment', 'awaiting_assignment'],
      ['assigned', 'assigned'],
      ['scheduled', 'scheduled'],
      ['in_progress', 'in_progress'],
      ['awaiting_verification', 'awaiting_verification'],
      ['resolved', 'resolved'],
      ['escalated', 'escalated']
    ].map(([val, lbl]) => el('option', { value: val, selected: queryObj.status === val, textContent: lbl }))
  );

  const urgencySelect = includeUrgency
    ? el(
        'select',
        { className: 'field-select', 'aria-label': t('allUrgencies') },
        [
          ['all', t('allUrgencies')],
          ['emergency', 'emergency'],
          ['urgent', 'urgent'],
          ['routine', 'routine']
        ].map(([val, lbl]) => el('option', { value: val, selected: queryObj.urgency === val, textContent: lbl }))
      )
    : null;

  const apply = () => {
    queryObj.q = searchInput.value.trim();
    queryObj.status = statusSelect.value;
    if (urgencySelect) queryObj.urgency = urgencySelect.value;
    queryObj.page = 1;
    void onApply();
  };

  searchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') apply();
  });
  statusSelect.addEventListener('change', apply);
  urgencySelect?.addEventListener('change', apply);

  return el('div', { className: 'toolbar' }, [
    searchInput,
    statusSelect,
    urgencySelect,
    el('button', { type: 'button', className: 'btn-secondary btn-sm', textContent: 'Filter', onClick: apply })
  ]);
}

function buildPagination(page, totalPages, total, onPage) {
  return el('div', { className: 'pagination' }, [
    el('span', { textContent: `${t('pageOf')(page, totalPages)} (${total})` }),
    el('div', { className: 'item-actions' }, [
      el('button', {
        type: 'button',
        className: 'btn-secondary btn-sm',
        textContent: t('prev'),
        disabled: page <= 1,
        onClick: () => onPage(page - 1)
      }),
      el('button', {
        type: 'button',
        className: 'btn-secondary btn-sm',
        textContent: t('next'),
        disabled: page >= totalPages,
        onClick: () => onPage(page + 1)
      })
    ])
  ]);
}

function renderCaseDetailPanel(isManager) {
  const detail = state.selectedCaseDetail;
  if (!detail) {
    return el('section', { className: 'card' }, [
      el('div', { className: 'empty-state', textContent: t('openDetail') })
    ]);
  }
  const c = detail.complaint;
  const children = [
    el('div', { className: 'card-head' }, [
      el('div', {}, [
        el('h3', { textContent: `${c.reference_code} · ${c.title}` }),
        el('p', { className: 'card-sub', textContent: `${c.property_code} · ${c.unit_code || '—'} · v${c.version}` })
      ]),
      el('span', { className: `status-badge ${c.status}`, textContent: c.status })
    ]),
    el('p', { style: 'font-size:14px;line-height:1.55;margin:0 0 12px', textContent: c.description })
  ];

  // Manager per-case autonomy switch + manual status override
  if (isManager) {
    const autonomySelect = el(
      'select',
      { className: 'field-select', 'aria-label': t('caseAutonomyLabel'), 'data-testid': 'case-autonomy-select' },
      [
        ['inherit', 'Inherit org default'],
        ['on', 'Autonomy ON (override)'],
        ['off', 'Autonomy OFF (manual only)']
      ].map(([v, l]) =>
        el('option', {
          value: v,
          selected: (c.autonomy_override === null && v === 'inherit') || (c.autonomy_override === true && v === 'on') || (c.autonomy_override === false && v === 'off'),
          textContent: l
        })
      )
    );
    autonomySelect.addEventListener('change', async () => {
      const val = autonomySelect.value === 'inherit' ? null : autonomySelect.value === 'on';
      const r = await runMutation(() =>
        apiJson(`/api/portal/manager/cases/${c.id}/autonomy`, {
          method: 'PATCH',
          body: JSON.stringify({ autonomyOverride: val, expectedVersion: Number(c.version) })
        })
      );
      if (r.ok) await loadActiveTabData();
    });

    const overrideStatus = el(
      'select',
      { className: 'field-select', 'aria-label': 'Override status' },
      ['triaged', 'awaiting_assignment', 'assigned', 'scheduled', 'in_progress', 'awaiting_verification', 'escalated', 'cancelled'].map((s) =>
        el('option', { value: s, selected: c.status === s, textContent: s })
      )
    );
    const overrideReason = el('input', {
      className: 'field-input',
      placeholder: 'Override reason (audit required)',
      value: 'Manager operational review'
    });

    const closeNote = el('input', {
      className: 'field-input',
      placeholder: t('closeSummaryPlaceholder'),
      'data-testid': 'close-summary-input'
    });

    children.push(
      el('div', { className: 'card', style: 'padding:12px;background:#fbf9fe' }, [
        el('label', { className: 'form-label' }, [el('span', { textContent: t('caseAutonomyLabel') }), autonomySelect]),
        el('div', { className: 'toolbar', style: 'margin-top:10px;margin-bottom:0' }, [
          overrideStatus,
          overrideReason,
          el('button', {
            type: 'button',
            className: 'btn-secondary btn-sm',
            textContent: t('overrideBtn'),
            onClick: async () => {
              const r = await runMutation(() =>
                apiJson(`/api/portal/manager/cases/${c.id}/override-status`, {
                  method: 'POST',
                  body: JSON.stringify({
                    toStatus: overrideStatus.value,
                    reason: overrideReason.value.trim() || 'Manager override',
                    expectedVersion: Number(c.version)
                  })
                })
              );
              if (r.ok) await loadActiveTabData();
            }
          })
        ]),
        c.status !== 'closed' && c.status !== 'cancelled'
          ? el('div', { className: 'toolbar', style: 'margin-top:10px;margin-bottom:0' }, [
              closeNote,
              el('button', {
                type: 'button',
                className: 'btn-primary btn-sm',
                textContent: t('closeCaseBtn'),
                'data-testid': 'close-case-btn',
                onClick: async () => {
                  const r = await runMutation(() =>
                    apiJson(`/api/portal/manager/cases/${c.id}/close`, {
                      method: 'POST',
                      body: JSON.stringify({
                        expectedVersion: Number(c.version),
                        summaryNote: closeNote.value.trim() || 'Verified maintenance repair closed.'
                      })
                    })
                  );
                  if (r.ok) await loadActiveTabData();
                }
              })
            ])
          : null
      ])
    );
  }

  // Appointments section (confirm / reschedule with verified slots)
  if ((detail.appointments || []).length > 0) {
    const apptList = el('div', { className: 'list-stack', style: 'margin-bottom:12px' });
    for (const appt of detail.appointments) {
      const slotSelect =
        (detail.availableRescheduleSlots || []).length > 0
          ? el(
              'select',
              { className: 'field-select', 'aria-label': 'Verified reschedule slot' },
              detail.availableRescheduleSlots.map((s) =>
                el('option', {
                  value: s.id,
                  textContent: `${new Date(s.starts_at).toLocaleString()} – ${new Date(s.ends_at).toLocaleTimeString()}`
                })
              )
            )
          : null;

      apptList.append(
        el('div', { className: 'item-row' }, [
          el('div', { className: 'item-main' }, [
            el('div', {
              className: 'item-title',
              textContent: `${new Date(appt.starts_at).toLocaleString()} – ${new Date(appt.ends_at).toLocaleTimeString()}`
            }),
            el('span', { className: `status-badge ${appt.status}`, textContent: appt.status })
          ]),
          el('div', { className: 'item-actions' }, [
            appt.status === 'proposed'
              ? el('button', {
                  type: 'button',
                  className: 'btn-primary btn-sm',
                  textContent: t('confirmAppt'),
                  onClick: async () => {
                    const r = await runMutation(() =>
                      apiJson(`/api/portal/appointments/${appt.id}/respond`, {
                        method: 'POST',
                        body: JSON.stringify({
                          action: 'confirm',
                          expectedAppointmentVersion: Number(appt.version)
                        })
                      })
                    );
                    if (r.ok) await loadActiveTabData();
                  }
                })
              : null,
            slotSelect && ['proposed', 'confirmed'].includes(appt.status) ? slotSelect : null,
            slotSelect && ['proposed', 'confirmed'].includes(appt.status)
              ? el('button', {
                  type: 'button',
                  className: 'btn-secondary btn-sm',
                  textContent: t('rescheduleAppt'),
                  onClick: async () => {
                    const r = await runMutation(() =>
                      apiJson(`/api/portal/appointments/${appt.id}/respond`, {
                        method: 'POST',
                        body: JSON.stringify({
                          action: 'reschedule',
                          expectedAppointmentVersion: Number(appt.version),
                          newAvailabilitySlotId: slotSelect.value,
                          reason: 'Requested via portal'
                        })
                      })
                    );
                    if (r.ok) await loadActiveTabData();
                  }
                })
              : null
          ])
        ])
      );
    }
    children.push(el('h4', { style: 'margin:12px 0 8px', textContent: t('appointmentsHeading') }), apptList);
  }

  // Tenant verification / reopen / feedback controls
  if (!isManager) {
    const fbComment = el('input', {
      className: 'field-input',
      placeholder: 'Comment / reopen note',
      'data-testid': 'feedback-comment'
    });
    const fbRating = el(
      'select',
      { className: 'field-select', 'aria-label': 'Rating 1 to 5' },
      [5, 4, 3, 2, 1].map((n) => el('option', { value: String(n), textContent: `${n} ★` }))
    );
    const sendVerifyAction = async (action) => {
      if (action === 'reopen') {
        const r = await runMutation(() =>
          apiJson(`/api/portal/cases/${c.id}/reopen-dispute`, {
            method: 'POST',
            body: JSON.stringify({
              expectedVersion: Number(c.version),
              reason: fbComment.value.trim() || 'Tenant reopened case: issue not yet resolved.'
            })
          })
        );
        if (r.ok) await loadActiveTabData();
        return;
      }
      const r = await runMutation(() =>
        apiJson(`/api/portal/cases/${c.id}/verify`, {
          method: 'POST',
          body: JSON.stringify({
            action,
            expectedVersion: Number(c.version),
            rating: Number(fbRating.value),
            comment: fbComment.value.trim() || null
          })
        })
      );
      if (r.ok) await loadActiveTabData();
    };
    children.push(
      el('div', { className: 'card', style: 'padding:12px;background:#fbf9fe' }, [
        el('strong', { style: 'display:block;margin-bottom:8px;font-size:13px', textContent: t('verifyHeading') }),
        el('div', { className: 'toolbar', style: 'margin-bottom:8px' }, [fbComment, fbRating]),
        el('div', { className: 'item-actions' }, [
          c.status === 'awaiting_verification'
            ? el('button', { type: 'button', className: 'btn-primary btn-sm', textContent: t('verifyBtn'), onClick: () => sendVerifyAction('verify_resolution') })
            : null,
          ['awaiting_verification', 'resolved', 'closed', 'scheduled', 'in_progress'].includes(c.status)
            ? el('button', { type: 'button', className: 'btn-danger btn-sm', textContent: t('reopenBtn'), onClick: () => sendVerifyAction('reopen') })
            : null,
          el('button', { type: 'button', className: 'btn-secondary btn-sm', textContent: t('feedbackBtn'), onClick: () => sendVerifyAction('feedback') })
        ])
      ])
    );

    // Upload additional evidence
    const evInput = el('input', { type: 'file', accept: 'image/jpeg,image/png,image/webp,application/pdf', 'aria-label': t('uploadEvidence') });
    children.push(
      el('div', { className: 'toolbar', style: 'margin-top:8px' }, [
        evInput,
        el('button', {
          type: 'button',
          className: 'btn-secondary btn-sm',
          textContent: t('uploadEvidence'),
          onClick: async () => {
            const file = evInput.files?.[0];
            if (!file) return;
            const dataUrl = await new Promise((resolve, reject) => {
              const reader = new FileReader();
              reader.onload = () => resolve(String(reader.result));
              reader.onerror = () => reject(new Error('File read error'));
              reader.readAsDataURL(file);
            });
            const r = await runMutation(() =>
              apiJson(`/api/portal/cases/${c.id}/evidence`, {
                method: 'POST',
                body: JSON.stringify({ mimeType: file.type, dataBase64: dataUrl.split(',')[1] })
              })
            );
            if (r.ok) await loadActiveTabData();
          }
        })
      ])
    );
  }

  // Case messages thread (persisted in Postgres + synced live across clients!)
  const msgList = el('div', { className: 'msg-list', 'data-testid': 'case-messages' });
  if ((detail.messages || []).length === 0) {
    msgList.append(el('div', { className: 'empty-state', style: 'padding:12px', textContent: '—' }));
  } else {
    for (const m of detail.messages) {
      msgList.append(
        el('div', { className: `msg-bubble ${m.sender_user_id === state.session.profile.id ? 'self' : ''}` }, [
          el('small', { textContent: `${m.sender_role} · ${new Date(m.created_at).toLocaleTimeString()}` }),
          el('span', { textContent: m.body })
        ])
      );
    }
  }
  const msgInput = el('input', {
    className: 'field-input',
    placeholder: t('messagePlaceholder'),
    'data-testid': 'case-message-input'
  });
  const msgForm = el(
    'form',
    {
      className: 'toolbar',
      onSubmit: async (e) => {
        e.preventDefault();
        const body = msgInput.value.trim();
        if (!body) return;
        const r = await runMutation(() =>
          apiJson(`/api/portal/cases/${c.id}/messages`, {
            method: 'POST',
            body: JSON.stringify({ body })
          })
        );
        if (r.ok) {
          msgInput.value = '';
          await loadActiveTabData();
        }
      }
    },
    [
      msgInput,
      el('button', { type: 'submit', className: 'btn-primary btn-sm', textContent: t('sendMessage'), 'data-testid': 'case-message-send' })
    ]
  );

  // Timeline
  const timeline = el(
    'ul',
    { className: 'timeline-list', 'data-testid': 'case-timeline' },
    (detail.timeline || []).map((ev) =>
      el('li', {}, [
        el('strong', { textContent: `${ev.entity_type}: ${ev.from_status || 'new'} → ${ev.to_status}` }),
        el('div', { className: 'item-meta', textContent: `${ev.reason || ''} · ${new Date(ev.created_at).toLocaleString()}` })
      ])
    )
  );

  children.push(
    el('h4', { style: 'margin:12px 0 8px', textContent: t('messagesHeading') }),
    msgList,
    msgForm,
    el('h4', { style: 'margin:12px 0 8px', textContent: t('timelineHeading') }),
    timeline
  );

  return el('section', { className: 'card', 'data-testid': 'case-detail-panel' }, children);
}

function renderCasesBoard(container, isManager) {
  const data = state.casesData;
  const listWrap = el('div', { className: 'list-stack', 'data-testid': 'cases-list' });
  if (!data || data.items.length === 0) {
    listWrap.append(el('div', { className: 'empty-state', textContent: t('emptyCases') }));
  } else {
    for (const item of data.items) {
      listWrap.append(
        el('div', { className: `item-row ${state.selectedCaseId === item.id ? 'selected' : ''}` }, [
          el('div', { className: 'item-main' }, [
            el('div', { className: 'item-title', textContent: `${item.reference_code} · ${item.title}` }),
            el('div', {
              className: 'item-meta',
              textContent: `${item.property_code} · ${item.unit_code || '—'} · ${item.category} · ${item.urgency} · attachments: ${item.attachment_count}`
            })
          ]),
          el('div', { className: 'item-actions' }, [
            el('span', { className: `status-badge ${item.status}`, textContent: item.status }),
            el('button', {
              type: 'button',
              className: 'btn-secondary btn-sm',
              textContent: t('openDetail'),
              onClick: async () => {
                state.selectedCaseId = item.id;
                await loadActiveTabData();
              }
            })
          ])
        ])
      );
    }
  }

  const leftCard = el('section', { className: 'card' }, [
    el('div', { className: 'card-head' }, [
      el('h2', { textContent: isManager ? t('tabs').manager[1][1] : t('tabs').tenant[0][1] })
    ]),
    buildSearchToolbar(state.casesQuery, () => loadActiveTabData(), true),
    listWrap,
    data ? buildPagination(data.page, data.totalPages, data.total, (p) => { state.casesQuery.page = p; void loadActiveTabData(); }) : null
  ]);

  container.textContent = '';
  container.append(el('div', { className: 'split-grid' }, [leftCard, renderCaseDetailPanel(isManager)]));
}

function renderTenantCasesView(container) {
  renderCasesBoard(container, false);
}

function renderTenantReportView(container) {
  const symptoms = el('textarea', { className: 'field-textarea', required: true, maxlength: 4000, 'data-testid': 'report-symptoms' });
  const onset = el('input', { className: 'field-input', maxlength: 500, 'data-testid': 'report-onset' });
  const loc = el('input', { className: 'field-input', maxlength: 200, 'data-testid': 'report-location' });
  const access = el('input', { className: 'field-input', maxlength: 500, 'data-testid': 'report-access' });
  const photoInput = el('input', { type: 'file', accept: 'image/jpeg,image/png,image/webp' });
  const resultBox = el('div', {
    className: `notice-box ${state.lastReportResult?.route === 'emergency' ? 'emergency' : ''}`,
    hidden: !state.lastReportResult,
    textContent: state.lastReportResult?.message || '',
    'data-testid': 'report-result'
  });
  const dupBox = el('div', { className: 'card', hidden: true });

  photoInput.addEventListener('change', async () => {
    const f = photoInput.files?.[0];
    state.pendingPhoto = null;
    if (!f) return;
    const dataUrl = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(new Error('Read error'));
      reader.readAsDataURL(f);
    });
    state.pendingPhoto = { mimeType: f.type, dataBase64: dataUrl.split(',')[1] };
  });

  const submitReport = async (duplicateAction = 'prompt', duplicateOfComplaintId = null) => {
    const r = await runMutation(() =>
      apiJson('/api/portal/tenant/report', {
        method: 'POST',
        body: JSON.stringify({
          language: state.lang,
          symptoms: symptoms.value.trim(),
          onsetDescription: onset.value.trim() || null,
          locationInUnit: loc.value.trim() || null,
          accessPreferences: access.value.trim() || null,
          photo: state.pendingPhoto,
          duplicateAction,
          duplicateOfComplaintId
        })
      })
    );
    const msg = r.data?.userMessage || r.data?.error || t('stateConfirmed');
    state.lastReportResult = { route: r.data?.route || 'routine', message: msg };
    resultBox.hidden = false;
    resultBox.className = `notice-box ${r.data?.route === 'emergency' ? 'emergency' : ''}`;
    resultBox.textContent = msg;

    if (r.status === 409 && r.data?.duplicateCandidates?.[0]) {
      const cand = r.data.duplicateCandidates[0];
      dupBox.hidden = false;
      dupBox.textContent = '';
      dupBox.append(
        el('p', { textContent: r.data.userMessage }),
        el('div', { className: 'item-actions' }, [
          el('button', { type: 'button', className: 'btn-primary btn-sm', textContent: t('linkDuplicate'), onClick: () => submitReport('link', cand.complaintId) }),
          el('button', { type: 'button', className: 'btn-secondary btn-sm', textContent: t('createNewCase'), onClick: () => submitReport('create_new', null) })
        ])
      );
    } else if (r.ok) {
      dupBox.hidden = true;
      symptoms.value = '';
      onset.value = '';
      loc.value = '';
      access.value = '';
      state.pendingPhoto = null;
      state.selectedCaseId = r.data.complaintId;
    }
  };

  container.textContent = '';
  container.append(
    el('section', { className: 'card' }, [
      el('div', { className: 'card-head' }, [el('h2', { textContent: t('reportHeading') })]),
      resultBox,
      dupBox,
      el(
        'form',
        {
          className: 'form-grid',
          onSubmit: (e) => {
            e.preventDefault();
            void submitReport('prompt', null);
          }
        },
        [
          el('label', { className: 'form-label' }, [el('span', { textContent: t('symptomsLabel') }), symptoms]),
          el('div', { className: 'form-row-2' }, [
            el('label', { className: 'form-label' }, [el('span', { textContent: t('onsetLabel') }), onset]),
            el('label', { className: 'form-label' }, [el('span', { textContent: t('locationLabel') }), loc])
          ]),
          el('label', { className: 'form-label' }, [el('span', { textContent: t('accessLabel') }), access]),
          el('label', { className: 'form-label' }, [el('span', { textContent: t('photoLabel') }), photoInput]),
          el('div', {}, [
            el('button', { type: 'submit', className: 'btn-primary', textContent: t('submitReport'), 'data-testid': 'submit-report-btn' })
          ])
        ]
      )
    ])
  );
}

function renderTenantVoiceView(container) {
  const recCheckbox = el('input', { type: 'checkbox', className: 'toggle-input', checked: false });
  const callStatus = el('div', { className: 'notice-box', hidden: !state.pendingVoiceCall, 'data-testid': 'voice-call-result' });
  if (state.pendingVoiceCall) {
    callStatus.textContent = `Session ${state.pendingVoiceCall.sessionId} (${state.pendingVoiceCall.status}) · @poppy_ai`;
  }

  container.textContent = '';
  container.append(
    el('section', { className: 'card' }, [
      el('div', { className: 'card-head' }, [el('h2', { textContent: t('voiceHeading') })]),
      el('div', { className: 'notice-box', textContent: t('voiceDisclosure') }),
      el('label', { className: 'switch-row' }, [el('span', { textContent: t('recordingOptIn') }), recCheckbox]),
      callStatus,
      el('div', { className: 'item-actions', style: 'margin-top:14px' }, [
        el('button', {
          type: 'button',
          className: 'btn-primary',
          textContent: t('startAiCall'),
          'data-testid': 'call-ai-btn',
          onClick: async () => {
            const r = await runMutation(() =>
              apiJson('/api/portal/tenant/call-ai', {
                method: 'POST',
                body: JSON.stringify({ language: state.lang, recordingOptIn: recCheckbox.checked })
              })
            );
            if (r.ok) {
              state.pendingVoiceCall = r.data;
              renderTenantVoiceView(container);
            }
          }
        }),
        el('a', { className: 'btn-secondary', href: '/poppy-voice-call.html', style: 'text-decoration:none;display:inline-flex;align-items:center', textContent: t('openVoiceRoom') })
      ])
    ])
  );
}

function renderContractorInboxView(container) {
  const d = state.contractorData;
  const offersList = el('div', { className: 'list-stack', 'data-testid': 'contractor-offers' });
  const german = state.lang === 'de';
  const enablePhone = el('button',{type:'button',className:'btn-secondary',
    textContent:german ? 'Android für Aufgabenanrufe verbinden' : 'Connect Android for task calls',onClick:async() => {
      const r=await runMutation(() => apiJson('/api/portal/contractor/phone',{
        method:'POST',body:JSON.stringify({organizationId:state.session.organization.id})
      }));
      if (!r.ok) return;
      const dialog=el('dialog',{'aria-label':'Poppy Worker'},[
        el('h2',{textContent:'Poppy Worker · @'+r.data.handle}),
        el('p',{textContent:r.data.enrolled ? (german ? 'Mit Ihrem Passkey anmelden und Anrufe aktivieren.' : 'Sign in with your passkey and enable calls.') :
          (german ? 'In Poppy Worker den Benutzernamen und diesen einmaligen Code eingeben. Er gilt 15 Minuten.' :
          'Enter your username and this one-time code in Poppy Worker within 15 minutes. Then enable calls.')}),
        r.data.setupCode && el('input',{value:r.data.setupCode,readOnly:true,'aria-label':'Setup code',onClick:e=>e.target.select()}),
        el('button',{type:'button',textContent:german ? 'Schließen' : 'Close',onClick:()=>dialog.close()})
      ]);
      dialog.addEventListener('close',()=>dialog.remove(),{once:true});
      document.body.append(dialog);
      dialog.showModal();
    }});
  if (!d.pendingOffers || d.pendingOffers.length === 0) {
    offersList.append(el('div', { className: 'empty-state', textContent: '—' }));
  } else {
    for (const offer of d.pendingOffers) {
      offersList.append(
        el('div', { className: 'item-row' }, [
          el('div', { className: 'item-main' }, [
            el('div', { className: 'item-title', textContent: `${offer.trade} · ${offer.scope_summary}` }),
            el('div', { className: 'item-meta', textContent: `Round ${offer.offer_round} · expires ${new Date(offer.expires_at).toLocaleString()}` })
          ]),
          el('div', { className: 'item-actions' }, [
            el('button', {
              type: 'button',
              className: 'btn-primary btn-sm',
              textContent: t('acceptOffer'),
              'data-testid': `accept-offer-${offer.offer_id}`,
              onClick: async () => {
                const r = await runMutation(() =>
                  apiJson(`/api/portal/contractor/offers/${offer.offer_id}/respond`, {
                    method: 'POST',
                    body: JSON.stringify({
                      decision: 'accept',
                      expectedWorkOrderVersion: Number(offer.work_order_version),
                      availabilitySlotId: offer.availability_slot_id
                    })
                  })
                );
                if (r.ok) await loadActiveTabData();
              }
            }),
            el('button', {
              type: 'button',
              className: 'btn-danger btn-sm',
              textContent: t('declineOffer'),
              onClick: async () => {
                const r = await runMutation(() =>
                  apiJson(`/api/portal/contractor/offers/${offer.offer_id}/respond`, {
                    method: 'POST',
                    body: JSON.stringify({
                      decision: 'decline',
                      expectedWorkOrderVersion: Number(offer.work_order_version),
                      declineReason: 'Declined in contractor portal'
                    })
                  })
                );
                if (r.ok) await loadActiveTabData();
              }
            })
          ])
        ])
      );
    }
  }

  const woList = el('div', { className: 'list-stack', 'data-testid': 'contractor-work-orders' });
  if (!d.workOrders || d.workOrders.length === 0) {
    woList.append(el('div', { className: 'empty-state', textContent: t('emptyCases') }));
  } else {
    for (const wo of d.workOrders) {
      const compSummary = el('input', {
        className: 'field-input',
        placeholder: 'Completion summary (min 5 chars)',
        style: 'max-width:260px',
        'data-testid': `completion-summary-${wo.work_order_id}`
      });
      woList.append(
        el('div', { className: 'item-row' }, [
          el('div', { className: 'item-main' }, [
            el('div', { className: 'item-title', textContent: `${wo.reference_code} · ${wo.complaint_title}` }),
            el('div', { className: 'item-meta', textContent: `${wo.property_name} (${wo.postal_code} ${wo.city}) · Unit: ${wo.unit_code || '—'} · ${wo.trade}` }),
            el('div', {
              className: 'item-meta',
              textContent: wo.visible_access_instructions
                ? `Access: ${wo.visible_access_instructions}`
                : t('accessLocked')
            })
          ]),
          el('div', { className: 'item-actions' }, [
            el('span', { className: `status-badge ${wo.work_order_status}`, textContent: wo.work_order_status }),
            wo.work_order_status === 'scheduled'
              ? el('button', {
                  type: 'button',
                  className: 'btn-primary btn-sm',
                  textContent: t('startWork'),
                  onClick: async () => {
                    const r = await runMutation(() =>
                      apiJson(`/api/portal/contractor/work-orders/${wo.work_order_id}/execution`, {
                        method: 'POST',
                        body: JSON.stringify({
                          action: 'start_work',
                          expectedWorkOrderVersion: Number(wo.work_order_version)
                        })
                      })
                    );
                    if (r.ok) await loadActiveTabData();
                  }
                })
              : null,
            ['scheduled', 'in_progress'].includes(wo.work_order_status) ? compSummary : null,
            ['scheduled', 'in_progress'].includes(wo.work_order_status)
              ? el('button', {
                  type: 'button',
                  className: 'btn-secondary btn-sm',
                  textContent: t('submitCompletion'),
                  onClick: async () => {
                    const r = await runMutation(() =>
                      apiJson(`/api/portal/contractor/work-orders/${wo.work_order_id}/execution`, {
                        method: 'POST',
                        body: JSON.stringify({
                          action: 'submit_completion',
                          expectedWorkOrderVersion: Number(wo.work_order_version),
                          summary: compSummary.value.trim() || 'Repair completed and tested on site.'
                        })
                      })
                    );
                    if (r.ok) await loadActiveTabData();
                  }
                })
              : null
          ])
        ])
      );
    }
  }

  container.textContent = '';
  container.append(
    el('div', { className: 'notice-box', textContent: t('financeDeferred') }),
    el('section', { className: 'card' }, [
      el('div', { className: 'card-head' }, [el('h2', { textContent: t('offersHeading') }),enablePhone]),
      offersList
    ]),
    el('section', { className: 'card' }, [
      el('div', { className: 'card-head' }, [el('h2', { textContent: t('workOrdersHeading') })]),
      buildSearchToolbar(state.contractorQuery, () => loadActiveTabData(), false),
      woList,
      buildPagination(d.page, d.totalPages, d.workOrdersTotal, (p) => { state.contractorQuery.page = p; void loadActiveTabData(); })
    ])
  );
}

function renderContractorAvailabilityView(container) {
  const d = state.contractorData;
  const startInput = el('input', { className: 'field-input', type: 'datetime-local', required: true, value: '2026-12-10T09:00', 'data-testid': 'slot-start' });
  const endInput = el('input', { className: 'field-input', type: 'datetime-local', required: true, value: '2026-12-10T11:00', 'data-testid': 'slot-end' });

  const slotList = el('div', { className: 'list-stack', 'data-testid': 'availability-list' });
  for (const s of d.availabilitySlots || []) {
    slotList.append(
      el('div', { className: 'item-row' }, [
        el('div', { className: 'item-main' }, [
          el('div', { className: 'item-title', textContent: `${new Date(s.starts_at).toLocaleString()} – ${new Date(s.ends_at).toLocaleString()}` }),
          el('span', { className: `status-badge ${s.status === 'available' ? 'confirmed' : 'pending'}`, textContent: s.status })
        ]),
        s.status !== 'booked'
          ? el('button', {
              type: 'button',
              className: 'btn-secondary btn-sm',
              textContent: s.status === 'available' ? 'Mark unavailable' : 'Mark available',
              onClick: async () => {
                const r = await runMutation(() =>
                  apiJson(`/api/portal/contractor/availability/${s.id}`, {
                    method: 'PATCH',
                    body: JSON.stringify({
                      status: s.status === 'available' ? 'unavailable' : 'available',
                      expectedVersion: Number(s.version)
                    })
                  })
                );
                if (r.ok) await loadActiveTabData();
              }
            })
          : null
      ])
    );
  }

  container.textContent = '';
  container.append(
    el('section', { className: 'card' }, [
      el('div', { className: 'card-head' }, [el('h2', { textContent: t('addSlotHeading') })]),
      el(
        'form',
        {
          className: 'form-grid',
          onSubmit: async (e) => {
            e.preventDefault();
            const r = await runMutation(() =>
              apiJson('/api/portal/contractor/availability', {
                method: 'POST',
                body: JSON.stringify({
                  startsAt: new Date(startInput.value).toISOString(),
                  endsAt: new Date(endInput.value).toISOString()
                })
              })
            );
            if (r.ok) await loadActiveTabData();
          }
        },
        [
          el('div', { className: 'form-row-2' }, [
            el('label', { className: 'form-label' }, [el('span', { textContent: 'Start' }), startInput]),
            el('label', { className: 'form-label' }, [el('span', { textContent: 'End' }), endInput])
          ]),
          el('div', {}, [el('button', { type: 'submit', className: 'btn-primary', textContent: t('addSlotBtn'), 'data-testid': 'save-slot-btn' })])
        ]
      )
    ]),
    el('section', { className: 'card' }, [slotList])
  );
}

function renderManagerDashboardView(container) {
  const m = state.managerData;
  const sla = m.slaDashboard || {};
  const orgToggle = el('input', {
    type: 'checkbox',
    className: 'toggle-input',
    checked: Boolean(sla.autonomy_enabled),
    'data-testid': 'org-autonomy-switch'
  });
  orgToggle.addEventListener('change', async () => {
    const r = await runMutation(() =>
      apiJson('/api/portal/manager/organization/autonomy', {
        method: 'PATCH',
        body: JSON.stringify({ autonomyEnabled: orgToggle.checked })
      })
    );
    if (r.ok) await loadActiveTabData();
    else orgToggle.checked = !orgToggle.checked;
  });

  container.textContent = '';
  container.append(
    el('div', { className: 'metrics-grid' }, [
      el('div', { className: 'metric-tile' }, [el('span', { textContent: 'Open cases' }), el('strong', { textContent: String(sla.open_cases_count ?? 0) })]),
      el('div', { className: 'metric-tile alert' }, [el('span', { textContent: 'SLA breached / Emergency' }), el('strong', { textContent: `${sla.sla_breached_count ?? 0} / ${sla.open_emergency_count ?? 0}` })]),
      el('div', { className: 'metric-tile warn' }, [el('span', { textContent: 'Pending approvals / Dead letters' }), el('strong', { textContent: `${sla.pending_approvals_count ?? 0} / ${sla.open_dead_letters_count ?? 0}` })]),
      el('div', { className: 'metric-tile ok' }, [el('span', { textContent: 'Resolved cases' }), el('strong', { textContent: String(sla.resolved_cases_count ?? 0) })])
    ]),
    el('section', { className: 'card' }, [
      el('label', { className: 'switch-row' }, [
        el('div', {}, [
          el('strong', { textContent: t('orgAutonomyLabel') }),
          el('div', { className: 'item-meta', textContent: `Mode: ${m.activePolicy?.autonomy_mode || 'routine_preauthorized_only'} · Max preauth: ${m.activePolicy?.max_preauthorized_spend_cents ?? 0}c` })
        ]),
        orgToggle
      ]),
      el('div', { className: 'notice-box', textContent: t('financeDeferred') })
    ])
  );
}

function renderManagerCasesView(container) {
  renderCasesBoard(container, true);
}

function renderManagerExceptionsView(container) {
  const list = el('div', { className: 'list-stack', 'data-testid': 'exception-queue-list' });
  const items = state.managerData.exceptions || [];
  if (items.length === 0) {
    list.append(el('div', { className: 'empty-state', textContent: '—' }));
  } else {
    for (const ex of items) {
      list.append(
        el('div', { className: 'item-row' }, [
          el('div', { className: 'item-main' }, [
            el('div', { className: 'item-title', textContent: `${ex.approval_type} · ${ex.reference_code || ex.approval_id}` }),
            el('div', { className: 'item-meta', textContent: ex.request_summary })
          ]),
          el('div', { className: 'item-actions' }, [
            ex.approval_status === 'pending'
              ? el('button', {
                  type: 'button',
                  className: 'btn-primary btn-sm',
                  textContent: t('approveBtn'),
                  onClick: async () => {
                    const r = await runMutation(() =>
                      apiJson(`/api/portal/manager/approvals/${ex.approval_id}/decide`, {
                        method: 'POST',
                        body: JSON.stringify({ decision: 'approved', note: 'Approved in manager portal' })
                      })
                    );
                    if (r.ok) await loadActiveTabData();
                  }
                })
              : null,
            ex.approval_status === 'pending'
              ? el('button', {
                  type: 'button',
                  className: 'btn-danger btn-sm',
                  textContent: t('rejectBtn'),
                  onClick: async () => {
                    const r = await runMutation(() =>
                      apiJson(`/api/portal/manager/approvals/${ex.approval_id}/decide`, {
                        method: 'POST',
                        body: JSON.stringify({ decision: 'rejected', note: 'Rejected in manager portal' })
                      })
                    );
                    if (r.ok) await loadActiveTabData();
                  }
                })
              : null,
            ex.dead_letter_id && ex.dead_letter_status === 'open'
              ? el('button', {
                  type: 'button',
                  className: 'btn-secondary btn-sm',
                  textContent: t('replayBtn'),
                  onClick: async () => {
                    const r = await runMutation(() =>
                      apiJson(`/api/portal/manager/dead-letters/${ex.dead_letter_id}/replay`, { method: 'POST', body: '{}' })
                    );
                    if (r.ok) await loadActiveTabData();
                  }
                })
              : null
          ])
        ])
      );
    }
  }
  container.textContent = '';
  container.append(
    el('section', { className: 'card' }, [
      el('div', { className: 'card-head' }, [el('h2', { textContent: t('tabs').manager[2][1] })]),
      list
    ])
  );
}

function renderManagerPropertiesView(container) {
  const code = el('input', { className: 'field-input', placeholder: 'BER-305', required: true });
  const name = el('input', { className: 'field-input', placeholder: 'Property name', required: true });
  const street = el('input', { className: 'field-input', placeholder: 'Street & number', required: true });
  const postal = el('input', { className: 'field-input', placeholder: '10115', required: true });
  const city = el('input', { className: 'field-input', placeholder: 'Berlin', required: true });

  const propList = el('div', { className: 'list-stack' });
  for (const p of state.managerData.properties || []) {
    const unitCode = el('input', { className: 'field-input', placeholder: 'Unit e.g. 4C', style: 'max-width:140px' });
    propList.append(
      el('div', { className: 'item-row' }, [
        el('div', { className: 'item-main' }, [
          el('div', { className: 'item-title', textContent: `${p.property_code} · ${p.name}` }),
          el('div', { className: 'item-meta', textContent: `${p.street_address}, ${p.postal_code} ${p.city} · Units: ${(p.units || []).map((u) => u.unit_code).join(', ') || 'none'}` })
        ]),
        el('div', { className: 'item-actions' }, [
          unitCode,
          el('button', {
            type: 'button',
            className: 'btn-secondary btn-sm',
            textContent: '+ Unit',
            onClick: async () => {
              if (!unitCode.value.trim()) return;
              const r = await runMutation(() =>
                apiJson('/api/portal/manager/units', {
                  method: 'POST',
                  body: JSON.stringify({ propertyId: p.id, unitCode: unitCode.value.trim() })
                })
              );
              if (r.ok) await loadActiveTabData();
            }
          })
        ])
      ])
    );
  }

  container.textContent = '';
  container.append(
    el('section', { className: 'card' }, [
      el('div', { className: 'card-head' }, [el('h2', { textContent: t('tabs').manager[3][1] })]),
      el(
        'form',
        {
          className: 'form-grid',
          onSubmit: async (e) => {
            e.preventDefault();
            const r = await runMutation(() =>
              apiJson('/api/portal/manager/properties', {
                method: 'POST',
                body: JSON.stringify({
                  propertyCode: code.value.trim(),
                  name: name.value.trim(),
                  streetAddress: street.value.trim(),
                  postalCode: postal.value.trim(),
                  city: city.value.trim()
                })
              })
            );
            if (r.ok) await loadActiveTabData();
          }
        },
        [
          el('div', { className: 'form-row-2' }, [code, name, street, postal, city]),
          el('div', {}, [el('button', { type: 'submit', className: 'btn-primary btn-sm', textContent: '+ Property' })])
        ]
      )
    ]),
    el('section', { className: 'card' }, [propList])
  );
}

function renderManagerTeamView(container) {
  const email = el('input', { className: 'field-input', type: 'email', placeholder: 'invitee@example.test', required: true });
  const role = el(
    'select',
    { className: 'field-select' },
    ['tenant', 'contractor', 'manager'].map((r) => el('option', { value: r, textContent: r }))
  );
  const unit = el('select', {className:'field-select',required:true,'aria-label':'Tenant unit'}, [
    el('option', {value:'', textContent:state.lang === 'de' ? 'Wohneinheit wählen' : 'Choose tenant unit'}),
    ...(state.managerData.properties || []).flatMap(p => (p.units || []).map(u =>
      el('option', {value:u.id,textContent:p.property_code + ' · ' + u.unit_code})))
  ]);
  role.onchange = () => { unit.disabled = unit.hidden = role.value !== 'tenant'; };

  const membersList = el('div', { className: 'list-stack' });
  for (const mem of state.managerData.memberships || []) {
    membersList.append(
      el('div', { className: 'item-row' }, [
        el('div', { className: 'item-main' }, [
          el('div', { className: 'item-title', textContent: `${mem.full_name} (@${mem.username})` }),
          el('div', { className: 'item-meta', textContent: `${mem.email} · role: ${mem.role} · status: ${mem.status}` })
        ]),
        mem.user_id !== state.session.profile.id
          ? el('button', {
              type: 'button',
              className: 'btn-secondary btn-sm',
              textContent: mem.status === 'active' ? 'Suspend' : 'Activate',
              onClick: async () => {
                const r = await runMutation(() =>
                  apiJson(`/api/portal/manager/memberships/${mem.id}`, {
                    method: 'PATCH',
                    body: JSON.stringify({ status: mem.status === 'active' ? 'suspended' : 'active' })
                  })
                );
                if (r.ok) await loadActiveTabData();
              }
            })
          : null
      ])
    );
  }

  container.textContent = '';
  container.append(
    el('section', { className: 'card' }, [
      el('div', { className: 'card-head' }, [el('h2', { textContent: t('tabs').manager[4][1] })]),
      el(
        'form',
        {
          className: 'toolbar',
          onSubmit: async (e) => {
            e.preventDefault();
            const r = await runMutation(() =>
              apiJson('/api/portal/manager/invites', {
                method: 'POST',
                body: JSON.stringify({ email: email.value.trim(), role: role.value, ...(role.value === 'tenant' && {unitId:unit.value}) })
              })
            );
            if (r.ok) {
              const link = new URL('/portal/' + r.data.invite.role, location.origin);
              link.hash = new URLSearchParams({invite:r.data.inviteCode});
              const dialog = el('dialog', { 'aria-label':'Worker or tenant invitation' }, [
                el('p', {textContent:r.data.emailDelivered ? 'Invitation emailed.' : 'Share this private link with ' + r.data.invite.email + '.'}),
                el('input', { type:'text', readOnly:true, value:link.href, 'aria-label':'Private invitation link', onClick:e => e.target.select() }),
                el('button', {type:'button',textContent:state.lang === 'de' ? 'Schließen' : 'Close',onClick:() => dialog.close()})
              ]);
              dialog.addEventListener('close', () => dialog.remove(), {once:true});
              document.body.append(dialog);
              dialog.showModal();
              email.value = '';
              await fetchManagerOverview();
            }
          }
        },
        [email, role, unit, el('button', { type: 'submit', className: 'btn-primary btn-sm', textContent: 'Create invitation' })]
      )
    ]),
    el('section', { className: 'card' }, [membersList])
  );
}

function renderManagerVendorsView(container) {
  const list = el('div', { className: 'list-stack' });
  for (const v of state.managerData.vendors || []) {
    const german = state.lang === 'de';
    const skills = [
      ['plumbing','Plumbing','Sanitär'],['heating_hvac','Heating and cooling','Heizung und Klima'],
      ['electrical','Electrical','Elektro'],['locks_security','Locks and security','Schlüssel und Sicherheit'],
      ['appliances','Appliances','Haushaltsgeräte'],['general_maintenance','General maintenance','Hausmeisterdienst']
    ].map(([value,en,de]) => ({ value, label:german ? de : en,
      field:el('input',{type:'checkbox',checked:(v.trades || []).includes(value)}) }));
    const areas = el('input',{className:'field-input',value:(v.service_postal_prefixes || []).join(', ')});
    list.append(
      el('div', { className: 'item-row' }, [
        el('div', { className: 'item-main' }, [
          el('div', { className: 'item-title', textContent: `${v.company_name} (@${v.username})` }),
          el('details', {}, [
            el('summary',{textContent:german ? 'Gewerke und Einsatzgebiet' : 'Trades and service area'}),
            ...skills.map(s => el('label',{className:'switch-row'},[s.field,s.label])),
            el('label',{className:'form-label'},[german ? 'PLZ-Präfixe, durch Komma getrennt' : 'Postal prefixes, separated by commas',areas]),
            el('button',{type:'button',className:'btn-secondary',textContent:german ? 'Speichern' : 'Save assignments',onClick:async () => {
              const r = await runMutation(() => apiJson('/api/portal/manager/vendors/' + v.id,{
                method:'PATCH',body:JSON.stringify({isApproved:v.is_approved,expectedVersion:v.version,
                  trades:skills.filter(s=>s.field.checked).map(s=>s.value),
                  servicePostalPrefixes:areas.value.split(',').map(x=>x.trim()).filter(Boolean)})
              }));
              if (r.ok) await loadActiveTabData();
            }})
          ])
        ]),
        el('div', { className: 'item-actions' }, [
          el('span', { className: `status-badge ${v.is_approved ? 'confirmed' : 'escalated'}`, textContent: v.is_approved ? 'Approved' : 'Unapproved' }),
          el('button',{type:'button',className:'btn-secondary btn-sm',disabled:!v.is_approved,
            textContent:german ? 'Für Aufgabe anrufen' : 'Call about task',onClick:async event=>{
              const button=event.currentTarget;
              button.disabled=true;
              const r=await runMutation(()=>apiJson('/api/portal/manager/worker-call',{method:'POST',
                body:JSON.stringify({organizationId:state.session.organization.id,username:v.username})}));
              if (r.ok) button.textContent=german ? 'Anruf gesendet' : 'Call alert sent';
              else button.disabled=false;
            }}),
          el('button', {
            type: 'button',
            className: 'btn-secondary btn-sm',
            textContent: v.is_approved ? 'Suspend vendor' : 'Approve vendor',
            onClick: async () => {
              const r = await runMutation(() =>
                apiJson(`/api/portal/manager/vendors/${v.id}`, {
                  method: 'PATCH',
                  body: JSON.stringify({ isApproved: !v.is_approved, expectedVersion:v.version })
                })
              );
              if (r.ok) await loadActiveTabData();
            }
          })
        ])
      ])
    );
  }
  container.textContent = '';
  container.append(
    el('section', { className: 'card' }, [
      el('div', { className: 'card-head' }, [el('h2', { textContent: t('tabs').manager[5][1] })]),
      list
    ])
  );
}

function renderManagerPolicyView(container) {
  const pol = state.managerData.activePolicy || {};
  const modeSel = el(
    'select',
    { className: 'field-select' },
    ['routine_preauthorized_only', 'assist_only', 'disabled'].map((m) =>
      el('option', { value: m, selected: pol.autonomy_mode === m, textContent: m })
    )
  );
  const spendInput = el('input', { className: 'field-input', type: 'number', min: 0, max: 500000, value: String(pol.max_preauthorized_spend_cents ?? 0) });
  const emergSla = el('input', { className: 'field-input', type: 'number', min: 5, max: 240, value: String(pol.sla_emergency_minutes ?? 15) });
  const urgentSla = el('input', { className: 'field-input', type: 'number', min: 15, max: 1440, value: String(pol.sla_urgent_minutes ?? 120) });
  const routineSla = el('input', { className: 'field-input', type: 'number', min: 4, max: 720, value: String(pol.sla_routine_hours ?? 72) });

  container.textContent = '';
  container.append(
    el('section', { className: 'card' }, [
      el('div', { className: 'card-head' }, [el('h2', { textContent: t('tabs').manager[6][1] })]),
      el(
        'form',
        {
          className: 'form-grid',
          onSubmit: async (e) => {
            e.preventDefault();
            const r = await runMutation(() =>
              apiJson('/api/portal/manager/policy', {
                method: 'PATCH',
                body: JSON.stringify({
                  autonomyMode: modeSel.value,
                  maxPreauthorizedSpendCents: Number(spendInput.value),
                  slaEmergencyMinutes: Number(emergSla.value),
                  slaUrgentMinutes: Number(urgentSla.value),
                  slaRoutineHours: Number(routineSla.value)
                })
              })
            );
            if (r.ok) await loadActiveTabData();
          }
        },
        [
          el('div', { className: 'form-row-2' }, [
            el('label', { className: 'form-label' }, [el('span', { textContent: 'Autonomy mode' }), modeSel]),
            el('label', { className: 'form-label' }, [el('span', { textContent: 'Max preauthorized spend (cents)' }), spendInput]),
            el('label', { className: 'form-label' }, [el('span', { textContent: 'Emergency SLA (min)' }), emergSla]),
            el('label', { className: 'form-label' }, [el('span', { textContent: 'Urgent SLA (min)' }), urgentSla]),
            el('label', { className: 'form-label' }, [el('span', { textContent: 'Routine SLA (hours)' }), routineSla])
          ]),
          el('div', {}, [el('button', { type: 'submit', className: 'btn-primary', textContent: t('savePolicyBtn') })])
        ]
      )
    ])
  );
}

function renderManagerAuditView(container) {
  const a = state.auditData;
  const search = el('input', { className: 'field-input', type: 'search', value: state.auditQuery.q, placeholder: 'Filter audit action…' });
  const rows = (a.items || []).map((ev) =>
    el('tr', {}, [
      el('td', { textContent: new Date(ev.created_at).toLocaleString() }),
      el('td', { textContent: ev.actor_type }),
      el('td', { textContent: ev.action }),
      el('td', { textContent: ev.entity_type }),
      el('td', {}, [el('span', { className: `status-badge ${ev.outcome === 'succeeded' ? 'confirmed' : 'escalated'}`, textContent: ev.outcome })])
    ])
  );
  container.textContent = '';
  container.append(
    el('section', { className: 'card' }, [
      el('div', { className: 'card-head' }, [el('h2', { textContent: 'Audit' })]),
      el('div', { className: 'toolbar' }, [
        search,
        el('button', {
          type: 'button',
          className: 'btn-secondary btn-sm',
          textContent: 'Filter',
          onClick: () => {
            state.auditQuery.q = search.value.trim();
            state.auditQuery.page = 1;
            void loadActiveTabData();
          }
        })
      ]),
      el('div', { className: 'table-scroll' }, [
        el('table', { className: 'data-table' }, [
          el('thead', {}, [el('tr', {}, ['Time', 'Actor', 'Action', 'Entity', 'Outcome'].map((h) => el('th', { textContent: h })))]),
          el('tbody', {}, rows)
        ])
      ]),
      buildPagination(a.page, a.totalPages, a.total, (p) => { state.auditQuery.page = p; void loadActiveTabData(); })
    ])
  );
}

function renderManagerReportsView(container) {
  const r = state.reportsData;
  const ov = r?.overview || {};
  const dm = r?.derivedMetrics || {};
  const catRows = (r?.byCategory || []).map((row) =>
    el('tr', {}, [
      el('td', { textContent: row.category }),
      el('td', { textContent: String(row.total_cases) }),
      el('td', { textContent: String(row.open_cases) }),
      el('td', { textContent: String(row.closed_cases) }),
      el('td', { textContent: String(row.escalated_cases) }),
      el('td', { textContent: `${row.avg_resolution_minutes} min` }),
      el('td', { textContent: `${row.sla_met_count} / ${row.sla_missed_count}` })
    ])
  );
  container.textContent = '';
  container.append(
    el('div', { className: 'notice-box', textContent: t('financeDeferred') }),
    el('div', { className: 'metrics-grid' }, [
      el('div', { className: 'metric-tile' }, [el('span', { textContent: 'Total / Open Cases' }), el('strong', { textContent: `${ov.total_cases ?? 0} / ${ov.open_cases ?? 0}` })]),
      el('div', { className: 'metric-tile ok' }, [el('span', { textContent: 'Avg / Median Resolution' }), el('strong', { textContent: `${ov.avg_resolution_minutes ?? 0}m / ${ov.median_resolution_minutes ?? 0}m` })]),
      el('div', { className: 'metric-tile' }, [el('span', { textContent: 'SLA Compliance' }), el('strong', { textContent: dm.slaCompliancePct === null || dm.slaCompliancePct === undefined ? '—' : `${dm.slaCompliancePct}%` })]),
      el('div', { className: 'metric-tile warn' }, [el('span', { textContent: 'Reopened / Pending Exceptions' }), el('strong', { textContent: `${ov.reopened_cases_count ?? 0} (${dm.reopenRatePct ?? 0}%) / ${ov.pending_exceptions_count ?? 0}` })])
    ]),
    el('section', { className: 'card' }, [
      el('div', { className: 'card-head' }, [
        el('h2', { textContent: state.lang === 'de' ? 'Betriebsbericht nach Kategorie' : 'Operational Report by Category' }),
        el('a', {
          className: 'btn-secondary btn-sm',
          href: '/api/portal/manager/reports?format=csv',
          download: 'poppy-operational-report.csv',
          style: 'text-decoration:none;display:inline-flex;align-items:center',
          textContent: 'Export CSV'
        })
      ]),
      el('div', { className: 'table-scroll' }, [
        el('table', { className: 'data-table' }, [
          el('thead', {}, [el('tr', {}, ['Category', 'Total', 'Open', 'Closed', 'Escalated', 'Avg Resolution', 'SLA Met / Missed'].map((h) => el('th', { textContent: h })))]),
          el('tbody', {}, catRows)
        ])
      ])
    ])
  );
}

function renderNotificationsView(container) {
  const d = state.notificationsData;
  const p = d.preferences || {};
  const inApp = el('input', { type: 'checkbox', className: 'toggle-input', checked: Boolean(p.in_app_enabled) });
  const push = el('input', { type: 'checkbox', className: 'toggle-input', checked: Boolean(p.push_enabled) });
  const email = el('input', { type: 'checkbox', className: 'toggle-input', checked: Boolean(p.email_enabled) });
  const urgentOnly = el('input', { type: 'checkbox', className: 'toggle-input', checked: Boolean(p.urgent_only) });

  const nList = el('div', { className: 'list-stack', 'data-testid': 'notifications-list' });
  if (!d.notifications || d.notifications.length === 0) {
    nList.append(el('div', { className: 'empty-state', textContent: '—' }));
  } else {
    for (const n of d.notifications) {
      nList.append(
        el('div', { className: `item-row ${n.read_at ? '' : 'selected'}` }, [
          el('div', { className: 'item-main' }, [
            el('div', { className: 'item-title', textContent: n.title }),
            el('div', { className: 'item-meta', textContent: `${n.body} · ${new Date(n.created_at).toLocaleString()}` })
          ]),
          !n.read_at
            ? el('button', {
                type: 'button',
                className: 'btn-secondary btn-sm',
                textContent: 'Mark read',
                onClick: async () => {
                  const r = await runMutation(() => apiJson(`/api/portal/notifications/${n.id}/read`, { method: 'POST', body: '{}' }));
                  if (r.ok) await loadActiveTabData();
                }
              })
            : el('span', { className: 'status-badge confirmed', textContent: 'Read' })
        ])
      );
    }
  }

  container.textContent = '';
  container.append(
    el('section', { className: 'card' }, [
      el('div', { className: 'card-head' }, [
        el('h2', { textContent: `${t('prefsHeading')} (${d.unreadCount} unread)` }),
        el('button', {
          type: 'button',
          className: 'btn-secondary btn-sm',
          textContent: t('markAllRead'),
          onClick: async () => {
            const r = await runMutation(() => apiJson('/api/portal/notifications/all/read', { method: 'POST', body: '{}' }));
            if (r.ok) await loadActiveTabData();
          }
        })
      ]),
      el(
        'form',
        {
          className: 'form-grid',
          style: 'margin-bottom:16px',
          onSubmit: async (e) => {
            e.preventDefault();
            const r = await runMutation(() =>
              apiJson('/api/portal/preferences', {
                method: 'PATCH',
                body: JSON.stringify({
                  inAppEnabled: inApp.checked,
                  pushEnabled: push.checked,
                  emailEnabled: email.checked,
                  urgentOnly: urgentOnly.checked,
                  preferredLanguage: state.lang
                })
              })
            );
            if (r.ok) await loadActiveTabData();
          }
        },
        [
          el('label', { className: 'switch-row' }, [el('span', { textContent: 'In-app notifications' }), inApp]),
          el('label', { className: 'switch-row' }, [el('span', { textContent: 'Push notifications' }), push]),
          el('label', { className: 'switch-row' }, [el('span', { textContent: 'Email notifications' }), email]),
          el('label', { className: 'switch-row' }, [el('span', { textContent: 'Urgent / emergency only' }), urgentOnly]),
          el('div', {}, [el('button', { type: 'submit', className: 'btn-primary btn-sm', textContent: t('savePrefsBtn'), 'data-testid': 'save-prefs-btn' })])
        ]
      ),
      nList
    ])
  );
}

async function enterAuthenticatedPortal(sessionData) {
  state.session = sessionData;
  state.lang = sessionData.profile?.preferredLanguage === 'en' ? 'en' : 'de';
  $('authView').hidden = true;
  $('portalShell').hidden = false;
  $('profileName').textContent = sessionData.profile.fullName;
  $('profileOrg').textContent = sessionData.organization.name;
  $('profileAvatar').textContent = sessionData.profile.fullName
    .split(/\s+/)
    .map((x) => x[0] || '')
    .join('')
    .slice(0, 2)
    .toUpperCase();
  $('rolePill').textContent = t('roles')[sessionData.role] || sessionData.role;
  $('orgHeading').textContent = sessionData.organization.name;
  $('demoBanner').hidden = !sessionData.organization.isDemo;
  $('notifShortcutText').textContent = `🔔 ${sessionData.unreadNotifications || 0}`;

  applyStaticLabels();
  renderRoleNav();

  if (state.syncController) await state.syncController.unsubscribe();
  state.syncController = new PortalLiveSyncController({
    streamPath: sessionData.realtime?.streamPath || '/api/portal/stream',
    pollFallbackMs: sessionData.realtime?.pollFallbackMs || 5000,
    onCommittedChange: () => {
      void refreshSessionAndCurrentTab();
    },
    onReconnect: () => {
      void refreshSessionAndCurrentTab();
    },
    onStateChange: (connState) => updateSyncPill(connState)
  });
  state.syncController.start();

  await loadActiveTabData();
}

function showSignInView(errorMsg = '') {
  $('portalShell').hidden = true;
  $('authView').hidden = false;
  $('authPasswordWrap').hidden = !usePassword();
  applyStaticLabels();
  const errBox = $('authError');
  if (errorMsg) {
    errBox.hidden = false;
    errBox.textContent = errorMsg;
  } else {
    errBox.hidden = true;
  }
}

async function bootstrap() {
  const cfgRes = await apiJson('/api/auth/config');
  if (cfgRes.ok) state.authConfig = cfgRes.data;

  $('dismissBannerBtn').addEventListener('click', clearMutationBanner);

  $('authLangSelect').addEventListener('change', () => {
    state.lang = $('authLangSelect').value;
    applyStaticLabels();
  });

  $('portalLangSelect').addEventListener('change', async () => {
    state.lang = $('portalLangSelect').value;
    applyStaticLabels();
    $('rolePill').textContent = t('roles')[state.session.role] || state.session.role;
    renderRoleNav();
    const savePromise = apiJson('/api/portal/preferences', {
      method: 'PATCH',
      body: JSON.stringify({ preferredLanguage: state.lang })
    });
    await loadActiveTabData();
    await savePromise;
  });

  $('notifShortcutBtn').addEventListener('click', () => void selectTab('notifications'));

  $('signOutBtn').addEventListener('click', async () => {
    if (state.syncController) {
      await state.syncController.unsubscribe();
      state.syncController = null;
    }
    await fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' });
    state.session = null;
    state.casesData = null;
    state.selectedCaseDetail = null;
    state.contractorData = null;
    state.managerData = null;
    clearMutationBanner();
    showSignInView();
  });

  $('authStartForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const email = $('authEmail').value.trim().toLowerCase();
    if (usePassword()) {
      const res = await apiJson('/api/auth/password', {
        method: 'POST',
        body: JSON.stringify({ email, password: $('authPassword').value })
      });
      if (!res.ok) return showSignInView(res.data.error || 'Sign-in failed.');
      const sess = await portalSessionAfterLogin();
      if (!sess.ok) return showSignInView(sess.data.error || 'Portal access denied.');
      return enterAuthenticatedPortal(sess.data);
    }

    const res = await apiJson('/api/auth/email/start', {
      method: 'POST',
      body: JSON.stringify({ email })
    });
    if (!res.ok) return showSignInView(res.data.error || 'Could not start sign-in.');
    $('authVerifyForm').hidden = false;
    $('newHandleField').hidden = !inviteCode;
    if (res.data.devCode) $('authCode').value = res.data.devCode;
    $('authCode').focus();
  });

  $('authVerifyForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const email = $('authEmail').value.trim().toLowerCase();
    const code = $('authCode').value.trim();
    const derivedHandle = email
      .split('@')[0]
      .replace(/[^a-z0-9_]/g, '_')
      .slice(0, 20)
      .padEnd(3, '0');
    const res = await apiJson('/api/auth/email/verify', {
      method: 'POST',
      body: JSON.stringify({ email, code, handle: $('newHandle').value.trim() || derivedHandle })
    });
    if (res.status === 409 || res.data.needsHandle) {
      $('newHandleField').hidden = false;
      $('newHandle').focus();
      return showSignInView(res.data.error || 'Choose your username.');
    }
    if (!res.ok) return showSignInView(res.data.error || 'Invalid sign-in code.');
    const sess = await portalSessionAfterLogin();
    if (!sess.ok) return showSignInView(sess.data.error || 'No portal membership found for this email.');
    return enterAuthenticatedPortal(sess.data);
  });

  const existing = await apiJson('/api/portal/session');
  if (inviteCode) {
    showSignInView();
    $('authSub').textContent = state.lang === 'de' ? 'Melden Sie sich mit der eingeladenen E-Mail-Adresse an, um die Einladung anzunehmen.' : 'Sign in with the invited email address to accept this invitation.';
  } else if (existing.ok) {
    await enterAuthenticatedPortal(existing.data);
  } else {
    showSignInView();
  }
}

void bootstrap();
