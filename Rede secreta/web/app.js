import * as E2EE from './e2ee.bundle.js';

const API_BASE = '/api';
const STAFF_ROLES = new Set(['SUPER_ADMIN', 'ADMIN']);
const COMMUNITY_EMOJIS = ['❤️', '😂', '😮', '😢', '👍', '🔥', '👏'];
const state = {
  user: null,
  csrf: '',
  tab: 'community',
  messages: [],
  communityComments: {},
  expandedCommunityComments: new Set(),
  editingCommunityMessageId: null,
  editingCommunityComment: null,
  replyingCommunityComment: null,
  reauthLocked: false,
  notifications: [],
  mutedNotificationKinds: [],
  members: [],
  viewedProfileId: null,
  contacts: [],
  contactInvitations: [],
  latestContactInvitation: null,
  chats: [],
  activeChatId: null,
  chatMessages: [],
  replyTo: null,
  editingMessageId: null,
  ws: null,
  wsRetry: null,
  wsRetries: 0,
  overview: null,
  audit: [],
  invitations: [],
  applications: [],
  adminUsers: [],
  deletionRequests: [],
  latestInvitation: null,
  mfaSetup: null,
  emailVerificationToken: '',
  passwordResetToken: '',
  pendingAdminAction: null,
  audioContext: null,
  audioRecorder: null,
  audioStream: null,
  audioChunks: [],
  recordedAudio: null,
  recordedAudioUrl: null,
  discardAudioRecording: false,
  chatAudioUrls: new Map(),
  audioTimer: null,
  audioPlayedReported: new Set(),
  e2eeBundle: null,
  e2eeRecoveryKey: '',
  e2eePassword: '',
  e2eeDerivedKey: '',
  e2eeReadyPromise: null,
  e2eeSetupError: '',
  e2eeReauthorize: false,
  mediaAutoTried: new Set(),
  e2eeCheckedAt: {},
  activeChatKeys: null,
  pendingNativePush: null,
};

const $ = (selector) => document.querySelector(selector);
const escapeHtml = (value) => String(value ?? '')
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&#039;');

async function fetchJson(url, options = {}) {
  const method = (options.method || 'GET').toUpperCase();
  const headers = { ...(options.headers || {}) };
  const hasBody = options.body !== undefined && !(options.body instanceof FormData);
  if (hasBody && !headers['Content-Type']) headers['Content-Type'] = 'application/json';
  if (!['GET', 'HEAD'].includes(method) && state.csrf) headers['x-csrf-token'] = state.csrf;

  let response;
  try {
    response = await fetch(url, { ...options, method, credentials: 'include', headers });
  } catch (_networkError) {
    const error = new Error('Não foi possível ligar ao servidor. Verifique a ligação.');
    error.status = 0;
    error.code = 'NETWORK_ERROR';
    error.details = [];
    throw error;
  }
  const rawText = await response.text();
  let payload = {};
  if (rawText) {
    try { payload = JSON.parse(rawText); }
    catch { throw new Error('Não foi possível ler a resposta do servidor. Tente novamente.'); }
  }
  if (payload.csrf) state.csrf = payload.csrf;
  if (!response.ok) {
    const details = Array.isArray(payload.details)
      ? payload.details.map((item) => [item.campo, item.mensagem].filter(Boolean).join(': ')).filter(Boolean)
      : [];
    const message = payload.error || 'Não foi possível concluir o pedido.';
    const error = new Error(details.length ? `${message} — ${details.join('; ')}` : message);
    error.status = response.status;
    error.code = payload.code;
    error.details = details;
    error.mfaRequired = payload.mfa_required === true || payload.code === 'MFA_REQUIRED';
    throw error;
  }
  return payload;
}

function showError(element, message) {
  if (element) element.textContent = message || '';
}

function isStaff() {
  return (state.user?.roles || []).some((role) => STAFF_ROLES.has(role));
}

function initials(value) {
  const name = String(value || 'Membro').trim();
  return name.slice(0, 1).toLocaleUpperCase('pt-PT');
}

function setAvatar(element, emoji, name) {
  element.textContent = emoji || initials(name);
}

function playTone(kind) {
  const AudioContext = window.AudioContext || window.webkitAudioContext;
  if (!AudioContext) return;
  state.audioContext ||= new AudioContext();
  if (state.audioContext.state === 'suspended') state.audioContext.resume();
  const frequencies = { sent: 660, received: 880, notification: 520 };
  const oscillator = state.audioContext.createOscillator();
  const gain = state.audioContext.createGain();
  oscillator.type = 'sine';
  oscillator.frequency.value = frequencies[kind] || frequencies.notification;
  gain.gain.setValueAtTime(0.0001, state.audioContext.currentTime);
  gain.gain.exponentialRampToValueAtTime(0.07, state.audioContext.currentTime + 0.015);
  gain.gain.exponentialRampToValueAtTime(0.0001, state.audioContext.currentTime + 0.12);
  oscillator.connect(gain);
  gain.connect(state.audioContext.destination);
  oscillator.start();
  oscillator.stop(state.audioContext.currentTime + 0.13);
}

function renderUser() {
  const user = state.user;
  const name = user?.display_name || user?.username || 'Membro';
  const role = user?.roles?.includes('SUPER_ADMIN') ? 'Super administrador'
    : user?.roles?.includes('ADMIN') ? 'Administrador'
      : user?.roles?.includes('PRIVATE_CONTACT') ? 'Contacto privado'
        : user?.status === 'ACTIVE' ? 'Membro ativo' : 'Candidatura pendente';
  const isOfficialMember = user?.roles?.includes('MEMBER');

  $('#sidebar-name').textContent = name;
  $('#sidebar-role').innerHTML = user?.roles?.includes('SUPER_ADMIN')
    ? '<img class="super-admin-mark" src="/logo-mark.png" alt=""> Super administrador'
    : escapeHtml(role);
  setAvatar($('#user-avatar'), user?.avatar_emoji, name);
  setAvatar($('#topbar-avatar'), user?.avatar_emoji, name);
  setAvatar($('#compose-avatar'), user?.avatar_emoji, name);
  setAvatar($('#profile-avatar'), user?.avatar_emoji, name);
  $('#admin-nav').classList.toggle('hidden', !isStaff());
  document.querySelector('[data-tab="community"]').classList.toggle('hidden', !isOfficialMember);
  document.querySelector('[data-tab="members"]').classList.toggle('hidden', !isOfficialMember);

  const pending = user && user.status !== 'ACTIVE';
  $('#pending-view').classList.toggle('hidden', !pending);
  $('#active-workspace').classList.toggle('hidden', Boolean(pending));
  if (pending) {
    $('#pending-message').textContent = user.application_status === 'NEEDS_CLARIFICATION'
      ? 'A equipa pediu esclarecimentos sobre a sua candidatura. Aceda ao suporte indicado pelo administrador para responder.'
      : 'A sua candidatura foi recebida. A comunidade ficará disponível após a aprovação da equipa.';
    $('#resend-verification-button').classList.toggle('hidden', Boolean(user.email_verified_at || !user.email));
  }
}

function isValidAvatarEmoji(value) {
  const allowedEmojiCharacters = /^[\p{Extended_Pictographic}\p{Emoji_Modifier}\p{Regional_Indicator}\uFE0F\u200D\u20E3#*0-9]+$/u;
  const segmenter = new Intl.Segmenter('und', { granularity: 'grapheme' });
  const keycap = /^[#*0-9]\uFE0F?\u20E3$/u;
  const regionalIndicator = /^\p{Regional_Indicator}$/u;
  if (!value || value.length > 16 || !allowedEmojiCharacters.test(value)) return false;
  if ([...segmenter.segment(value)].length !== 1) return false;
  if (keycap.test(value)) return true;
  const codePoints = Array.from(value);
  return (codePoints.length === 2 && codePoints.every((character) => regionalIndicator.test(character)))
    || /\p{Extended_Pictographic}/u.test(value);
}

function renderShell() {
  const authenticated = Boolean(state.user);
  $('#auth-view').classList.toggle('hidden', authenticated);
  $('#workspace-view').classList.toggle('hidden', !authenticated);
  if (authenticated) renderUser();
  const nativePush = window.RedeSecretaAndroid;
  if (nativePush && typeof nativePush.onSessionChanged === 'function') {
    nativePush.onSessionChanged(state.user?.status === 'ACTIVE' ? state.user.id : '');
  }
}

function setTab(tab) {
  if (tab === 'admin' && !isStaff()) return;
  if (['community', 'members'].includes(tab) && !state.user?.roles?.includes('MEMBER')) tab = 'contacts';
  state.tab = tab;
  const labels = { community: 'Comunidade', members: 'Membros', contacts: 'Contactos', chats: 'Conversas', profile: 'O meu perfil', admin: 'Administração' };
  $('#page-title').textContent = labels[tab] || labels.community;
  document.querySelectorAll('.side-link[data-tab]').forEach((button) => {
    const active = button.dataset.tab === tab;
    button.classList.toggle('active', active);
    button.setAttribute('aria-current', active ? 'page' : 'false');
  });
  document.querySelectorAll('.view-panel[data-view]').forEach((panel) => {
    panel.classList.toggle('hidden', panel.dataset.view !== tab);
  });
  if (state.user?.status === 'ACTIVE') return loadTab(tab);
}

async function loadTab(tab) {
  if (tab === 'community') await loadCommunity();
  else if (tab === 'members') await loadMembers();
  else if (tab === 'contacts') await loadContacts();
  else if (tab === 'chats') {
    await loadChats();
    if (state.activeChatId) await loadChatMessages(state.activeChatId);
  }
  else if (tab === 'profile') await loadProfile();
  else if (tab === 'admin') await loadAdmin();
}

async function refreshSession() {
  const result = await fetchJson(`${API_BASE}/auth/me`);
  state.user = result.user;
  state.csrf = result.csrf || state.csrf;
  if (result.reauth_required) showReauthLock(result.user.mfa_enabled);
  else hideReauthLock();
  renderShell();
  setTab(isStaff() ? 'admin' : state.user.roles?.includes('PRIVATE_CONTACT') ? 'contacts' : 'community');
  connectChatSocket();
  loadNotificationCenter().catch(() => {});
  if (!state.reauthLocked) ensureE2eeReady().catch(() => {});
  if (state.pendingNativePush) {
    const target = state.pendingNativePush;
    state.pendingNativePush = null;
    window.setTimeout(() => {
      handleNativePushOpen(target).catch((error) => showError($('#auth-global-error'), error.message));
    }, 0);
  }
}

async function loadSession() {
  try {
    await refreshSession();
  } catch (error) {
    if (error.code === 'REAUTH_REQUIRED') {
      try {
        const status = await fetchJson(`${API_BASE}/auth/reauth/status`);
        showReauthLock(status.mfa_enabled);
      } catch (_) {
        showReauthLock(false);
      }
      return;
    }
    if (error.status === 401) {
      state.user = null;
          state.csrf = '';
      renderShell();
      return;
    }
    showError($('#auth-global-error'), error.message);
  }
}

async function handleLogin(event) {
  event.preventDefault();
  const button = $('#login-form button[type="submit"]');
  const errorEl = $('#login-error');
  const totpInput = $('#login-totp');
  const body = {
    username: $('#login-username').value.trim(),
    password: $('#login-password').value,
  };
  if (!$('#login-totp-field').classList.contains('hidden')) body.totp = totpInput.value.trim();

  showError(errorEl, '');
  button.disabled = true;
  try {
    await fetchJson(`${API_BASE}/auth/login`, { method: 'POST', body: JSON.stringify(body) });
    state.e2eePassword = body.password;
    window.setTimeout(() => { state.e2eePassword = ''; state.e2eeDerivedKey = ''; }, 60000);
    await refreshSession();
    $('#login-form').reset();
    $('#login-totp-field').classList.add('hidden');
    $('#login-totp').required = false;
  } catch (error) {
    if (error.mfaRequired) {
      $('#login-totp-field').classList.remove('hidden');
      $('#login-totp').required = true;
      totpInput.focus();
      showError(errorEl, 'Confirme a sua identidade. Introduza o código de 6 dígitos.');
    } else {
      showError(errorEl, error.message);
    }
  } finally {
    button.disabled = false;
  }
}

async function handleRegister(event) {
  event.preventDefault();
  const form = event.currentTarget;
  showError($('#register-error'), '');
  $('#register-status').classList.add('hidden');
  const payload = {
    invite_code: $('#register-invite').value.trim(),
    username: $('#register-username').value.trim(),
    password: $('#register-password').value,
    display_name: $('#register-display-name').value.trim(),
    email: $('#register-email').value.trim(),
    avatar_emoji: $('#register-avatar-emoji').value,
    full_name: $('#register-full-name').value.trim(),
    phone: $('#register-phone').value.trim(),
    branch: $('#register-branch').value.trim(),
    military_region: $('#register-region').value.trim(),
    grade_category: $('#register-grade').value.trim(),
    rank: $('#register-rank').value.trim(),
    eligibility_confirmed: $('#register-eligibility').checked,
  };
  try {
    const result = await fetchJson(`${API_BASE}/auth/register`, { method: 'POST', body: JSON.stringify(payload) });
    $('#register-status').textContent = result.message || 'Candidatura enviada. Aguarde a análise da equipa.';
    $('#register-status').classList.remove('hidden');
    form.reset();
  } catch (error) {
    showError($('#register-error'), error.message);
  }
}

async function handleContactRegister(event) {
  event.preventDefault();
  const form = event.currentTarget;
  showError($('#contact-register-error'), '');
  $('#contact-register-status').classList.add('hidden');
  const button = form.querySelector('button[type="submit"]');
  button.disabled = true;
  try {
    const result = await fetchJson(`${API_BASE}/auth/contact/register`, {
      method: 'POST',
      body: JSON.stringify({
        invite_code: $('#contact-register-invite').value.trim(),
        username: $('#contact-register-username').value.trim(),
        display_name: $('#contact-register-display-name').value.trim(),
        password: $('#contact-register-password').value,
        avatar_emoji: $('#contact-register-avatar-emoji').value,
      }),
    });
    $('#contact-register-status').textContent = `${result.message} A conta não acede à comunidade oficial.`;
    $('#contact-register-status').classList.remove('hidden');
    form.reset();
  } catch (error) {
    showError($('#contact-register-error'), error.message);
  } finally {
    button.disabled = false;
  }
}

function showLoginForm() {
  $('#login-form').classList.remove('hidden');
  $('#register-form').classList.add('hidden');
  $('#forgot-password-form').classList.add('hidden');
  $('#password-reset-form').classList.add('hidden');
  $('#email-verification-form').classList.add('hidden');
  $('#password-reset-form button[type="submit"]').classList.remove('hidden');
  $('#email-verification-form button[type="submit"]').classList.remove('hidden');
  $('#forgot-password-open').classList.remove('hidden');
  $('#auth-mode-login').classList.remove('hidden');
  $('#auth-mode-register').classList.remove('hidden');
  switchAuthMode('login');
}

function openForgotPassword() {
  $('#login-form').classList.add('hidden');
  $('#register-form').classList.add('hidden');
  $('#forgot-password-form').classList.remove('hidden');
  $('#password-reset-form').classList.add('hidden');
  $('#email-verification-form').classList.add('hidden');
  $('#forgot-password-open').classList.add('hidden');
  $('#auth-mode-login').classList.add('hidden');
  $('#auth-mode-register').classList.add('hidden');
  $('#auth-title').textContent = 'Recuperar senha';
  $('#auth-description').textContent = 'Receba uma ligação segura no seu email confirmado.';
}

async function requestPasswordReset(event) {
  event.preventDefault();
  showError($('#forgot-password-error'), '');
  $('#forgot-password-success').classList.add('hidden');
  const button = event.currentTarget.querySelector('button[type="submit"]');
  button.disabled = true;
  try {
    const result = await fetchJson(`${API_BASE}/auth/password/forgot`, {
      method: 'POST',
      body: JSON.stringify({ email: $('#forgot-password-email').value.trim() }),
    });
    $('#forgot-password-success').textContent = result.message;
    $('#forgot-password-success').classList.remove('hidden');
  } catch (error) {
    showError($('#forgot-password-error'), error.message);
  } finally {
    button.disabled = false;
  }
}

async function resetPassword(event) {
  event.preventDefault();
  showError($('#password-reset-error'), '');
  $('#password-reset-success').classList.add('hidden');
  const password = $('#password-reset-new').value;
  if (password !== $('#password-reset-confirm').value) {
    showError($('#password-reset-error'), 'As senhas não coincidem.');
    return;
  }
  const button = event.currentTarget.querySelector('button[type="submit"]');
  button.disabled = true;
  try {
    await fetchJson(`${API_BASE}/auth/password/reset`, {
      method: 'POST',
      body: JSON.stringify({ token: state.passwordResetToken, password }),
    });
    state.passwordResetToken = '';
    $('#password-reset-form').reset();
    $('#password-reset-success').textContent = 'Senha alterada. Todas as sessões anteriores foram encerradas.';
    $('#password-reset-success').classList.remove('hidden');
    $('#password-reset-form button[type="submit"]').classList.add('hidden');
  } catch (error) {
    showError($('#password-reset-error'), error.message);
  } finally {
    button.disabled = false;
  }
}

async function verifyEmail(event) {
  event.preventDefault();
  showError($('#email-verification-error'), '');
  $('#email-verification-success').classList.add('hidden');
  const button = event.currentTarget.querySelector('button[type="submit"]');
  button.disabled = true;
  try {
    await fetchJson(`${API_BASE}/auth/email/verify`, {
      method: 'POST',
      body: JSON.stringify({ token: state.emailVerificationToken }),
    });
    state.emailVerificationToken = '';
    $('#email-verification-success').textContent = 'Email confirmado. Já pode iniciar sessão e recuperar a senha por este endereço.';
    $('#email-verification-success').classList.remove('hidden');
    button.classList.add('hidden');
  } catch (error) {
    showError($('#email-verification-error'), error.message);
  } finally {
    button.disabled = false;
  }
}

async function resendVerification() {
  showError($('#pending-email-error'), '');
  $('#pending-email-success').classList.add('hidden');
  const button = $('#resend-verification-button');
  button.disabled = true;
  try {
    const result = await fetchJson(`${API_BASE}/auth/email/resend`, { method: 'POST', body: '{}' });
    $('#pending-email-success').textContent = result.sent
      ? 'Enviámos uma nova ligação de confirmação para o seu email.'
      : result.message || 'Aguarde antes de pedir outra ligação de confirmação.';
    $('#pending-email-success').classList.remove('hidden');
  } catch (error) {
    showError($('#pending-email-error'), error.message);
  } finally {
    button.disabled = false;
  }
}

async function doLogout() {
  try {
    await fetchJson(`${API_BASE}/auth/logout`, { method: 'POST' });
  } catch (error) {
    if (error.status !== 401) showError($('#auth-global-error'), `A sessão será terminada neste dispositivo. ${error.message}`);
  } finally {
    if (state.ws) {
      state.ws.onclose = null;
      state.ws.close();
      state.ws = null;
    }
    clearTimeout(state.wsRetry);
    state.wsRetry = null;
    state.user = null;
    state.csrf = '';
    state.tab = 'community';
    state.notifications = [];
    state.communityComments = {};
    state.expandedCommunityComments.clear();
    $('#notifications-panel').classList.add('hidden');
    $('#notifications-button').setAttribute('aria-expanded', 'false');
    renderNotificationCenter();
    renderShell();
    $('#login-form').reset();
  }
}

function formatDate(value) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : new Intl.DateTimeFormat('pt-PT', {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(date);
}

function renderCommunityReactions(reactions, messageId, commentId = null) {
  return COMMUNITY_EMOJIS.map((emoji) => {
    const reaction = reactions.find((item) => item.emoji === emoji);
    const target = commentId
      ? `data-community-comment-reaction="${escapeHtml(commentId)}"`
      : `data-community-message-reaction="${escapeHtml(messageId)}"`;
    const commentTarget = commentId ? `data-message-id="${escapeHtml(messageId)}"` : '';
    return `<button class="feed-reaction${reaction?.mine ? ' mine' : ''}" type="button" ${target} ${commentTarget} data-emoji="${emoji}" aria-label="Reagir com ${emoji}" aria-pressed="${Boolean(reaction?.mine)}">${emoji}${reaction?.count ? ` <span>${Number(reaction.count)}</span>` : ''}</button>`;
  }).join('');
}

function renderCommunityReactionPeople(reactions) {
  const groups = reactions.filter((reaction) => reaction.count > 0 && reaction.people?.length);
  if (!groups.length) return '';
  return `<details class="feed-reaction-people"><summary>Ver quem reagiu</summary><ul>${groups.map((reaction) =>
    `<li><strong>${escapeHtml(reaction.emoji)} ${Number(reaction.count)}</strong><span>${reaction.people.map((person) => escapeHtml(person.display_name)).join(', ')}</span></li>`,
  ).join('')}</ul></details>`;
}

function renderCommunityComments(message) {
  const entry = state.communityComments[message.id] || { items: [], loaded: false, has_more: false };
  const visibleItems = entry.items.filter((comment) => !comment.deleted);
  const renderComment = (comment, nested = false) => {
    const editing = state.editingCommunityComment?.commentId === comment.id;
    const own = comment.author.id === state.user?.id;
    const canModerate = (state.user?.roles || []).some((role) => ['SUPER_ADMIN', 'ADMIN', 'MODERATOR'].includes(role));
    const replyQuote = comment.reply_to && !/removid[oa]/i.test(comment.reply_to.snippet || '')
      ? `<div class="community-comment-quote">Respondendo a ${escapeHtml(comment.reply_to.author)}${comment.reply_to.snippet ? `: ${escapeHtml(comment.reply_to.snippet)}` : ''}</div>`
      : '';
    const content = editing
      ? `<form class="community-comment-edit" data-save-community-comment="${escapeHtml(comment.id)}" data-message-id="${escapeHtml(message.id)}"><textarea name="body" maxlength="4000" required>${escapeHtml(comment.body || '')}</textarea><div class="inline-alert" data-community-comment-edit-error role="alert"></div><div><button class="button button-primary" type="submit">Guardar</button><button class="button button-quiet" type="button" data-cancel-community-comment>Cancelar</button></div></form>`
      : `<p>${escapeHtml(comment.body || '')}</p>`;
    const actions = comment.deleted ? '' : `<div class="community-comment-tools">
      ${own ? `<button type="button" data-start-edit-community-comment="${escapeHtml(comment.id)}" data-message-id="${escapeHtml(message.id)}">Editar</button>` : ''}
      ${own || canModerate ? `<button type="button" data-delete-community-comment="${escapeHtml(comment.id)}" data-message-id="${escapeHtml(message.id)}">Eliminar</button>` : ''}
      ${!nested ? `<button type="button" data-reply-community-comment="${escapeHtml(comment.id)}" data-message-id="${escapeHtml(message.id)}" data-author="${escapeHtml(comment.author.display_name)}">Responder</button>` : ''}
    </div>`;
    return `<article class="community-comment${nested ? ' is-reply' : ''}" data-community-comment="${escapeHtml(comment.id)}">
      <div class="community-comment-meta"><span class="avatar">${escapeHtml(comment.author.avatar_emoji || initials(comment.author.display_name))}</span><strong>${escapeHtml(comment.author.display_name)}</strong><time datetime="${escapeHtml(comment.created_at)}">${escapeHtml(formatDate(comment.created_at))}</time>${comment.edited_at ? '<span>Editado</span>' : ''}</div>
      ${replyQuote}${content}
      ${comment.deleted ? '' : `<div class="feed-reactions">${renderCommunityReactions(comment.reactions || [], message.id, comment.id)}</div>${renderCommunityReactionPeople(comment.reactions || [])}`}
      ${actions}
    </article>`;
  };
  const items = visibleItems.filter((comment) => !comment.reply_to).map((comment) => {
    const replies = visibleItems.filter((item) => item.reply_to?.id === comment.id);
    return `${renderComment(comment)}${replies.map((reply) => renderComment(reply, true)).join('')}`;
  }).join('');
  const orphanReplies = visibleItems.filter((comment) => comment.reply_to && !visibleItems.some((item) => item.id === comment.reply_to.id));
  const orphanItems = orphanReplies.map((reply) => renderComment(reply, true)).join('');
  const expanded = state.expandedCommunityComments.has(message.id);
  const reply = state.replyingCommunityComment?.messageId === message.id ? state.replyingCommunityComment : null;
  return `<section class="community-comments">
    <button class="text-button community-comments-toggle" type="button" data-toggle-community-comments="${escapeHtml(message.id)}" aria-expanded="${expanded}">${Number(message.comment_count || 0)} comentários · ${expanded ? 'Ocultar' : 'Ver'}</button>
    <div class="community-comments-panel${expanded ? '' : ' hidden'}" data-community-comments-panel="${escapeHtml(message.id)}">
      ${(items + orphanItems) || (entry.loaded ? '<p class="community-comments-empty">Ainda não há comentários.</p>' : '')}
      ${entry.has_more ? `<button class="button button-quiet community-more-comments" type="button" data-more-community-comments="${escapeHtml(message.id)}">Carregar comentários anteriores</button>` : ''}
      <form class="community-comment-compose" data-create-community-comment="${escapeHtml(message.id)}">
        ${reply ? `<div class="community-replying">Respondendo a ${escapeHtml(reply.author)}<button type="button" class="text-button" data-cancel-community-reply>Cancelar</button></div>` : ''}
        <textarea name="body" maxlength="4000" rows="2" placeholder="${reply ? 'Escreva uma resposta…' : 'Escreva um comentário…'}" required></textarea>
        <div class="inline-alert" data-community-comment-error role="alert"></div>
        <input type="hidden" name="parent_id" value="${escapeHtml(reply?.parentId || '')}">
        <button class="button button-quiet" type="submit">Enviar</button>
      </form>
    </div>
  </section>`;
}

function renderMessages() {
  const container = $('#community-list');
  const visibleMessages = state.messages.filter((message) => !message.deleted);
  if (!visibleMessages.length) {
    container.innerHTML = '<div class="empty-state">Ainda não há mensagens na comunidade.<br>Inicie a conversa com uma atualização.</div>';
    return;
  }
  container.innerHTML = visibleMessages.map((message) => {
    const author = message.author?.display_name || 'Membro';
    const body = message.body || '';
    const own = message.author?.id === state.user?.id;
    const canModerate = (state.user?.roles || []).some((role) => ['SUPER_ADMIN', 'ADMIN', 'MODERATOR'].includes(role));
    const editing = state.editingCommunityMessageId === message.id;
    const messageBody = editing
      ? `<form class="community-message-edit" data-save-community-message="${escapeHtml(message.id)}"><textarea maxlength="4000" required>${escapeHtml(message.body || '')}</textarea><div><button class="button button-primary" type="submit">Guardar</button><button class="button button-quiet" type="button" data-cancel-community-message>Cancelar</button></div></form>`
      : `<p class="feed-body">${escapeHtml(body)}</p>`;
    const actions = !message.deleted && (own || canModerate)
      ? `<div class="feed-actions"><button type="button" data-start-edit-community-message="${escapeHtml(message.id)}">Editar</button><button type="button" data-delete-community-message="${escapeHtml(message.id)}">Eliminar</button></div>`
      : '';
    return `<article class="feed-card" id="community-message-${escapeHtml(message.id)}" data-community-message="${escapeHtml(message.id)}">
        <div class="feed-meta"><button class="feed-profile-trigger" type="button" data-open-member-profile="${escapeHtml(message.author?.id)}" aria-label="Abrir perfil de ${escapeHtml(author)}"><span class="avatar">${escapeHtml(message.author?.avatar_emoji || initials(author))}</span></button>
      <button class="feed-author feed-profile-name" type="button" data-open-member-profile="${escapeHtml(message.author?.id)}">${escapeHtml(author)}</button>
      <time class="feed-time" datetime="${escapeHtml(message.created_at)}">${escapeHtml(formatDate(message.created_at))}</time></div>
      ${messageBody}${actions}
      ${message.deleted ? '' : `<div class="feed-reactions">${renderCommunityReactions(message.reactions || [], message.id)}</div>${renderCommunityReactionPeople(message.reactions || [])}${renderCommunityComments(message)}`}
    </article>`;
  }).join('');
}

async function loadCommunity() {
  showError($('#community-error'), '');
  try {
    const result = await fetchJson(`${API_BASE}/community/messages?limit=30`);
    state.messages = result.messages || [];
    renderMessages();
  } catch (error) {
    showError($('#community-error'), error.message);
  }
}

function renderNotificationCenter() {
  const count = state.notifications.filter((item) => !item.read_at).length;
  $('#notifications-count').textContent = count > 99 ? '99+' : String(count);
  $('#notifications-count').classList.toggle('hidden', count === 0);
  document.querySelectorAll('[data-notification-muted]').forEach((input) => {
    input.checked = state.mutedNotificationKinds.includes(input.dataset.notificationMuted);
  });
  const container = $('#notifications-list');
  container.innerHTML = state.notifications.length
    ? state.notifications.map((item) => `<button class="notification-item${item.read_at ? '' : ' unread'}" type="button" data-open-notification="${escapeHtml(item.id)}">
        <strong>${escapeHtml(item.title)}</strong>${item.body ? `<span>${escapeHtml(item.body)}</span>` : ''}<time datetime="${escapeHtml(item.created_at)}">${escapeHtml(formatDate(item.created_at))}</time>
      </button>`).join('')
    : '<p class="notification-empty">Sem notificações.</p>';
}

async function loadNotificationCenter() {
  const result = await fetchJson(`${API_BASE}/notifications`);
  state.notifications = result.notifications || [];
  state.mutedNotificationKinds = result.preferences?.muted_kinds || [];
  renderNotificationCenter();
}

async function openNotification(id) {
  const item = state.notifications.find((notification) => notification.id === id);
  if (!item) return;
  if (!item.read_at) {
    await fetchJson(`${API_BASE}/notifications/${encodeURIComponent(id)}/read`, { method: 'POST', body: '{}' });
    item.read_at = new Date().toISOString();
  }
  renderNotificationCenter();
  $('#notifications-panel').classList.add('hidden');
  $('#notifications-button').setAttribute('aria-expanded', 'false');
  if (item.meta?.target_type === 'community' && item.meta?.target_id) {
    await setTab('community');
    document.getElementById(`community-message-${item.meta.target_id}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }
}

async function loadCommunityComments(messageId, before = null) {
  const entry = state.communityComments[messageId] || { items: [], loaded: false, has_more: false };
  const params = new URLSearchParams({ limit: '30' });
  if (before) params.set('before', String(before));
  const result = await fetchJson(`${API_BASE}/community/messages/${encodeURIComponent(messageId)}/comments?${params}`);
  const items = before ? [...(result.comments || []), ...entry.items] : (result.comments || []);
  state.communityComments[messageId] = { items, loaded: true, has_more: result.has_more, next_before: result.next_before };
  renderMessages();
}

async function createCommunityComment(event) {
  event.preventDefault();
  const form = event.target.closest('[data-create-community-comment]');
  if (!form) return;
  const messageId = form.dataset.createCommunityComment;
  const textarea = form.querySelector('textarea[name="body"]');
  const parentInput = form.querySelector('input[name="parent_id"]');
  const submit = form.querySelector('button[type="submit"]');
  const errorElement = form.querySelector('[data-community-comment-error]');
  const body = textarea?.value.trim() || '';
  if (!body) {
    textarea?.focus();
    showError(errorElement, parentInput?.value ? 'Escreva uma resposta antes de enviar.' : 'Escreva um comentário antes de enviar.');
    return;
  }
  if (body.length > 4000) {
    showError(errorElement, parentInput?.value ? 'A resposta não pode ultrapassar 4000 caracteres.' : 'O comentário não pode ultrapassar 4000 caracteres.');
    return;
  }
  submit.disabled = true;
  submit.textContent = parentInput?.value ? 'A enviar resposta…' : 'A enviar comentário…';
  showError(errorElement, '');
  try {
    const result = await fetchJson(`${API_BASE}/community/messages/${encodeURIComponent(messageId)}/comments`, {
      method: 'POST',
      body: JSON.stringify({
        client_id: crypto.randomUUID(),
        body,
        ...(parentInput?.value ? { parent_id: parentInput.value } : {}),
      }),
    });
    const entry = state.communityComments[messageId] || { items: [], loaded: true, has_more: false };
    const alreadyKnown = entry.items.some((item) => item.id === result.comment.id);
    if (!alreadyKnown) entry.items.push(result.comment);
    state.communityComments[messageId] = { ...entry, loaded: true };
    const message = state.messages.find((item) => item.id === messageId);
    if (message) message.comment_count = Number(message.comment_count || 0) + (result.duplicate || alreadyKnown ? 0 : 1);
    state.expandedCommunityComments.add(messageId);
    state.replyingCommunityComment = null;
    renderMessages();
  } catch (error) {
    showError(errorElement, error.message);
  } finally {
    submit.disabled = false;
    submit.textContent = 'Enviar';
  }
}

async function saveCommunityMessage(event) {
  event.preventDefault();
  const form = event.target.closest('[data-save-community-message]');
  if (!form) return;
  const id = form.dataset.saveCommunityMessage;
  try {
    const result = await fetchJson(`${API_BASE}/community/messages/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ body: form.querySelector('textarea').value }),
    });
    state.messages = state.messages.map((message) => message.id === id ? result.message : message);
    state.editingCommunityMessageId = null;
    renderMessages();
  } catch (error) {
    showError($('#community-error'), error.message);
  }
}

async function deleteCommunityMessage(id) {
  const confirmed = await requestAdminAction({
    title: 'Eliminar publicação',
    description: 'A publicação ficará marcada como removida para os membros da comunidade.',
    confirmLabel: 'Eliminar publicação',
    danger: true,
  });
  if (confirmed === null) return;
  try {
    await fetchJson(`${API_BASE}/community/messages/${encodeURIComponent(id)}`, { method: 'DELETE' });
    state.messages = state.messages.map((message) => message.id === id ? { ...message, body: null, deleted: true } : message);
    renderMessages();
  } catch (error) {
    showError($('#community-error'), error.message);
  }
}

async function saveCommunityComment(event) {
  event.preventDefault();
  const form = event.target.closest('[data-save-community-comment]');
  if (!form) return;
  const commentId = form.dataset.saveCommunityComment;
  const messageId = form.dataset.messageId;
  const textarea = form.querySelector('textarea[name="body"]');
  const errorElement = form.querySelector('[data-community-comment-edit-error]');
  const body = textarea?.value.trim() || '';
  if (!body) {
    textarea?.focus();
    showError(errorElement, 'Escreva um comentário antes de guardar.');
    return;
  }
  if (body.length > 4000) {
    showError(errorElement, 'O comentário não pode ultrapassar 4000 caracteres.');
    return;
  }
  showError(errorElement, '');
  try {
    const result = await fetchJson(`${API_BASE}/community/messages/${encodeURIComponent(messageId)}/comments/${encodeURIComponent(commentId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ body }),
    });
    const entry = state.communityComments[messageId];
    entry.items = entry.items.map((item) => item.id === commentId ? { ...result.comment, reactions: item.reactions } : item);
    state.editingCommunityComment = null;
    renderMessages();
  } catch (error) {
    showError(errorElement, error.message);
  }
}

async function deleteCommunityComment(messageId, commentId) {
  const confirmed = await requestAdminAction({
    title: 'Eliminar comentário',
    description: 'O comentário será ocultado da comunidade.',
    confirmLabel: 'Eliminar comentário',
    danger: true,
  });
  if (confirmed === null) return;
  try {
    await fetchJson(`${API_BASE}/community/messages/${encodeURIComponent(messageId)}/comments/${encodeURIComponent(commentId)}`, { method: 'DELETE' });
    const entry = state.communityComments[messageId];
    const item = entry?.items.find((comment) => comment.id === commentId);
    const alreadyDeleted = Boolean(item?.deleted);
    if (item && !alreadyDeleted) Object.assign(item, { body: null, deleted: true, reactions: [] });
    const message = state.messages.find((current) => current.id === messageId);
    if (message && !alreadyDeleted) message.comment_count = Math.max(0, Number(message.comment_count || 0) - 1);
    renderMessages();
  } catch (error) {
    showError($('#community-error'), error.message);
  }
}

async function refreshCommunityReactionPeople(messageId, commentId = null) {
  const endpoint = commentId
    ? `${API_BASE}/community/messages/${encodeURIComponent(messageId)}/comments/${encodeURIComponent(commentId)}/reactions`
    : `${API_BASE}/community/messages/${encodeURIComponent(messageId)}/reactions`;
  const result = await fetchJson(endpoint);
  const target = commentId
    ? state.communityComments[messageId]?.items.find((item) => item.id === commentId)
    : state.messages.find((item) => item.id === messageId);
  if (!target) return;
  target.reactions = (target.reactions || []).map((reaction) => ({
    ...reaction,
    people: result.reactions[reaction.emoji] || [],
  }));
  renderMessages();
}

async function reactToCommunityTarget(messageId, emoji, commentId = null) {
  const message = state.messages.find((item) => item.id === messageId);
  const comment = state.communityComments[messageId]?.items.find((item) => item.id === commentId);
  const target = comment || message;
  if (!target) return;
  const active = target.reactions?.some((reaction) => reaction.emoji === emoji && reaction.mine);
  const endpoint = commentId
    ? `${API_BASE}/community/messages/${encodeURIComponent(messageId)}/comments/${encodeURIComponent(commentId)}/reactions`
    : `${API_BASE}/community/messages/${encodeURIComponent(messageId)}/reactions`;
  try {
    await fetchJson(`${endpoint}/${encodeURIComponent(emoji)}`, { method: active ? 'DELETE' : 'PUT' });
    if (commentId) await loadCommunityComments(messageId);
    else await loadCommunity();
  } catch (error) {
    showError($('#community-error'), error.message);
  }
}

async function publishMessage(event) {
  event.preventDefault();
  const textarea = $('#community-message');
  const body = textarea.value.trim();
  if (!body) {
    textarea.focus();
    showError($('#community-error'), 'Escreva uma atualização antes de publicar.');
    return;
  }
  const button = event.currentTarget.querySelector('button[type="submit"]');
  button.disabled = true;
  showError($('#community-error'), '');
  try {
    await fetchJson(`${API_BASE}/community/messages`, {
      method: 'POST',
      body: JSON.stringify({ client_id: crypto.randomUUID(), body }),
    });
    textarea.value = '';
    await loadCommunity();
  } catch (error) {
    showError($('#community-error'), error.message);
  } finally {
    button.disabled = false;
  }
}

function renderMembers() {
  const container = $('#members-list');
  if (!state.members.length) {
    container.innerHTML = '<div class="empty-state">Não encontrámos membros com esse nome.</div>';
    return;
  }
  container.innerHTML = state.members.map((member) => {
    const branch = member.branch ? escapeHtml(member.branch) : 'Membro da comunidade';
    return `<article class="member-card">
      <button class="member-profile-trigger" type="button" data-open-member-profile="${escapeHtml(member.id)}">
        <span class="avatar">${escapeHtml(member.avatar_emoji || initials(member.display_name))}</span>
        <span><strong class="member-name">${escapeHtml(member.display_name || 'Membro')}</strong><small class="member-detail">${branch}</small></span>
      </button>
    </article>`;
  }).join('');
}

let searchTimer;
async function loadMembers() {
  const query = $('#members-search').value.trim();
  showError($('#members-error'), '');
  try {
    const params = new URLSearchParams({ limit: '50' });
    if (query) params.set('q', query);
    const result = await fetchJson(`${API_BASE}/members?${params}`);
    state.members = result.members || [];
    renderMembers();
  } catch (error) {
    showError($('#members-error'), error.message);
  }
}

function renderContacts() {
  const container = $('#contacts-list');
  container.innerHTML = state.contacts.length
    ? state.contacts.map((contact) => `<article class="member-card">
        <button class="member-profile-trigger" type="button" data-open-contact-profile="${escapeHtml(contact.id)}">
          <span class="avatar">${escapeHtml(contact.avatar_emoji || initials(contact.display_name))}</span>
          <span class="contact-card-main"><strong class="member-name">${escapeHtml(contact.display_name)}</strong><small class="member-detail">${escapeHtml(contact.branch || contact.bio || 'Contacto direto')}</small><small>${escapeHtml(contact.online ? 'Online agora' : formatPresenceLabel(contact, 'Offline'))}</small></span>
        </button>
        <button class="button button-quiet" type="button" data-open-chat="${escapeHtml(contact.id)}">Conversar</button>
        <button class="button button-quiet" type="button" data-remove-contact="${escapeHtml(contact.id)}">Remover</button>
      </article>`).join('')
    : '<div class="empty-state">Ainda não tem contactos diretos. Gere um convite ou aceite um código recebido.</div>';

  const invites = $('#contact-invitations-list');
  const labels = { ACTIVE: 'Ativo', USED: 'Utilizado', REVOKED: 'Revogado', REJECTED: 'Rejeitado', EXPIRED: 'Expirado' };
  const classes = { ACTIVE: 'active', USED: 'used', REVOKED: 'revoked', REJECTED: 'revoked', EXPIRED: 'expired' };
  invites.innerHTML = state.contactInvitations.length
    ? state.contactInvitations.map((invite) => {
      const stateName = invite.state || invite.status;
      const action = stateName === 'ACTIVE'
        ? `<div class="invite-actions"><button class="button" type="button" data-revoke-contact-invite="${escapeHtml(invite.id)}">Revogar</button></div>`
        : '<div class="invite-actions"></div>';
      return `<article class="invite-row">
        <div class="invite-main"><div class="invite-kind">Convite privado</div><div class="invite-recipient">${escapeHtml(formatDate(invite.created_at))}</div></div>
        <time class="invite-date" datetime="${escapeHtml(invite.expires_at)}">Expira ${escapeHtml(formatDate(invite.expires_at))}</time>
        <span class="invite-status invite-status-${classes[stateName] || 'expired'}">${labels[stateName] || escapeHtml(stateName)}</span>${action}
      </article>`;
    }).join('')
    : '<div class="empty-state">Ainda não enviou convites privados.</div>';
}

async function loadContacts() {
  showError($('#contacts-error'), '');
  try {
    const [contacts, invitations] = await Promise.all([
      fetchJson(`${API_BASE}/contacts`),
      fetchJson(`${API_BASE}/contacts/invites`),
    ]);
    state.contacts = contacts.contacts || [];
    state.contactInvitations = invitations.invitations || [];
    renderContacts();
  } catch (error) {
    showError($('#contacts-error'), error.message);
    $('#contacts-list').innerHTML = '';
    $('#contact-invitations-list').innerHTML = '';
  }
}

async function createContactInvitation() {
  showError($('#contact-invite-error'), '');
  const button = $('#contact-invite-create');
  button.disabled = true;
  try {
    const result = await fetchJson(`${API_BASE}/contacts/invites`, { method: 'POST', body: '{}' });
    state.latestContactInvitation = result;
    $('#contact-invite-code').textContent = result.code;
    $('#contact-invite-created').classList.remove('hidden');
    $('#contact-invite-copy').textContent = 'Copiar código';
    await loadContacts();
  } catch (error) {
    showError($('#contact-invite-error'), error.message);
  } finally {
    button.disabled = false;
  }
}

async function copyContactInvitation() {
  if (!state.latestContactInvitation?.code) return;
  try {
    await navigator.clipboard.writeText(state.latestContactInvitation.code);
    $('#contact-invite-copy').textContent = 'Copiado';
  } catch {
    showError($('#contact-invite-error'), 'Não foi possível copiar. Selecione e copie o código manualmente.');
  }
}

function contactInviteLink() {
  const code = state.latestContactInvitation?.code;
  return code ? `${location.origin}/?invite=${encodeURIComponent(code)}` : '';
}

async function copyContactInviteLink() {
  const link = contactInviteLink();
  if (!link) return;
  try {
    await navigator.clipboard.writeText(link);
    $('#contact-invite-link-copy').textContent = 'Link copiado';
  } catch {
    showError($('#contact-invite-error'), 'Não foi possível copiar o link.');
  }
}

async function shareContactInvite() {
  const link = contactInviteLink();
  if (!link) return;
  if (navigator.share) {
    try {
      await navigator.share({ title: 'Rede Secreta', text: 'Convite para a Rede Secreta', url: link });
      return;
    } catch (error) {
      if (error.name === 'AbortError') return;
    }
  }
  await copyContactInviteLink();
}

async function acceptContactInvitation(event) {
  event.preventDefault();
  showError($('#contact-accept-error'), '');
  $('#contact-accept-success').classList.add('hidden');
  const code = $('#contact-accept-code').value.trim();
  try {
    await fetchJson(`${API_BASE}/contacts/invites/accept`, { method: 'POST', body: JSON.stringify({ code }) });
    $('#contact-accept-code').value = '';
    $('#contact-accept-success').textContent = 'Convite aceite. A relação direta está ativa.';
    $('#contact-accept-success').classList.remove('hidden');
    await loadContacts();
  } catch (error) {
    showError($('#contact-accept-error'), error.message);
  }
}

async function rejectContactInvitation() {
  showError($('#contact-accept-error'), '');
  try {
    await fetchJson(`${API_BASE}/contacts/invites/reject`, {
      method: 'POST',
      body: JSON.stringify({ code: $('#contact-accept-code').value.trim() }),
    });
    $('#contact-accept-code').value = '';
    $('#contact-accept-success').textContent = 'Convite rejeitado.';
    $('#contact-accept-success').classList.remove('hidden');
    await loadContacts();
  } catch (error) {
    showError($('#contact-accept-error'), error.message);
  }
}

async function removeContact(id, button) {
  const confirmed = await requestAdminAction({
    title: 'Remover contacto',
    description: 'A relação direta será encerrada e a conversa deixará de estar acessível.',
    confirmLabel: 'Remover contacto',
    danger: true,
  });
  if (confirmed === null) return;
  button.disabled = true;
  try {
    await fetchJson(`${API_BASE}/contacts/${encodeURIComponent(id)}`, { method: 'DELETE' });
    await loadContacts();
  } catch (error) {
    showError($('#contacts-error'), error.message);
    button.disabled = false;
  }
}

async function revokeContactInvitation(id, button) {
  button.disabled = true;
  try {
    await fetchJson(`${API_BASE}/contacts/invites/${encodeURIComponent(id)}/revoke`, { method: 'POST', body: '{}' });
    await loadContacts();
  } catch (error) {
    showError($('#contacts-error'), error.message);
    button.disabled = false;
  }
}

function formatPresenceLabel(peer, fallback = 'Contacto direto') {
  if (!peer) return fallback;
  if (peer.online) return 'Online agora';
  if (!peer.last_seen_at) return 'Offline';
  const seenAt = new Date(peer.last_seen_at);
  if (Number.isNaN(seenAt.getTime())) return 'Offline';
  const diffMinutes = Math.max(0, Math.round((Date.now() - seenAt.getTime()) / 60_000));
  if (diffMinutes < 1) return 'Visto há menos de 1 minuto';
  if (diffMinutes < 60) return `Visto há ${diffMinutes} min`;
  const diffHours = Math.round(diffMinutes / 60);
  if (diffHours < 24) return `Visto há ${diffHours}h`;
  const diffDays = Math.round(diffHours / 24);
  if (diffDays < 2) return 'Visto ontem';
  return `Visto há ${diffDays}d`;
}

function formatDateSeparator(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleDateString('pt-PT', { day: '2-digit', month: 'long', year: 'numeric' });
}

function currentChat() {
  return state.chats.find((chat) => chat.id === state.activeChatId) || null;
}

function showRecoveryKey(recoveryKey) {
  if (!recoveryKey) return;
  state.e2eeRecoveryKey = recoveryKey;
  $('#chat-recovery-created-key').value = recoveryKey;
  $('#chat-recovery-confirm').value = '';
  $('#chat-recovery-created').classList.remove('hidden');
  $('#chat-e2ee-advanced').open = true;
}

async function saveRecoveryBackup(bundle, recoveryKey, slot = 'legacy') {
  const backupBundle = {
    version: bundle.version,
    userId: bundle.userId,
    identityPublicJwk: bundle.identityPublicJwk,
    identityPrivatePkcs8: bundle.identityPrivatePkcs8,
    devices: bundle.devices.map((device) => ({
      deviceId: device.deviceId,
      encryptionPublicJwk: device.encryptionPublicJwk,
      signingPublicJwk: device.signingPublicJwk,
    })),
  };
  const backup = await E2EE.encryptKeyBackup({ userId: state.user.id, recoveryKey, keyBundle: backupBundle });
  const identityPrivateKey = await E2EE.importIdentityPrivateKey(bundle.identityPrivatePkcs8);
  const signature = await E2EE.signValue(identityPrivateKey, {
    purpose: 'rede-secreta-backup-v1',
    user_id: state.user.id,
    backup,
  });
  await fetchJson(`${API_BASE}/e2ee/${slot === 'v2' ? 'backup-v2' : 'backup'}`, {
    method: 'PUT',
    body: JSON.stringify({ backup, signature }),
  });
}

async function registerLocalDevice(bundle, record = null) {
  const device = record ? null : await E2EE.generateDeviceKeyPair();
  const deviceSigning = record ? null : await E2EE.generateIdentityKeyPair();
  const deviceId = record?.deviceId || crypto.randomUUID();
  const publicJwk = record?.encryptionPublicJwk || device.publicJwk;
  const signingPublicJwk = record?.signingPublicJwk || deviceSigning.publicJwk;
  const identityPrivateKey = await E2EE.importIdentityPrivateKey(bundle.identityPrivatePkcs8);
  const registration = {
    purpose: 'rede-secreta-device-v1',
    user_id: state.user.id,
    device_id: deviceId,
    encryption_public_jwk: publicJwk,
    device_signing_public_jwk: signingPublicJwk,
  };
  const signature = await E2EE.signValue(identityPrivateKey, registration);
  const deviceRecord = record || {
    deviceId,
    encryptionPublicJwk: publicJwk,
    encryptionPrivatePkcs8: device.privatePkcs8,
    signingPublicJwk,
    signingPrivatePkcs8: deviceSigning.privatePkcs8,
  };
  if (!record) bundle.devices.push(deviceRecord);
  bundle.localDeviceId = deviceId;
  await E2EE.saveLocalKeyBundle(bundle);
  await fetchJson(`${API_BASE}/e2ee/devices`, {
    method: 'POST',
    body: JSON.stringify({
      device_id: deviceId,
      signing_public_jwk: bundle.identityPublicJwk,
      device_signing_public_jwk: signingPublicJwk,
      encryption_public_jwk: publicJwk,
      signature,
    }),
  });
  return deviceRecord;
}

function e2eeError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

const E2EE_REAUTH_CODES = new Set(['E2EE_NEEDS_REAUTH', 'E2EE_DEVICE_REVOKED', 'E2EE_UNRESTORABLE']);

// Mostra o pedido de reautorização (senha da conta, ou chave de recuperação como alternativa).
function showE2eeReauthPrompt(showKeyField = false) {
  $('#chat-reauth-wrap').classList.remove('hidden');
  if (showKeyField) $('#chat-recovery-wrap').classList.remove('hidden');
  $('#chat-e2ee-advanced').open = true;
}

async function autoRecoveryKey() {
  if (state.e2eeDerivedKey) return state.e2eeDerivedKey;
  if (!state.e2eePassword) return '';
  state.e2eeDerivedKey = await E2EE.deriveRecoveryKey(state.e2eePassword, state.user.id);
  return state.e2eeDerivedKey;
}

// Prepara as chaves deste dispositivo em segundo plano (uma vez por sessão), sem interação do utilizador.
// A senha em memória só é limpa quando a preparação termina bem (ou pelo temporizador do login).
function ensureE2eeReady() {
  if (!state.e2eeReadyPromise) {
    state.e2eeSetupError = '';
    state.e2eeReadyPromise = ensureLocalE2eeDevice().then(() => {
      state.e2eePassword = '';
      state.e2eeDerivedKey = '';
      refreshRecoveryUpgradeVisibility();
      return true;
    }).catch((error) => {
      state.e2eeReadyPromise = null;
      state.e2eeSetupError = error.message;
      if (E2EE_REAUTH_CODES.has(error.code)) showE2eeReauthPrompt(error.code === 'E2EE_UNRESTORABLE');
      throw error;
    });
  }
  return state.e2eeReadyPromise;
}

// Tenta cada chave candidata (campo manual, chave em memória, chave derivada da senha) até uma abrir a cópia.
async function decryptBackupWithCandidates(remote, candidates) {
  const slots = [
    ['v2', remote.identity.recovery_backup_v2, remote.identity.recovery_backup_v2_signature],
    ['legacy', remote.identity.recovery_backup, remote.identity.recovery_backup_signature],
  ].filter(([, backup, signature]) => backup && signature);
  const tried = new Set();
  for (const key of candidates) {
    if (!key || tried.has(key)) continue;
    tried.add(key);
    for (const [slot, backup, signature] of slots) {
      try {
        const bundle = await E2EE.decryptKeyBackup({
          userId: state.user.id,
          recoveryKey: key,
          backup,
          signature,
          signingPublicJwk: remote.identity.signing_public_jwk,
        });
        return { bundle, key, slot };
      } catch { /* tenta a combinação seguinte */ }
    }
  }
  return null;
}

// Garante que este dispositivo tem chaves locais registadas e válidas. A chave de recuperação só é usada
// para repor a identidade (dispositivo novo, perdido ou reautorizado); nunca para enviar mensagens.
// Nunca cria uma segunda chave de recuperação nem substitui uma cópia existente.
async function ensureLocalE2eeDevice() {
  const remote = await fetchJson(`${API_BASE}/e2ee/me`);
  let bundle = await E2EE.loadLocalKeyBundle(state.user.id);
  const manualKey = $('#chat-recovery-key').value.trim();
  const derivedKey = await autoRecoveryKey();
  const candidates = [manualKey, state.e2eeRecoveryKey, derivedKey];
  const hasBackup = Boolean((remote.identity?.recovery_backup && remote.identity?.recovery_backup_signature)
    || (remote.identity?.recovery_backup_v2 && remote.identity?.recovery_backup_v2_signature));
  let verifiedKey = '';
  let verifiedSlot = '';
  let backupVerified = false;
  let restored = false;

  const restoreFromBackup = async () => {
    if (!hasBackup) {
      throw e2eeError('E2EE_NO_BACKUP', 'A conta não possui uma cópia de recuperação. As chaves deste dispositivo não podem ser restauradas.');
    }
    if (!candidates.some(Boolean)) {
      throw e2eeError('E2EE_NEEDS_REAUTH', 'Confirme a sua senha para preparar este dispositivo.');
    }
    const result = await decryptBackupWithCandidates(remote, candidates);
    if (!result) {
      throw e2eeError('E2EE_UNRESTORABLE', 'Não foi possível repor as chaves deste dispositivo automaticamente com esta senha. Se a senha foi alterada depois de a recuperação ser criada, introduza a chave de recuperação em "Segurança avançada".');
    }
    if (result.bundle.userId !== state.user.id) throw new Error('A cópia de recuperação pertence a outra conta.');
    verifiedKey = result.key;
    verifiedSlot = result.slot;
    backupVerified = true;
    state.e2eeRecoveryKey = result.key;
    return result.bundle;
  };

  if (!bundle && remote.identity) {
    bundle = await restoreFromBackup();
    bundle.localDeviceId = '';
    restored = true;
  } else if (!bundle) {
    const identity = await E2EE.generateIdentityKeyPair();
    bundle = {
      version: 1,
      userId: state.user.id,
      identityPublicJwk: identity.publicJwk,
      identityPrivatePkcs8: identity.privatePkcs8,
      devices: [],
    };
  }

  if (bundle.userId !== state.user.id || bundle.version !== 1) {
    throw new Error('As chaves locais não correspondem a esta conta.');
  }
  if (remote.identity) {
    const localFingerprint = await E2EE.fingerprint(bundle.identityPublicJwk);
    const serverFingerprint = await E2EE.fingerprint(remote.identity.signing_public_jwk);
    if (localFingerprint !== serverFingerprint) throw new Error('A identidade E2EE local não corresponde à identidade do servidor.');
  }

  // Estado deste dispositivo no servidor. Um dispositivo revogado nunca é reinscrito em silêncio:
  // só o utilizador, ao confirmar a senha, autoriza um dispositivo novo.
  const localId = bundle.localDeviceId || '';
  const localRow = localId ? remote.devices.find((item) => item.device_id === localId) : null;
  // Com a senha acabada de digitar no login (state.e2eePassword), o dispositivo é reautorizado sem pedir nada:
  // é a mesma prova de identidade que já autoriza um navegador novo. Sem senha em memória (sessão restaurada),
  // o utilizador tem de confirmar a senha uma vez.
  if (localRow?.revoked_at && !state.e2eeReauthorize && !state.e2eePassword) {
    throw e2eeError('E2EE_DEVICE_REVOKED', 'Este dispositivo foi revogado. Confirme a sua senha para o reautorizar e voltar a usar as mensagens seguras.');
  }
  const localRecord = localId && !localRow?.revoked_at
    ? bundle.devices.find((item) => item.deviceId === localId && item.encryptionPrivatePkcs8)
    : null;
  let device = localRecord?.signingPrivatePkcs8 ? localRecord : null;
  const legacy = localRecord && !localRecord.signingPrivatePkcs8 ? localRecord : null;

  const ensureIdentityPrivate = async () => {
    if (bundle.identityPrivatePkcs8) return;
    const restoredBundle = await restoreFromBackup();
    if (await E2EE.fingerprint(restoredBundle.identityPublicJwk) !== await E2EE.fingerprint(bundle.identityPublicJwk)) {
      throw new Error('A cópia de recuperação não corresponde às chaves locais.');
    }
    bundle.identityPrivatePkcs8 = restoredBundle.identityPrivatePkcs8;
  };

  const registered = Boolean(device && localRow && !localRow.revoked_at && localRow.signing_public_jwk);
  if (!registered) {
    await ensureIdentityPrivate();
    if (device) {
      // registo incompleto no servidor: reenvia o mesmo dispositivo em vez de criar outro
      await registerLocalDevice(bundle, device);
    } else if (legacy) {
      // dispositivo de uma versão anterior (sem chave de assinatura): atualiza no mesmo device_id
      const signing = await E2EE.generateIdentityKeyPair();
      legacy.signingPublicJwk = signing.publicJwk;
      legacy.signingPrivatePkcs8 = signing.privatePkcs8;
      device = await registerLocalDevice(bundle, legacy);
    } else {
      device = await registerLocalDevice(bundle, null);
    }
  }

  // Cópia de recuperação: só é criada quando não existe; uma cópia existente nunca é substituída
  // por uma chave nova (no restauro apenas se atualiza a lista pública de dispositivos, com a mesma chave).
  if (bundle.identityPrivatePkcs8) {
    if (!hasBackup) {
      // primeira cópia da conta: automática, protegida pela senha. Sem senha em memória (sessão restaurada),
      // fica para o próximo início de sessão e a identidade mantém-se neste dispositivo; nunca se mostra nem pede chave.
      if (derivedKey) {
        await saveRecoveryBackup(bundle, derivedKey, 'legacy');
        backupVerified = true;
      }
    } else if (restored && verifiedKey && verifiedSlot === 'legacy') {
      await saveRecoveryBackup(bundle, verifiedKey, 'legacy');
    } else if (!backupVerified) {
      // identidade ainda guardada neste dispositivo: só é retirada daqui se a cópia existente for utilizável
      backupVerified = Boolean(await decryptBackupWithCandidates(remote, candidates));
    }
  }

  if (bundle.identityPrivatePkcs8 && backupVerified) delete bundle.identityPrivatePkcs8;
  await E2EE.saveLocalKeyBundle(bundle);
  state.e2eeBundle = bundle;
  return { bundle, device };
}

// Contas antigas: a cópia de recuperação foi cifrada com uma chave derivada da senha, que o servidor consegue
// recalcular. Esta ação (opcional) cria uma cópia nova com chave aleatória; a antiga mantém-se até o
// utilizador confirmar que guardou a chave nova.
async function upgradeRecoveryBackup(password) {
  const remote = await fetchJson(`${API_BASE}/e2ee/me`);
  if (!remote.identity?.recovery_backup) throw new Error('Esta conta já usa uma chave de recuperação própria.');
  const local = state.e2eeBundle || await E2EE.loadLocalKeyBundle(state.user.id);
  if (!local) throw new Error('Este dispositivo não tem chaves locais. Reautorize-o primeiro.');
  const derived = await E2EE.deriveRecoveryKey(password, state.user.id);
  const legacyOnly = { identity: { ...remote.identity, recovery_backup_v2: null, recovery_backup_v2_signature: null } };
  const restored = await decryptBackupWithCandidates(legacyOnly, [derived]);
  if (!restored) throw new Error('A senha não abre a cópia de recuperação atual. Introduza a chave de recuperação em "Segurança avançada".');
  if (await E2EE.fingerprint(restored.bundle.identityPublicJwk) !== await E2EE.fingerprint(local.identityPublicJwk)) {
    throw new Error('A cópia de recuperação não corresponde às chaves locais.');
  }
  const key = E2EE.newRecoveryKey();
  await saveRecoveryBackup({ ...local, identityPrivatePkcs8: restored.bundle.identityPrivatePkcs8 }, key, 'v2');
  showRecoveryKey(key);
  return key;
}

// O utilizador cola a chave que guardou: só então a cópia antiga (derivada da senha) é removida.
async function confirmRecoveryKeySaved() {
  const key = state.e2eeRecoveryKey;
  const typed = $('#chat-recovery-confirm').value.trim();
  showError($('#chat-e2ee-error'), '');
  if (!key || typed !== key) {
    showError($('#chat-e2ee-error'), 'A chave colada não coincide com a chave mostrada. Guarde-a e cole-a aqui para confirmar.');
    return false;
  }
  const remote = await fetchJson(`${API_BASE}/e2ee/me`);
  if (remote.identity?.recovery_backup && remote.identity?.recovery_backup_v2) {
    const v2Only = { identity: { ...remote.identity, recovery_backup: null, recovery_backup_signature: null } };
    const restored = await decryptBackupWithCandidates(v2Only, [key]);
    if (!restored) throw new Error('A chave não abre a cópia nova no servidor. Gere uma nova chave.');
    const identityKey = await E2EE.importIdentityPrivateKey(restored.bundle.identityPrivatePkcs8);
    const signature = await E2EE.signValue(identityKey, { purpose: 'rede-secreta-legacy-backup-removal-v1', user_id: state.user.id });
    await fetchJson(`${API_BASE}/e2ee/backup-legacy/remove`, { method: 'POST', body: JSON.stringify({ signature }) });
  }
  state.e2eeRecoveryKey = '';
  $('#chat-recovery-created-key').value = '';
  $('#chat-recovery-confirm').value = '';
  $('#chat-recovery-created').classList.add('hidden');
  $('#chat-recovery-upgrade').classList.add('hidden');
  return true;
}

async function refreshRecoveryUpgradeVisibility() {
  try {
    const { identity } = await fetchJson(`${API_BASE}/e2ee/me`);
    $('#chat-recovery-upgrade').classList.toggle('hidden', !identity?.recovery_backup);
  } catch { /* só afeta a visibilidade de um botão opcional */ }
}

// Ação explícita do utilizador: confirma a senha e autoriza um dispositivo novo neste navegador.
async function reauthorizeE2eeDevice() {
  const input = $('#chat-reauth-password');
  const button = $('#chat-reauth-submit');
  showError($('#chat-e2ee-error'), '');
  if (!input.value) {
    showError($('#chat-e2ee-error'), 'Introduza a sua senha para reautorizar este dispositivo.');
    return;
  }
  button.disabled = true;
  try {
    state.e2eePassword = input.value;
    state.e2eeDerivedKey = '';
    state.e2eeReauthorize = true;
    state.e2eeReadyPromise = null;
    await ensureE2eeReady();
    input.value = '';
    $('#chat-reauth-wrap').classList.add('hidden');
    $('#chat-recovery-key').value = '';
    $('#chat-recovery-wrap').classList.add('hidden');
    state.e2eeRecoveryKey = '';
    await loadMyE2eeDevices();
    await loadChats();
    if (state.activeChatId) {
      await prepareChatSecurity(state.activeChatId).catch(() => null);
      await loadChatMessages(state.activeChatId);
    }
  } catch (error) {
    showError($('#chat-e2ee-error'), error.message);
  } finally {
    state.e2eeReauthorize = false;
    state.e2eePassword = '';
    state.e2eeDerivedKey = '';
    button.disabled = false;
  }
}

async function loadChatCryptoContext(chatId) {
  const bundle = state.e2eeBundle || await E2EE.loadLocalKeyBundle(state.user.id);
  if (!bundle) throw new Error('Configure ou restaure as chaves E2EE neste dispositivo.');
  state.e2eeBundle = bundle;
  const localDevice = bundle.devices.find((item) => item.deviceId === bundle.localDeviceId && item.encryptionPrivatePkcs8);
  if (!localDevice?.signingPrivatePkcs8) throw new Error('Este dispositivo não possui chaves E2EE registadas.');
  const directory = await fetchJson(`${API_BASE}/chats/${encodeURIComponent(chatId)}/e2ee/devices`);
  const identities = new Map(directory.identities.map((identity) => [identity.user_id, identity.signing_public_jwk]));
  for (const [userId, publicJwk] of identities) await E2EE.pinIdentityKey(userId, publicJwk);
  // Registos antigos sem chave de assinatura ficam de fora (pendentes de atualização); um registo revogado
  // que já não valida também é ignorado. Um dispositivo ativo com assinatura inválida continua a bloquear.
  const usableDevices = [];
  for (const device of directory.devices) {
    if (!device.signing_public_jwk) continue;
    const signingKey = identities.get(device.user_id);
    const valid = signingKey && await E2EE.verifyValue(signingKey, {
      purpose: 'rede-secreta-device-v1',
      user_id: device.user_id,
      device_id: device.device_id,
      encryption_public_jwk: device.encryption_public_jwk,
      device_signing_public_jwk: device.signing_public_jwk,
    }, device.signature);
    if (!valid) {
      if (device.revoked_at) continue;
      throw new Error('A identidade de um dispositivo E2EE não pôde ser validada.');
    }
    usableDevices.push(device);
  }
  const localRow = directory.devices.find((device) => device.device_id === localDevice.deviceId
    && device.user_id === state.user.id);
  if (localRow?.revoked_at) {
    state.e2eeReadyPromise = null;
    showE2eeReauthPrompt();
    throw e2eeError('E2EE_DEVICE_REVOKED', 'Este dispositivo foi revogado. Confirme a sua senha para o reautorizar.');
  }
  if (!localRow || !usableDevices.some((device) => device.device_id === localDevice.deviceId)) {
    state.e2eeReadyPromise = null;
    throw e2eeError('E2EE_DEVICE_UNKNOWN', 'Este dispositivo ainda não está autorizado nesta conversa. Toque em "Tentar preparar novamente".');
  }
  const localKey = await E2EE.importDevicePrivateKey(localDevice.encryptionPrivatePkcs8, localDevice.encryptionPublicJwk);
  // Todas as chaves de dispositivo guardadas localmente servem para decifrar mensagens antigas.
  const localKeys = new Map([[localDevice.deviceId, localKey]]);
  for (const item of bundle.devices) {
    if (localKeys.has(item.deviceId) || !item.encryptionPrivatePkcs8 || !item.encryptionPublicJwk) continue;
    try { localKeys.set(item.deviceId, await E2EE.importDevicePrivateKey(item.encryptionPrivatePkcs8, item.encryptionPublicJwk)); } catch { /* chave ilegível: ignora */ }
  }
  const context = {
    bundle,
    ...directory,
    devices: usableDevices,
    identities,
    localDevice,
    localKey,
    localKeys,
    recipients: usableDevices.filter((device) => !device.revoked_at).map((device) => ({
      user_id: device.user_id,
      device_id: device.device_id,
      public_key_jwk: device.encryption_public_jwk,
    })),
  };
  state.activeChatKeys = { chatId, ...context, loadedAt: Date.now() };
  return context;
}

// Prepara a conversa para mensagens cifradas. O servidor ativa a E2EE sozinho assim que os dois
// contactos têm dispositivo; devolve o contexto, ou null se o contacto ainda não está pronto.
async function prepareChatSecurity(chatId) {
  await ensureE2eeReady();
  const context = await loadChatCryptoContext(chatId);
  const chat = state.chats.find((item) => item.id === chatId);
  if (chat && context.enabled) {
    chat.e2ee_enabled = true;
    chat.e2ee_approved_by_me = true;
    chat.e2ee_approved_by_peer = true;
  }
  updateChatComposeState();
  return context.enabled ? context : null;
}

async function requestChatE2eeActivation() {
  if (!state.activeChatId) return;
  showError($('#chat-e2ee-error'), '');
  const button = $('#chat-e2ee-enable');
  button.disabled = true;
  try {
    state.e2eeReadyPromise = null;
    await ensureE2eeReady();
    await loadMyE2eeDevices();
    const context = await prepareChatSecurity(state.activeChatId);
    state.e2eeRecoveryKey = '';
    $('#chat-recovery-key').value = '';
    await loadChats();
    if (context) await loadChatMessages(state.activeChatId);
    updateChatComposeState();
  } catch (error) {
    showError($('#chat-e2ee-error'), error.message);
  } finally {
    button.disabled = false;
  }
}

async function loadMyE2eeDevices() {
  const container = $('#chat-e2ee-devices');
  container.classList.remove('hidden');
  container.textContent = 'A carregar dispositivos…';
  const { identity, devices } = await fetchJson(`${API_BASE}/e2ee/me`);
  container.textContent = '';
  const heading = document.createElement('strong');
  heading.textContent = 'Dispositivos autorizados';
  container.append(heading);
  if (!identity || !devices.length) {
    const empty = document.createElement('span');
    empty.textContent = 'Ainda não existem dispositivos E2EE.';
    container.append(empty);
    return;
  }
  for (const device of devices) {
    const row = document.createElement('div');
    row.className = 'chat-e2ee-device-row';
    const label = document.createElement('span');
    const current = device.device_id === state.e2eeBundle?.localDeviceId;
    label.textContent = `${current ? 'Este dispositivo' : `Dispositivo ${device.device_id.slice(0, 8)}`} · ${device.revoked_at ? 'revogado' : 'ativo'} · ${formatDate(device.created_at)}`;
    row.append(label);
    if (!device.revoked_at && !current) {
      const revoke = document.createElement('button');
      revoke.type = 'button';
      revoke.className = 'button button-quiet';
      revoke.dataset.revokeE2eeDevice = device.device_id;
      revoke.textContent = 'Revogar';
      row.append(revoke);
    }
    container.append(row);
  }
}

async function revokeE2eeDevice(deviceId, button) {
  if (!window.confirm('Revogar este dispositivo? Ele deixará de receber novas mensagens E2EE. Mensagens já descarregadas continuarão acessíveis nele.')) return;
  button.disabled = true;
  try {
    await fetchJson(`${API_BASE}/e2ee/devices/${encodeURIComponent(deviceId)}`, { method: 'DELETE' });
    await loadMyE2eeDevices();
    if (state.activeChatId) {
      state.activeChatKeys = null;
      try { await loadChatCryptoContext(state.activeChatId); }
      catch { state.activeChatKeys = null; }
      renderChatMessages();
    }
  } catch (error) {
    showError($('#chat-e2ee-error'), error.message);
    button.disabled = false;
  }
}

function normalizePlainChatMessage(message) {
  if (message.encrypted || message.attachment_metadata == null) return message;
  if (!message.attachment_metadata.length) return message;
  return { ...message, decrypted: { text: message.body || '', attachments: message.attachment_metadata } };
}

async function decryptChatMessage(message, context) {
  if (!message.encrypted || message.deleted) return message;
  const envelopes = message.encrypted_payload?.envelopes || {};
  const ownDeviceId = [context.localDevice.deviceId, ...(context.localKeys ? [...context.localKeys.keys()] : [])]
    .find((deviceId) => envelopes[deviceId]) || context.localDevice.deviceId;
  const envelope = envelopes[ownDeviceId];
  if (!envelope) {
    return { ...message, body: '', decrypt_error: 'Esta mensagem não foi cifrada para este dispositivo.' };
  }
  const senderPublicJwk = context.devices.find((device) =>
    device.device_id === message.encrypted_payload.sender_device_id && device.user_id === message.author.id)?.signing_public_jwk;
  if (!senderPublicJwk) return { ...message, body: '', decrypt_error: 'A chave de identidade do remetente não está disponível.' };
  try {
    const plaintext = await E2EE.decryptEnvelope({
      chatId: message.chat_id,
      clientId: message.client_id,
      senderId: message.author.id,
      recipientUserId: state.user.id,
      recipientDeviceId: ownDeviceId,
      senderDeviceId: message.encrypted_payload.sender_device_id,
      senderPublicJwk,
      recipientPrivateKey: context.localKeys?.get(ownDeviceId) || context.localKey,
      envelope,
    });
    return { ...message, body: plaintext.text || '', decrypted: plaintext, decrypt_error: '' };
  } catch {
    return { ...message, body: '', decrypt_error: 'Não foi possível validar ou decifrar esta mensagem.' };
  }
}

function updateChatComposeState() {
  const chat = currentChat();
  $('#chat-compose-security').textContent = '';
  $('#chat-attachment-button').disabled = !chat;
  const audioBusy = Boolean(state.recordedAudio || state.audioRecorder);
  $('#chat-audio-button').disabled = !chat || audioBusy;
  $('#chat-audio-button').setAttribute('aria-disabled', String(!chat || audioBusy));
  $('#chat-message-input').disabled = !chat;
  const submit = $('#chat-compose-form').querySelector('button[type="submit"]');
  if (submit) submit.disabled = !chat || state.audioRecorder?.state === 'recording';
}

function allowedAttachmentType(file) {
  const extension = file.name.split('.').pop()?.toLowerCase();
  const extensions = {
    jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp',
    pdf: 'application/pdf', txt: 'text/plain', doc: 'application/msword',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    odt: 'application/vnd.oasis.opendocument.text', xls: 'application/vnd.ms-excel',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    ppt: 'application/vnd.ms-powerpoint',
    pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    webm: 'audio/webm', ogg: 'audio/ogg', mp4: 'audio/mp4', m4a: 'audio/mp4',
    mp3: 'audio/mpeg', wav: 'audio/wav',
  };
  const inferred = extensions[extension];
  const declared = file.type.split(';')[0].toLowerCase();
  return inferred && (!declared || declared === inferred) ? inferred : '';
}

function validateAttachment(file) {
  const mimeType = allowedAttachmentType(file);
  if (!mimeType) throw new Error(`O tipo do ficheiro "${file.name}" não é permitido.`);
  if (file.size < 1 || file.size > 10 * 1024 * 1024) {
    throw new Error(`O ficheiro "${file.name}" excede o limite de 10 MiB ou está vazio.`);
  }
  return mimeType;
}

async function uploadAttachment(chatId, file, encryptedMode) {
  const mimeType = validateAttachment(file);
  const uploadId = crypto.randomUUID();
  const bytes = await file.arrayBuffer();
  const encrypted = encryptedMode
    ? await E2EE.encryptAttachment({ bytes, uploadId })
    : null;
  const response = await fetch(`${API_BASE}/chats/${encodeURIComponent(chatId)}/attachments/${uploadId}`, {
    method: 'PUT',
    credentials: 'include',
    headers: {
      'Content-Type': 'application/octet-stream',
      'x-csrf-token': state.csrf,
      'x-attachment-encrypted': encryptedMode ? 'true' : 'false',
      'x-attachment-playback': 'replayable',
    },
    body: encryptedMode ? encrypted.ciphertext : bytes,
  });
  if (!response.ok) {
    let payload = {};
    try { payload = await response.json(); } catch { /* response may not be JSON */ }
    throw new Error(payload.error || `Não foi possível carregar "${file.name}" (${response.status}).`);
  }
  const result = await response.json();
  return {
    id: result.id,
    upload_id: uploadId,
    ...(encryptedMode ? { key: encrypted.key, iv: encrypted.iv, encrypted: true } : { encrypted: false }),
    name: file.name,
    type: mimeType,
    size: file.size,
  };
}

async function fetchAttachment(metadata, chatId = state.activeChatId) {
  const response = await fetch(
    `${API_BASE}/chats/${encodeURIComponent(chatId)}/attachments/${encodeURIComponent(metadata.id)}`,
    { credentials: 'include', cache: 'no-store' },
  );
  if (!response.ok) {
    let payload = {};
    try { payload = await response.json(); } catch { /* response may not be JSON */ }
    throw new Error(payload.error || `Não foi possível descarregar o anexo (${response.status}).`);
  }
  const bytes = await response.arrayBuffer();
  if (metadata.encrypted === false) {
    return bytes;
  }
  if (!metadata.key || !metadata.iv) {
    throw new Error('O anexo cifrado não possui chave ou vetor de inicialização. Não foi possível decifrá-lo.');
  }
  return E2EE.decryptAttachment({
    ciphertext: bytes,
    uploadId: metadata.upload_id,
    key: metadata.key,
    iv: metadata.iv,
  });
}

async function downloadAttachment(message, metadata, button) {
  if (!metadata || !state.activeChatId) return;
  button.disabled = true;
  try {
    const plaintext = await fetchAttachment(metadata);
    const nativeBridge = window.RedeSecretaAndroid;
    if (nativeBridge && typeof nativeBridge.beginAttachmentTransfer === 'function') {
      const bytes = plaintext instanceof Uint8Array ? plaintext : new Uint8Array(plaintext);
      const transferId = crypto.randomUUID();
      const name = metadata.name.replace(/[\\/\u0000-\u001f]/g, '_').slice(0, 180) || 'anexo';
      if (!nativeBridge.beginAttachmentTransfer(transferId, name, metadata.type || 'application/octet-stream', bytes.byteLength)) {
        throw new Error('Não foi possível preparar o download seguro do anexo.');
      }
      try {
        const chunkSize = 48 * 1024;
        for (let offset = 0; offset < bytes.length; offset += chunkSize) {
          const chunk = bytes.subarray(offset, Math.min(offset + chunkSize, bytes.length));
          let binary = '';
          for (let index = 0; index < chunk.length; index += 1) binary += String.fromCharCode(chunk[index]);
          if (!nativeBridge.appendAttachmentChunk(transferId, btoa(binary))) {
            throw new Error('O download do anexo foi interrompido.');
          }
        }
        if (!nativeBridge.finishAttachmentTransfer(transferId)) {
          throw new Error('Não foi possível guardar o anexo neste dispositivo.');
        }
      } catch (error) {
        nativeBridge.cancelAttachmentTransfer(transferId);
        throw error;
      }
    } else {
      const blob = new Blob([plaintext], { type: metadata.type || 'application/octet-stream' });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = metadata.name.replace(/[\\/\u0000-\u001f]/g, '_').slice(0, 180) || 'anexo';
      document.body.append(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(url);
    }
    const states = message?.attachment_states?.find((entry) => entry.id === metadata.id);
    if (states?.replayable) {
      button.textContent = `Descarregar novamente ${metadata.name || 'anexo'}`;
      button.disabled = false;
      reportAttachmentOpened(message, metadata);
    } else {
      button.textContent = 'Descarregado';
      metadata.downloaded = true;
    }
  } catch (error) {
    button.disabled = false;
    showError($('#chat-error'), error.message);
  }
}

function renderAudioRecordingControls() {
  const controls = $('#chat-audio-controls');
  const recording = state.audioRecorder?.state === 'recording';
  const hasPreview = Boolean(state.recordedAudio);
  controls.classList.toggle('hidden', !recording && !hasPreview);
  $('#chat-audio-status').textContent = recording ? 'A gravar áudio…' : hasPreview ? 'Pré-visualize ou envie a gravação.' : '';
  $('#chat-audio-stop').classList.toggle('hidden', !recording);
  $('#chat-audio-cancel').classList.toggle('hidden', !hasPreview && !recording);
  $('#chat-audio-preview').classList.toggle('hidden', !hasPreview);
  updateChatComposeState();
}

const AUDIO_MAX_BYTES = 10 * 1024 * 1024;
const AUDIO_MAX_SECONDS = 10 * 60;
const AUDIO_EXTENSIONS = { 'audio/webm': 'webm', 'audio/ogg': 'ogg', 'audio/mp4': 'm4a' };

function stopAudioTimer() {
  if (state.audioTimer) clearInterval(state.audioTimer);
  state.audioTimer = null;
}

function audioStartErrorMessage(error) {
  const name = error?.name || '';
  if (['NotAllowedError', 'PermissionDeniedError', 'SecurityError'].includes(name)) {
    return 'Acesso ao microfone negado. Permita o microfone nas definições do navegador (ícone junto ao endereço) e tente novamente.';
  }
  if (['NotFoundError', 'DevicesNotFoundError', 'OverconstrainedError'].includes(name)) {
    return 'Não foi encontrado nenhum microfone neste dispositivo.';
  }
  if (['NotReadableError', 'TrackStartError', 'AbortError'].includes(name)) {
    return 'Não foi possível usar o microfone. Pode estar a ser usado por outra aplicação.';
  }
  return `Não foi possível iniciar a gravação: ${error?.message || 'erro desconhecido'}`;
}

async function startChatAudioRecording() {
  showError($('#chat-error'), '');
  if (state.audioRecorder || state.recordedAudio) return;
  const chat = currentChat();
  if (!chat) return;
  if (!window.isSecureContext && !['localhost', '127.0.0.1'].includes(location.hostname)) {
    showError($('#chat-error'), 'A gravação de áudio exige uma ligação HTTPS segura. Abra a aplicação por https://.');
    return;
  }
  if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) {
    showError($('#chat-error'), 'Este navegador não suporta gravação de áudio. Experimente o Chrome atualizado.');
    return;
  }
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    const supportedTypes = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/mp4'];
    const mimeType = supportedTypes.find((type) => MediaRecorder.isTypeSupported(type));
    let recorder;
    try {
      recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
    } catch {
      recorder = new MediaRecorder(stream);
    }
    state.audioStream = stream;
    state.audioChunks = [];
    state.discardAudioRecording = false;
    state.audioRecorder = recorder;
    let recordedBytes = 0;
    let limitReached = false;
    let failed = false;
    const startedAt = Date.now();
    recorder.addEventListener('dataavailable', (event) => {
      if (!event.data.size) return;
      recordedBytes += event.data.size;
      if (recordedBytes > AUDIO_MAX_BYTES) {
        limitReached = true;
        if (recorder.state === 'recording') recorder.stop();
        return;
      }
      state.audioChunks.push(event.data);
    });
    recorder.addEventListener('error', () => {
      failed = true;
      if (recorder.state === 'recording') recorder.stop();
    });
    stream.getAudioTracks().forEach((track) => track.addEventListener('ended', () => {
      if (recorder.state === 'recording') recorder.stop();
    }));
    recorder.addEventListener('stop', () => {
      stopAudioTimer();
      stream.getTracks().forEach((track) => track.stop());
      state.audioStream = null;
      state.audioRecorder = null;
      const chunks = state.audioChunks;
      state.audioChunks = [];
      if (state.discardAudioRecording) {
        state.discardAudioRecording = false;
        renderAudioRecordingControls();
        return;
      }
      if (limitReached) {
        showError($('#chat-error'), 'A gravação excedeu o limite de 10 MiB e foi cancelada.');
        renderAudioRecordingControls();
        return;
      }
      const recordedType = (recorder.mimeType || chunks[0]?.type || 'audio/webm').split(';')[0].toLowerCase();
      const blob = new Blob(chunks, { type: recordedType });
      if (failed && !blob.size) {
        showError($('#chat-error'), 'A gravação falhou. Tente novamente.');
        renderAudioRecordingControls();
        return;
      }
      if (!AUDIO_EXTENSIONS[recordedType] || !blob.size || blob.size > AUDIO_MAX_BYTES) {
        showError($('#chat-error'), blob.size > AUDIO_MAX_BYTES
          ? 'A gravação excede o limite de 10 MiB.'
          : blob.size ? 'O formato de áudio produzido por este navegador não é suportado.' : 'Não foi captado nenhum áudio. Verifique o microfone e tente novamente.');
        cancelChatAudioRecording();
        return;
      }
      state.recordedAudio = new File([blob], `mensagem-de-audio-${Date.now()}.${AUDIO_EXTENSIONS[recordedType]}`, { type: recordedType });
      state.recordedAudioUrl = URL.createObjectURL(blob);
      $('#chat-audio-preview').src = state.recordedAudioUrl;
      if (failed) showError($('#chat-error'), 'A gravação foi interrompida; foi guardada a parte já captada.');
      renderAudioRecordingControls();
    });
    recorder.start(1000);
    $('#chat-audio-stop').disabled = false;
    renderAudioRecordingControls();
    state.audioTimer = setInterval(() => {
      const seconds = Math.floor((Date.now() - startedAt) / 1000);
      if (seconds >= AUDIO_MAX_SECONDS && recorder.state === 'recording') {
        recorder.stop();
        return;
      }
      $('#chat-audio-status').textContent = `A gravar áudio… ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
    }, 500);
  } catch (error) {
    stopAudioTimer();
    stream?.getTracks().forEach((track) => track.stop());
    state.audioStream?.getTracks().forEach((track) => track.stop());
    state.audioStream = null;
    state.audioRecorder = null;
    renderAudioRecordingControls();
    showError($('#chat-error'), audioStartErrorMessage(error));
  }
}

function stopChatAudioRecording() {
  if (state.audioRecorder?.state === 'recording') {
    state.audioRecorder.stop();
    $('#chat-audio-status').textContent = 'A preparar a pré-visualização…';
    $('#chat-audio-stop').disabled = true;
  }
}

function cancelChatAudioRecording() {
  stopAudioTimer();
  state.discardAudioRecording = Boolean(state.audioRecorder);
  if (state.audioRecorder?.state === 'recording') state.audioRecorder.stop();
  state.audioStream?.getTracks().forEach((track) => track.stop());
  state.audioStream = null;
  state.audioRecorder = null;
  state.recordedAudio = null;
  if (state.recordedAudioUrl) URL.revokeObjectURL(state.recordedAudioUrl);
  state.recordedAudioUrl = null;
  $('#chat-audio-preview').pause();
  $('#chat-audio-preview').removeAttribute('src');
  $('#chat-audio-stop').disabled = false;
  renderAudioRecordingControls();
}

function clearChatAudioUrls() {
  for (const url of state.chatAudioUrls.values()) URL.revokeObjectURL(url);
  state.chatAudioUrls.clear();
  state.mediaAutoTried.clear();
}

const PLAYABLE_AUDIO_TYPES = new Set(['audio/webm', 'audio/ogg', 'audio/mp4', 'audio/mpeg', 'audio/wav']);

function audioExpiryInfo(message, attachment) {
  const mine = message.author?.id === state.user?.id;
  if (String(message.id).startsWith('local-') || !Array.isArray(message.attachment_states)) return { expired: false, caption: '' };
  const item = message.attachment_states.find((entry) => entry.id === attachment.id);
  if (!item) return { expired: true, caption: '' };
  if (!item.first_played_at) {
    return { expired: false, caption: mine ? 'Por ouvir · as 24 h só começam quando for reproduzido' : 'Expira 24 h depois de o reproduzir' };
  }
  return { expired: false, caption: `Reproduzido · expira ${formatDate(item.expires_at)}` };
}

function setAudioCaption(key, text) {
  const caption = $('#chat-messages').querySelector(`[data-audio-container="${CSS.escape(key)}"] .chat-audio-expiry`);
  if (caption) caption.textContent = text;
}

async function reportAudioPlayed(player) {
  const key = player.dataset.audioPlayer;
  const split = key.lastIndexOf(':');
  const clientId = key.slice(0, split);
  const index = Number(key.slice(split + 1));
  const message = state.chatMessages.find((item) => item.client_id === clientId);
  const attachment = message?.decrypted?.attachments?.[index];
  if (!message || !attachment || message.author.id === state.user.id || String(message.id).startsWith('local-')) return;
  const item = message.attachment_states?.find((entry) => entry.id === attachment.id);
  if (!item || item.first_played_at || state.audioPlayedReported.has(attachment.id)) return;
  state.audioPlayedReported.add(attachment.id);
  try {
    const result = await fetchJson(
      `${API_BASE}/chats/${encodeURIComponent(message.chat_id)}/attachments/${encodeURIComponent(attachment.id)}/played`,
      { method: 'POST', body: '{}' },
    );
    item.first_played_at = result.first_played_at;
    item.expires_at = result.expires_at;
    setAudioCaption(key, audioExpiryInfo(message, attachment).caption);
  } catch {
    state.audioPlayedReported.delete(attachment.id); // tenta de novo no próximo play
  }
}

// Anexos (imagens e documentos) seguem a mesma regra dos áudios: a contagem de 24 h só começa quando o
// destinatário abre o anexo, e até lá ele pode ser aberto outra vez e noutro dispositivo.
async function reportAttachmentOpened(message, attachment) {
  if (!message || !attachment?.id || message.author.id === state.user.id || String(message.id).startsWith('local-')) return;
  const item = message.attachment_states?.find((entry) => entry.id === attachment.id);
  if (!item?.replayable || item.first_played_at || state.audioPlayedReported.has(attachment.id)) return;
  state.audioPlayedReported.add(attachment.id);
  try {
    const result = await fetchJson(
      `${API_BASE}/chats/${encodeURIComponent(message.chat_id)}/attachments/${encodeURIComponent(attachment.id)}/played`,
      { method: 'POST', body: '{}' },
    );
    item.first_played_at = result.first_played_at;
    item.expires_at = result.expires_at;
  } catch {
    state.audioPlayedReported.delete(attachment.id);
  }
}

const CHAT_IMAGE_TYPES = /^image\/(jpeg|png|gif|webp)$/;

// Carrega e decifra automaticamente imagens e áudios recebidos (sem clique), como nas apps de mensagens.
// Os anexos de leitura única de versões antigas continuam a pedir clique, para não os consumir sem querer.
async function autoLoadChatMedia() {
  const chatId = state.activeChatId;
  if (!chatId) return;
  const jobs = [];
  for (const message of state.chatMessages.slice().reverse()) {
    if (message.deleted || !message.decrypted || String(message.id).startsWith('local-')) continue;
    (message.decrypted.attachments || []).forEach((attachment, index) => {
      if (jobs.length >= 8) return;
      const isImage = CHAT_IMAGE_TYPES.test(attachment.type || '');
      const isAudio = PLAYABLE_AUDIO_TYPES.has(attachment.type);
      if (!isImage && !isAudio) return;
      const key = `${message.client_id}:${index}`;
      if (state.chatAudioUrls.has(key) || state.mediaAutoTried.has(key)) return;
      const item = message.attachment_states?.find((entry) => entry.id === attachment.id);
      if (!item?.replayable || Number(attachment.size) > AUDIO_MAX_BYTES) return;
      state.mediaAutoTried.add(key);
      jobs.push({ message, attachment, key, isImage });
    });
  }
  if (!jobs.length) return;
  await Promise.all(jobs.map(async ({ message, attachment, key, isImage }) => {
    try {
      const plaintext = await fetchAttachment(attachment, chatId);
      if (!plaintext.byteLength || plaintext.byteLength !== Number(attachment.size)) return;
      if (chatId !== state.activeChatId) return;
      state.chatAudioUrls.set(key, URL.createObjectURL(new Blob([plaintext], { type: attachment.type })));
      if (isImage) reportAttachmentOpened(message, attachment);
    } catch { /* fica o botão manual */ }
  }));
  if (chatId === state.activeChatId) renderChatMessages();
}

async function loadChatAudio(button) {
  const message = state.chatMessages.find((item) => item.id === button.dataset.attachmentMessage);
  const attachmentIndex = Number(button.dataset.attachmentIndex);
  const metadata = message?.decrypted?.attachments?.[attachmentIndex];
  if (!message || !metadata || !state.activeChatId) return;
  button.disabled = true;
  try {
    if (!PLAYABLE_AUDIO_TYPES.has(metadata.type)) throw new Error('Formato de áudio não suportado.');
    const plaintext = await fetchAttachment(metadata);
    if (!plaintext.byteLength || plaintext.byteLength > AUDIO_MAX_BYTES || plaintext.byteLength !== Number(metadata.size)) {
      throw new Error('O áudio recebido está inválido ou corrompido.');
    }
    const url = URL.createObjectURL(new Blob([plaintext], { type: metadata.type }));
    const audioKey = `${message.client_id}:${attachmentIndex}`;
    state.chatAudioUrls.set(audioKey, url);
    const player = document.createElement('audio');
    player.controls = true;
    player.playsInline = true;
    player.preload = 'metadata';
    player.setAttribute('aria-label', 'Mensagem de áudio');
    player.dataset.audioPlayer = audioKey;
    player.src = url;
    button.replaceWith(player);
    await player.play().catch(() => {});
  } catch (error) {
    button.disabled = false;
    const gone = /encontrado|expirado/i.test(error.message);
    showError($('#chat-error'), gone ? 'Este áudio já expirou ou deixou de estar disponível.' : error.message);
    if (gone) loadChatMessages(state.activeChatId);
  }
}

function renderChats() {
  const search = $('#chat-search').value.trim().toLocaleLowerCase('pt-PT');
  const list = state.chats.filter((chat) => !search
    || chat.peer.display_name.toLocaleLowerCase('pt-PT').includes(search)
    || (chat.last_message?.snippet || '').toLocaleLowerCase('pt-PT').includes(search));
  $('#chat-list').innerHTML = list.length
    ? list.map((chat) => `<button class="chat-list-item${chat.id === state.activeChatId ? ' active' : ''}" type="button" data-open-existing-chat="${escapeHtml(chat.id)}">
        <span class="avatar">${escapeHtml(chat.peer.avatar_emoji || initials(chat.peer.display_name))}</span>
        <span class="chat-list-copy"><strong>${escapeHtml(chat.peer.display_name)}</strong><small>${escapeHtml((chat.last_message?.snippet || 'Iniciar conversa'))} · ${escapeHtml(chat.peer.online ? 'Online agora' : formatPresenceLabel(chat.peer, 'Offline'))}</small></span>
        ${chat.unread ? `<span class="chat-unread">${Number(chat.unread)}</span>` : ''}
      </button>`).join('')
    : '<div class="empty-state">Ainda não há conversas. Abra uma a partir dos seus contactos diretos.</div>';
}

function renderChatMessages() {
  const activePlayers = Array.from($('#chat-messages').querySelectorAll('audio[data-audio-player]'))
    .filter((player) => !player.paused)
    .map((player) => ({ key: player.dataset.audioPlayer, time: player.currentTime }));
  const chat = state.chats.find((item) => item.id === state.activeChatId);
  if (!chat) {
    $('.chat-layout').classList.remove('has-active-chat');
    $('#chat-e2ee-panel').classList.add('hidden');
    $('#chat-peer-header').classList.add('hidden');
    $('#chat-messages').classList.add('hidden');
    $('#chat-compose-form').classList.add('hidden');
    $('#chat-empty').classList.remove('hidden');
    return;
  }
  $('.chat-layout').classList.add('has-active-chat');
  $('#chat-empty').classList.add('hidden');
  $('#chat-peer-header').classList.remove('hidden');
  $('#chat-peer-header').innerHTML = `<button class="button button-quiet chat-mobile-back" type="button" data-chat-back aria-label="Voltar às conversas">←</button><span class="avatar">${escapeHtml(chat.peer.avatar_emoji || initials(chat.peer.display_name))}</span><div class="chat-peer-meta"><strong>${escapeHtml(chat.peer.display_name)}</strong><small>${escapeHtml(chat.peer.online ? 'Online agora' : formatPresenceLabel(chat.peer, 'Offline'))}</small></div><div class="chat-header-actions"><button class="button button-quiet" type="button" data-mark-chat-unread="${escapeHtml(chat.id)}">Marcar como não lida</button></div>`;
  $('#chat-e2ee-panel').classList.remove('hidden');
  $('#chat-e2ee-status').textContent = chat.e2ee_enabled
    ? state.activeChatKeys?.chatId === chat.id ? 'Conversa cifrada de ponta a ponta neste dispositivo.' : 'As chaves deste dispositivo estão a ser preparadas.'
    : 'A cifra ativa-se automaticamente assim que o seu contacto abrir a aplicação.';
  $('#chat-e2ee-enable').textContent = 'Tentar preparar novamente';
  $('#chat-e2ee-enable').classList.toggle('hidden', Boolean(chat.e2ee_enabled && state.activeChatKeys?.chatId === chat.id));
  updateChatComposeState();
  $('#chat-messages').classList.remove('hidden');
  $('#chat-compose-form').classList.remove('hidden');
  const visibleMessages = state.chatMessages.filter((message) => !message.deleted);
  $('#chat-messages').innerHTML = visibleMessages.length
    ? visibleMessages.map((message, index) => {
      const previous = visibleMessages[index - 1];
      const messageDate = formatDateSeparator(message.created_at);
      const showDateSeparator = !previous || formatDateSeparator(previous.created_at) !== messageDate;
      const mine = message.author.id === state.user.id;
      const body = message.decrypt_error || (message.encrypted && !message.decrypted ? 'Esta mensagem está protegida neste dispositivo.' : message.body || '');
      const attachments = (message.decrypted?.attachments || []).map((attachment, attachmentIndex) => {
        const warning = attachment.encrypted === false
          ? '<span class="chat-attachment-security" role="note">Este anexo não tem cifra ponta-a-ponta.</span>'
          : '';
        const audioKey = `${message.client_id}:${attachmentIndex}`;
        if (attachment.type?.startsWith('audio/')) {
          const audioUrl = state.chatAudioUrls.get(audioKey);
          const expiry = audioExpiryInfo(message, attachment);
          if (expiry.expired) return `<div class="chat-audio-message"><span class="chat-attachment-download">Áudio expirado</span></div>`;
          const caption = expiry.caption ? `<small class="chat-audio-expiry">${escapeHtml(expiry.caption)}</small>` : '';
          return `<div class="chat-audio-message" data-audio-container="${escapeHtml(audioKey)}">${audioUrl
            ? `<audio controls playsinline preload="metadata" data-audio-player="${escapeHtml(audioKey)}" src="${escapeHtml(audioUrl)}" aria-label="Mensagem de áudio"></audio>`
            : `<button class="chat-attachment-download" type="button" data-audio-load="${escapeHtml(audioKey)}" data-attachment-message="${escapeHtml(message.id)}" data-attachment-index="${attachmentIndex}">Carregar áudio · ${Math.ceil(Number(attachment.size || 0) / 1024)} KB</button>`}${caption}${warning}</div>`;
        }
        const imageUrl = CHAT_IMAGE_TYPES.test(attachment.type || '') ? state.chatAudioUrls.get(audioKey) : '';
        if (imageUrl) {
          return `<div><img class="chat-image" src="${escapeHtml(imageUrl)}" alt="${escapeHtml(attachment.name || 'Imagem')}" loading="lazy">${warning}</div>`;
        }
        const item = mine
          ? `<span class="chat-attachment-download">Enviado ${escapeHtml(attachment.name || 'anexo')} · ${Math.ceil(Number(attachment.size || 0) / 1024)} KB</span>`
          : `<button class="chat-attachment-download" type="button" ${attachment.downloaded ? 'disabled' : ''} data-attachment-message="${escapeHtml(message.id)}" data-attachment-index="${attachmentIndex}">${attachment.downloaded ? 'Descarregado' : 'Descarregar'} ${escapeHtml(attachment.name || 'anexo')} · ${Math.ceil(Number(attachment.size || 0) / 1024)} KB</button>`;
      return `${item}${warning}`;
      }).join('');
      const reply = message.reply_to && !/removid[oa]/i.test(message.reply_to.snippet || '')
        ? `<div class="chat-reply-quote"><strong>${escapeHtml(message.reply_to.author)}</strong>${message.reply_to.snippet ? `<span>${escapeHtml(message.reply_to.snippet)}</span>` : ''}</div>`
        : '';
      const reactions = (message.reactions || []).map((reaction) => `<button class="chat-reaction${reaction.mine ? ' mine' : ''}" type="button" data-chat-reaction="${escapeHtml(message.id)}" data-emoji="${escapeHtml(reaction.emoji)}">${escapeHtml(reaction.emoji)} ${Number(reaction.count)}</button>`).join('');
      const actions = message.deleted || ['sending', 'failed'].includes(message.status) ? '' : `<div class="chat-message-actions">
        <button type="button" data-chat-reply="${escapeHtml(message.id)}">Responder</button>
        ${mine && !message.encrypted && message.status !== 'read' ? `<button type="button" data-chat-edit="${escapeHtml(message.id)}">Editar</button>` : ''}
        <button type="button" data-chat-hide="${escapeHtml(message.id)}">Apagar para mim</button>
        ${mine ? `<button type="button" data-chat-delete="${escapeHtml(message.id)}">Apagar para todos</button>` : ''}
        <button type="button" data-chat-reaction="${escapeHtml(message.id)}" data-emoji="👍" aria-label="Reagir com gostei">👍</button>
        <button type="button" data-chat-reaction="${escapeHtml(message.id)}" data-emoji="❤️" aria-label="Reagir com coração">❤️</button>
        <button type="button" data-chat-reaction="${escapeHtml(message.id)}" data-emoji="😂" aria-label="Reagir com riso">😂</button>
      </div>`;
      const statusLabel = { sending: 'A enviar', sent: 'Enviada', delivered: 'Entregue', read: 'Lida', failed: 'Falha ao enviar' };
      const status = mine ? `<span class="chat-message-status" data-status="${escapeHtml(message.status)}">${statusLabel[message.status] || 'Enviada'}</span>` : '';
      const retry = message.status === 'failed' ? `<button class="chat-message-retry" type="button" data-chat-retry="${escapeHtml(message.client_id)}">Tentar novamente</button>` : '';
      const article = `<article class="chat-message${mine ? ' mine' : ''}${message.deleted ? ' deleted' : ''}${message.status === 'failed' ? ' failed' : ''}${message.encrypted ? ' encrypted' : ''}" data-message-id="${escapeHtml(message.id)}">
        ${reply}${body ? `<p>${escapeHtml(body)}</p>` : ''}${attachments ? `<div class="chat-attachment-items">${attachments}</div>` : ''}<div class="chat-message-meta"><time datetime="${escapeHtml(message.created_at)}">${escapeHtml(formatDate(message.created_at))}</time>${message.edited_at ? '<span>Editada</span>' : ''}${message.encrypted ? '<span>Criptografada</span>' : ''}${status}</div>
        ${reactions ? `<div class="chat-reactions">${reactions}</div>` : ''}${retry}${actions}
      </article>`;
      return `${showDateSeparator ? `<div class="chat-date-separator"><span>${escapeHtml(messageDate)}</span></div>` : ''}${article}`;
    }).join('')
    : '<div class="empty-state">Comece a conversa com uma mensagem.</div>';
  for (const activePlayer of activePlayers) {
    const player = $('#chat-messages').querySelector(`audio[data-audio-player="${CSS.escape(activePlayer.key)}"]`);
    if (!player) continue;
    const resume = () => {
      player.currentTime = activePlayer.time;
      player.play().catch(() => {});
    };
    if (player.readyState >= 1) resume();
    else player.addEventListener('loadedmetadata', resume, { once: true });
  }
  $('#chat-messages').scrollTop = $('#chat-messages').scrollHeight;
  renderReplyPreview();
  autoLoadChatMedia().catch(() => {});
}

function renderReplyPreview() {
  const preview = $('#chat-reply-preview');
  if (!state.replyTo && !state.editingMessageId) {
    preview.classList.add('hidden');
    preview.textContent = '';
    return;
  }
  const message = state.chatMessages.find((item) => item.id === (state.editingMessageId || state.replyTo));
  if (!message || message.deleted) {
    state.replyTo = null;
    state.editingMessageId = null;
    preview.classList.add('hidden');
    preview.textContent = '';
    return;
  }
  preview.classList.remove('hidden');
  preview.innerHTML = '';
  const textNode = document.createTextNode(state.editingMessageId
    ? `A editar: ${message?.body || ''} · `
    : `A responder a ${message?.author.display_name || 'contacto'}: ${message?.body || ''} · `);
  preview.append(textNode);
  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.className = 'text-button';
  cancel.textContent = 'Cancelar';
  cancel.addEventListener('click', () => {
    state.replyTo = null;
    state.editingMessageId = null;
    $('#chat-message-input').value = '';
    renderReplyPreview();
  }, { once: true });
  preview.append(cancel);
}

async function loadChats() {
  showError($('#chat-error'), '');
  try {
    const result = await fetchJson(`${API_BASE}/chats`);
    state.chats = result.chats || [];
    if (state.activeChatId && !state.chats.some((chat) => chat.id === state.activeChatId)) {
      state.activeChatId = null;
      state.chatMessages = [];
    }
    renderChats();
    renderChatMessages();
    if (state.activeChatId) {
      const activeId = state.activeChatId;
      const active = state.chats.find((chat) => chat.id === activeId);
      const recentlyChecked = Date.now() - (state.e2eeCheckedAt[activeId] || 0) < 15000;
      if (active && !(active.e2ee_enabled && state.activeChatKeys?.chatId === activeId) && !recentlyChecked) {
        state.e2eeCheckedAt[activeId] = Date.now();
        prepareChatSecurity(activeId).then((context) => {
          if (context && activeId === state.activeChatId) loadChatMessages(activeId);
        }).catch(() => {
          state.activeChatKeys = null;
          updateChatComposeState();
        });
      }
    }
  } catch (error) {
    showError($('#chat-error'), error.message);
    $('#chat-list').innerHTML = '';
  }
}

async function markChatUnread(chatId) {
  try {
    await fetchJson(`${API_BASE}/chats/${encodeURIComponent(chatId)}/mark-unread`, { method: 'POST', body: '{}' });
    await loadChats();
  } catch (error) {
    showError($('#chat-error'), error.message);
  }
}

async function loadChatMessages(chatId) {
  try {
    const result = await fetchJson(`${API_BASE}/chats/${encodeURIComponent(chatId)}/messages?limit=50`);
    if (chatId !== state.activeChatId) return;
    state.chatMessages = result.messages || [];
    state.chatMessages = state.chatMessages.map(normalizePlainChatMessage);
    if (state.chatMessages.some((message) => message.encrypted)) {
      try {
        await ensureE2eeReady().catch(() => {});
        const context = state.activeChatKeys?.chatId === chatId
          ? state.activeChatKeys
          : await loadChatCryptoContext(chatId);
        state.chatMessages = await Promise.all(state.chatMessages.map((message) => decryptChatMessage(message, context)));
      } catch (error) {
        state.activeChatKeys = null;
        showError($('#chat-e2ee-error'), error.message);
        state.chatMessages = state.chatMessages.map((message) => message.encrypted
          ? { ...message, body: '', decrypt_error: 'Mensagem cifrada indisponível neste dispositivo.' }
          : message);
      }
    }
    renderChatMessages();
    const highestIncoming = state.chatMessages.reduce((max, message) => message.author.id !== state.user.id
      && message.status !== 'read' && !message.decrypt_error ? Math.max(max, message.seq) : max, 0);
    if (highestIncoming) {
      await fetchJson(`${API_BASE}/chats/${encodeURIComponent(chatId)}/read`, {
        method: 'POST',
        body: JSON.stringify({ up_to_seq: highestIncoming }),
      });
      await loadChats();
    }
  } catch (error) {
    showError($('#chat-error'), error.message);
  }
}

async function openMemberProfile(userId, isContact = false) {
  showError($('#auth-global-error'), '');
  showError($('#member-profile-error'), '');
  try {
    const result = await fetchJson(isContact
      ? `${API_BASE}/contacts/${encodeURIComponent(userId)}/profile`
      : `${API_BASE}/members/${encodeURIComponent(userId)}`);
    const profile = result.profile || result.member;
    if (!profile) throw new Error('Perfil não encontrado.');
    state.viewedProfileId = profile.id;
    setAvatar($('#member-profile-avatar'), profile.avatar_emoji, profile.display_name);
    $('#member-profile-name').textContent = profile.display_name || 'Membro';
    $('#member-profile-username').textContent = profile.username ? `@${profile.username}` : '';
    $('#member-profile-id').textContent = profile.id;
    $('#member-profile-joined').textContent = profile.joined_at ? formatDate(profile.joined_at) : 'Não disponível';
    $('#member-profile-bio').textContent = profile.bio || '';
    $('#member-profile-branch').textContent = profile.branch || '';
    $('#member-profile-phone').textContent = profile.phone_e164 || '';
    $('#member-profile-email').textContent = profile.email || '';
    $('#member-profile-presence').textContent = profile.online === true
      ? 'Online agora'
      : profile.last_seen_at ? `Visto por último ${formatDate(profile.last_seen_at)}` : 'Presença indisponível';
    $('#member-profile-bio-row').classList.toggle('hidden', !profile.bio);
    $('#member-profile-branch-row').classList.toggle('hidden', !profile.branch);
    $('#member-profile-phone-row').classList.toggle('hidden', !profile.phone_e164);
    $('#member-profile-email-row').classList.toggle('hidden', !profile.email);
    $('#member-profile-presence-row').classList.toggle('hidden', profile.online == null && !profile.last_seen_at);
    $('#member-profile-chat').classList.toggle('hidden', !profile.is_contact);
    $('#member-profile-dialog').showModal();
  } catch (error) {
    showError($('#auth-global-error'), error.message);
  }
}

async function openChat(peerId) {
  cancelChatAudioRecording();
  clearChatAudioUrls();
  showError($('#chat-error'), '');
  try {
    const { id } = await fetchJson(`${API_BASE}/chats`, { method: 'POST', body: JSON.stringify({ user_id: peerId }) });
    state.activeChatId = id;
    state.chatMessages = [];
    await setTab('chats');
    $('#chat-message-input').focus();
  } catch (error) {
    showError($('#chat-error'), error.message);
  }
}

async function openExistingChat(id) {
  cancelChatAudioRecording();
  clearChatAudioUrls();
  state.activeChatId = id;
  state.activeChatKeys = null;
  state.chatMessages = [];
  state.replyTo = null;
  state.editingMessageId = null;
  $('#chat-message-input').value = '';
  await loadChats();
  await loadChatMessages(id);
}

async function submitChatMessage(event) {
  event.preventDefault();
  if (state.audioRecorder?.state === 'recording') {
    showError($('#chat-error'), 'Pare a gravação antes de enviar a mensagem.');
    return;
  }
  const body = $('#chat-message-input').value.trim();
  const files = Array.from($('#chat-attachment-input').files || []);
  if (state.recordedAudio) files.push(state.recordedAudio);
  if ((!body && !files.length) || !state.activeChatId) return;
  const button = event.currentTarget.querySelector('button[type="submit"]');
  button.disabled = true;
  showError($('#chat-error'), '');
  if (state.editingMessageId) {
    try {
      await fetchJson(`${API_BASE}/chats/${encodeURIComponent(state.activeChatId)}/messages/${encodeURIComponent(state.editingMessageId)}`, {
        method: 'PATCH',
        body: JSON.stringify({ body }),
      });
      $('#chat-message-input').value = '';
      state.replyTo = null;
      state.editingMessageId = null;
      await loadChatMessages(state.activeChatId);
      await loadChats();
    } catch (error) {
      showError($('#chat-error'), error.message);
    } finally {
      button.disabled = false;
    }
    return;
  }
  const clientId = crypto.randomUUID();
  const reply = state.replyTo ? state.chatMessages.find((message) => message.id === state.replyTo) : null;
  const chatId = state.activeChatId;
  const chat = currentChat();
  let encryptedPayload = null;
  let attachmentMetadata = [];
  let attachmentIds = [];
  try {
    if (files.length > 5) throw new Error('Pode enviar no máximo 5 anexos por mensagem.');
    files.forEach(validateAttachment);
    let encryptedMode = false;
    let context = null;
    if (chat?.e2ee_enabled) {
      try {
        context = await loadChatCryptoContext(chatId);
        encryptedMode = Boolean(context?.enabled);
      } catch {
        encryptedMode = false;
      }
    }
    attachmentMetadata = await Promise.all(files.map((file) => uploadAttachment(chatId, file, encryptedMode)));
    attachmentIds = attachmentMetadata.map((attachment) => attachment.id);
    if (encryptedMode && context) {
      const deviceSigningPrivateKey = await E2EE.importIdentityPrivateKey(context.localDevice.signingPrivatePkcs8);
      encryptedPayload = await E2EE.encryptMessage({
        chatId,
        clientId,
        senderId: state.user.id,
        senderDeviceId: context.localDevice.deviceId,
        senderPrivateKey: deviceSigningPrivateKey,
        plaintext: { text: body, attachments: attachmentMetadata },
        recipients: context.recipients,
      });
    }
  } catch (error) {
    showError($('#chat-error'), error.message);
    button.disabled = false;
    return;
  }
  const optimistic = {
    id: `local-${clientId}`,
    client_id: clientId,
    seq: Number.MAX_SAFE_INTEGER,
    chat_id: state.activeChatId,
    author: { id: state.user.id, display_name: state.user.display_name, avatar_emoji: state.user.avatar_emoji },
    body,
    encrypted: Boolean(encryptedPayload),
    encrypted_payload: encryptedPayload,
    attachment_ids: attachmentIds,
    decrypted: attachmentMetadata.length ? { text: body, attachments: attachmentMetadata } : null,
    deleted: false,
    created_at: new Date().toISOString(),
    edited_at: null,
    status: 'sending',
    reactions: [],
    reply_to: reply ? { id: reply.id, author: reply.author.display_name, snippet: reply.body?.slice(0, 80) || '' } : null,
  };
  state.chatMessages.push(optimistic);
  if (state.recordedAudioUrl) {
    state.chatAudioUrls.set(`${clientId}:${files.indexOf(state.recordedAudio)}`, state.recordedAudioUrl);
    state.recordedAudio = null;
    state.recordedAudioUrl = null;
    $('#chat-audio-preview').removeAttribute('src');
    $('#chat-audio-controls').classList.add('hidden');
    $('#chat-audio-button').disabled = false;
  }
  renderChatMessages();
  $('#chat-message-input').value = '';
  $('#chat-attachment-input').value = '';
  $('#chat-attachment-list').textContent = '';
  state.replyTo = null;
  renderReplyPreview();
  try {
    const { message } = await fetchJson(`${API_BASE}/chats/${encodeURIComponent(state.activeChatId)}/messages`, {
      method: 'POST',
      body: JSON.stringify(encryptedPayload
        ? { client_id: clientId, encrypted_payload: encryptedPayload, attachment_ids: attachmentIds, ...(reply ? { reply_to: reply.id } : {}) }
        : { client_id: clientId, body: body || undefined, attachment_ids: attachmentIds,
          attachment_metadata: attachmentMetadata.map(({ id, name, type, size }) => ({ id, name, type, size, encrypted: false })),
          ...(reply ? { reply_to: reply.id } : {}) }),
    });
    reconcileChatMessage(encryptedPayload
      ? await decryptChatMessage(message, state.activeChatKeys)
      : normalizePlainChatMessage(message));
    playTone('sent');
    await loadChatMessages(state.activeChatId);
    await loadChats();
  } catch (error) {
    state.chatMessages = state.chatMessages.map((message) => message.client_id === clientId
      ? { ...message, status: 'failed' }
      : message);
    showError($('#chat-error'), error.message);
    if (error.status === 409) {
      await loadChats();
      if (state.activeChatId === chatId) await loadChatMessages(chatId);
    }
  } finally {
    button.disabled = false;
    renderChatMessages();
  }
}

function reconcileChatMessage(message) {
  const existing = state.chatMessages.findIndex((item) => item.id === message.id
    || (message.client_id && item.client_id === message.client_id));
  if (existing === -1) state.chatMessages.push(message);
  else state.chatMessages[existing] = message;
  state.chatMessages.sort((a, b) => a.seq - b.seq);
  renderChatMessages();
}

async function retryChatMessage(clientId) {
  const pending = state.chatMessages.find((message) => message.client_id === clientId && message.status === 'failed');
  if (!pending) return;
  pending.status = 'sending';
  renderChatMessages();
  try {
    const { message } = await fetchJson(`${API_BASE}/chats/${encodeURIComponent(pending.chat_id)}/messages`, {
      method: 'POST',
      body: JSON.stringify(pending.encrypted_payload
        ? { client_id: clientId, encrypted_payload: pending.encrypted_payload, attachment_ids: pending.attachment_ids || [], ...(pending.reply_to ? { reply_to: pending.reply_to.id } : {}) }
        : { client_id: clientId, body: pending.body || undefined,
        attachment_ids: pending.attachment_ids || [],
        attachment_metadata: (pending.decrypted?.attachments || []).filter((item) => item.encrypted === false)
          .map(({ id, name, type, size }) => ({ id, name, type, size, encrypted: false })),
        ...(pending.reply_to ? { reply_to: pending.reply_to.id } : {}) }),
    });
    reconcileChatMessage(pending.encrypted_payload
      ? await decryptChatMessage(message, state.activeChatKeys)
      : normalizePlainChatMessage(message));
    playTone('sent');
    await loadChats();
  } catch (error) {
    pending.status = 'failed';
    showError($('#chat-error'), error.message);
    renderChatMessages();
  }
}

async function reactToChatMessage(id, emoji) {
  try {
    const message = state.chatMessages.find((item) => item.id === id);
    const activeReaction = message?.reactions?.find((reaction) => reaction.emoji === emoji && reaction.mine);
    const { counts } = await fetchJson(`${API_BASE}/chats/${encodeURIComponent(state.activeChatId)}/messages/${encodeURIComponent(id)}/reactions/${encodeURIComponent(emoji)}`, {
      method: activeReaction ? 'DELETE' : 'PUT',
    });
    if (message) {
      message.reactions = counts.map((reaction) => ({
        ...reaction,
        mine: reaction.emoji === emoji ? !activeReaction : message.reactions?.some((old) => old.emoji === reaction.emoji && old.mine),
      }));
      renderChatMessages();
    }
  } catch (error) {
    showError($('#chat-error'), error.message);
  }
}

async function deleteChatMessage(id, scope = 'all') {
  const confirmed = await requestAdminAction({
    title: scope === 'all' ? 'Apagar mensagem para todos' : 'Apagar mensagem para mim',
    description: scope === 'all'
      ? 'A mensagem será removida da conversa para ambos os participantes.'
      : 'A mensagem desaparecerá apenas da sua lista. O outro participante continuará a vê-la.',
    confirmLabel: scope === 'all' ? 'Apagar para todos' : 'Apagar para mim',
    danger: scope === 'all',
  });
  if (confirmed === null) return;
  try {
    await fetchJson(`${API_BASE}/chats/${encodeURIComponent(state.activeChatId)}/messages/${encodeURIComponent(id)}?scope=${scope}`, { method: 'DELETE' });
    await loadChatMessages(state.activeChatId);
    await loadChats();
  } catch (error) {
    showError($('#chat-error'), error.message);
  }
}

async function handleChatSocketMessage(event) {
  const data = event.data || {};
  if (event.type === 'message.new') {
    if (!state.messages.some((message) => message.id === data.id)) {
      state.messages = [...state.messages, data].sort((a, b) => a.seq - b.seq).slice(-30);
      renderMessages();
    }
  } else if (event.type === 'message.edit') {
    state.messages = state.messages.map((message) => message.id === data.id ? data : message);
    renderMessages();
  } else if (event.type === 'message.delete') {
    state.messages = state.messages.map((message) => message.id === data.id ? { ...message, body: null, deleted: true } : message);
    renderMessages();
  } else if (event.type === 'community.comment.new') {
    const entry = state.communityComments[data.message_id] || { items: [], loaded: false, has_more: false };
    const unseen = !entry.items.some((comment) => comment.id === data.id);
    if (unseen) entry.items.push(data);
    state.communityComments[data.message_id] = entry;
    const message = state.messages.find((item) => item.id === data.message_id);
    if (message && unseen) message.comment_count = Number(message.comment_count || 0) + 1;
    renderMessages();
  } else if (event.type === 'community.comment.edit') {
    const entry = state.communityComments[data.message_id];
    if (entry) entry.items = entry.items.map((comment) => comment.id === data.id ? data : comment);
    renderMessages();
  } else if (event.type === 'community.comment.delete') {
    const entry = state.communityComments[data.message_id];
    const comment = entry?.items.find((item) => item.id === data.id);
    if (comment && !comment.deleted) {
      Object.assign(comment, { body: null, deleted: true, reactions: [] });
      const message = state.messages.find((item) => item.id === data.message_id);
      if (message) message.comment_count = Math.max(0, Number(message.comment_count || 0) - 1);
      renderMessages();
    }
  } else if (event.type === 'community.comment.reaction') {
    const comment = state.communityComments[data.message_id]?.items.find((item) => item.id === data.comment_id);
    if (comment) {
      const previous = comment.reactions || [];
      comment.reactions = data.counts.map((reaction) => ({
        ...reaction,
        mine: data.actor === state.user.id ? reaction.emoji === data.emoji && data.action === 'add' : previous.some((item) => item.emoji === reaction.emoji && item.mine),
      }));
      renderMessages();
      await refreshCommunityReactionPeople(data.message_id, data.comment_id);
    }
  } else if (event.type === 'reaction.update' && !data.chat_id) {
    const message = state.messages.find((item) => item.id === data.message_id);
    if (message) {
      const previous = message.reactions || [];
      message.reactions = data.counts.map((reaction) => ({
        ...reaction,
        mine: data.actor === state.user.id ? reaction.emoji === data.emoji && data.action === 'add' : previous.some((item) => item.emoji === reaction.emoji && item.mine),
      }));
      renderMessages();
      await refreshCommunityReactionPeople(data.message_id);
    }
  } else if (event.type === 'private.new') {
    if (data.chat_id === state.activeChatId) {
      let displayMessage = data;
      if (data.encrypted) {
        const context = state.activeChatKeys?.chatId === data.chat_id
          ? state.activeChatKeys
          : await loadChatCryptoContext(data.chat_id);
        displayMessage = await decryptChatMessage(data, context);
      }
      reconcileChatMessage(displayMessage);
      if (data.author.id !== state.user.id && !displayMessage.decrypt_error) {
        playTone('received');
        fetchJson(`${API_BASE}/chats/${encodeURIComponent(data.chat_id)}/read`, {
          method: 'POST',
          body: JSON.stringify({ up_to_seq: data.seq }),
        }).then(loadChats).catch((error) => showError($('#chat-error'), error.message));
      }
    }
    loadChats();
  } else if (event.type === 'private.attachment_played') {
    if (data.chat_id === state.activeChatId) {
      for (const message of state.chatMessages) {
        const item = message.attachment_states?.find((entry) => entry.id === data.attachment_id);
        if (item) { item.first_played_at = data.first_played_at; item.expires_at = data.expires_at; }
      }
      renderChatMessages();
    }
  } else if (event.type === 'private.unread') {
    loadChats();
  } else if (event.type === 'notification.new') {
    if (!state.notifications.some((item) => item.id === data.id)) {
      state.notifications = [data, ...state.notifications].slice(0, 50);
      renderNotificationCenter();
    }
    playTone('notification');
  } else if (event.type === 'private.edit' && data.chat_id === state.activeChatId) {
    state.chatMessages = state.chatMessages.map((message) => message.id === data.id ? data : message);
    renderChatMessages();
  } else if (event.type === 'private.delete' && data.chat_id === state.activeChatId) {
    state.chatMessages = state.chatMessages.map((message) => message.id === data.id ? { ...message, body: null, deleted: true } : message);
    renderChatMessages();
  } else if (event.type === 'private.hide' && data.chat_id === state.activeChatId) {
    state.chatMessages = state.chatMessages.filter((message) => message.id !== data.id);
    renderChatMessages();
  } else if (event.type === 'private.receipt' && data.chat_id === state.activeChatId) {
    state.chatMessages = state.chatMessages.map((message) => data.ids.includes(message.id) ? { ...message, status: data.state } : message);
    renderChatMessages();
  } else if (['private.e2ee.request', 'private.e2ee.enabled'].includes(event.type)) {
    loadChats();
    if (event.type === 'private.e2ee.enabled' && data.chat_id === state.activeChatId) loadChatMessages(data.chat_id);
  } else if (event.type === 'reaction.update' && data.chat_id === state.activeChatId) {
    const message = state.chatMessages.find((item) => item.id === data.message_id);
    if (message && state.activeChatId) {
      const previous = message.reactions || [];
      message.reactions = data.counts.map((reaction) => ({
        ...reaction,
        mine: data.actor === state.user.id
          ? reaction.emoji === data.emoji && data.action === 'add'
          : previous.some((old) => old.emoji === reaction.emoji && old.mine),
      }));
      renderChatMessages();
    }
  }
}

function connectChatSocket() {
  if (!state.user || !['ACTIVE'].includes(state.user.status) || state.ws) return;
  const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const socket = new WebSocket(`${scheme}//${location.host}/api/ws`);
  state.ws = socket;
  socket.addEventListener('message', (message) => {
    let event;
    try { event = JSON.parse(message.data); }
    catch { showError($('#chat-error'), 'Não foi possível processar uma atualização em tempo real.'); return; }
    handleChatSocketMessage(event).catch((error) => showError($('#chat-error'), error.message));
  });
  socket.addEventListener('open', () => { state.wsRetries = 0; });
  socket.addEventListener('close', (event) => {
    if (state.ws !== socket) return;
    state.ws = null;
    if (event.code === 4401) {
      loadSession();
      return;
    }
    if (state.user?.status === 'ACTIVE') {
      const delay = Math.min(30_000, 1_000 * (2 ** state.wsRetries));
      state.wsRetries += 1;
      state.wsRetry = setTimeout(connectChatSocket, delay);
    }
  });
  socket.addEventListener('error', () => socket.close());
}

async function loadProfile() {
  showError($('#profile-error'), '');
  $('#profile-success').classList.add('hidden');
  try {
    const result = await fetchJson(`${API_BASE}/profile`);
    const profile = result.profile || {};
    $('#profile-display-name').value = profile.display_name || '';
    $('#profile-bio').value = profile.bio || '';
    $('#profile-phone').value = profile.phone_e164 || '';
    $('#profile-show-branch').checked = Boolean(profile.show_branch);
    $('#profile-show-phone').checked = Boolean(profile.show_phone);
    $('#profile-show-email').checked = Boolean(profile.show_email);
    $('#profile-show-email').disabled = !profile.email_verified_at;
    $('#profile-avatar-emoji').value = profile.avatar_emoji || '🧭';
    $('#profile-email').value = profile.email || '';
    $('#profile-email-status').textContent = profile.email_verified_at
      ? 'Email confirmado e disponível para recuperação de senha.'
      : 'Confirme um email para recuperar a sua senha.';
    state.user.avatar_emoji = profile.avatar_emoji || '🧭';
    state.user.email = profile.email || '';
    state.user.email_verified_at = profile.email_verified_at;
    renderUser();
    await loadDeletionRequest();
    await loadPushDevices();
  } catch (error) {
    showError($('#profile-error'), error.message);
  }
}

async function loadPushDevices() {
  const errorElement = $('#push-device-error');
  const list = $('#push-device-list');
  showError(errorElement, '');
  try {
    const result = await fetchJson(`${API_BASE}/pushy/devices`);
    const devices = result.devices || [];
    list.innerHTML = devices.length
      ? devices.map((device) => `<div class="push-device-row">
          <div><strong>${escapeHtml(device.device_name)}</strong><small>${escapeHtml(device.platform)} · ${device.current ? 'Este dispositivo' : 'Outro dispositivo'} · Atualizado ${escapeHtml(formatDate(device.updated_at))}</small></div>
          <button class="button button-quiet" type="button" data-revoke-push-device="${escapeHtml(device.id)}">Revogar</button>
        </div>`).join('')
      : '<div class="empty-state">Ainda não há dispositivos Android registados para notificações.</div>';
  } catch (error) {
    list.innerHTML = '';
    showError(errorElement, error.message);
  }
}

async function revokePushDevice(id, button) {
  button.disabled = true;
  showError($('#push-device-error'), '');
  try {
    await fetchJson(`${API_BASE}/pushy/devices/${encodeURIComponent(id)}`, { method: 'DELETE' });
    await loadPushDevices();
  } catch (error) {
    button.disabled = false;
    showError($('#push-device-error'), error.message);
  }
}

async function handleNativePushOpen(detail) {
  const targetType = detail?.targetType;
  const targetId = typeof detail?.targetId === 'string' ? detail.targetId : '';
  if (!state.user) {
    state.pendingNativePush = { targetType, targetId };
    return;
  }
  const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  if (targetType === 'chat' && uuidPattern.test(targetId)) {
    await setTab('chats');
    if (!state.chats.some((chat) => chat.id === targetId)) {
      showError($('#chat-error'), 'Esta conversa já não está disponível.');
      return;
    }
    await openExistingChat(targetId);
    return;
  }
  if (targetType === 'contact' && uuidPattern.test(targetId)) {
    await setTab('contacts');
    await openChat(targetId);
    return;
  }
  if (targetType === 'account') {
    await setTab('profile');
    return;
  }
  await setTab(['community', 'group', 'notifications'].includes(targetType) ? 'community' : 'contacts');
}

async function submitProfile(event) {
  event.preventDefault();
  showError($('#profile-error'), '');
  $('#profile-success').classList.add('hidden');
  const avatarEmoji = $('#profile-avatar-emoji').value;
  if (!isValidAvatarEmoji(avatarEmoji)) {
    showError($('#profile-error'), 'Introduza um único emoji válido para o avatar.');
    $('#profile-avatar-emoji').focus();
    return;
  }
  try {
    const result = await fetchJson(`${API_BASE}/profile`, {
      method: 'PATCH',
      body: JSON.stringify({
        display_name: $('#profile-display-name').value.trim(),
        bio: $('#profile-bio').value.trim(),
        phone_e164: $('#profile-phone').value.trim() || null,
        show_branch: $('#profile-show-branch').checked,
        show_phone: $('#profile-show-phone').checked,
        show_email: $('#profile-show-email').checked,
        avatar_emoji: avatarEmoji,
      }),
    });
    state.user.display_name = result.profile.display_name;
    state.user.avatar_emoji = result.profile.avatar_emoji;
    renderUser();
    $('#profile-success').textContent = 'As alterações ao seu perfil foram guardadas.';
    $('#profile-success').classList.remove('hidden');
  } catch (error) {
    showError($('#profile-error'), error.message);
  }
}

async function saveProfileEmail(event) {
  event.preventDefault();
  showError($('#profile-email-error'), '');
  $('#profile-email-success').classList.add('hidden');
  const button = event.currentTarget.querySelector('button[type="submit"]');
  button.disabled = true;
  try {
    const result = await fetchJson(`${API_BASE}/profile/email`, {
      method: 'PUT',
      body: JSON.stringify({ email: $('#profile-email').value.trim() }),
    });
    state.user.email = result.email;
    state.user.email_verified_at = result.verified ? state.user.email_verified_at || new Date().toISOString() : null;
    if (!result.verified) $('#profile-show-email').checked = false;
    $('#profile-show-email').disabled = !result.verified;
    $('#profile-email-status').textContent = result.verified
      ? 'Email confirmado e disponível para recuperação de senha.'
      : 'Email ainda não confirmado.';
    $('#profile-email-success').textContent = result.verification_sent
      ? 'Enviámos uma ligação de confirmação. Verifique a caixa de entrada e o spam.'
      : result.message || (result.verified ? 'Este email já está confirmado.' : 'Email guardado; configure o envio de email no servidor para confirmar.');
    $('#profile-email-success').classList.remove('hidden');
    renderUser();
  } catch (error) {
    showError($('#profile-email-error'), error.message);
  } finally {
    button.disabled = false;
  }
}

async function loadDeletionRequest() {
  showError($('#deletion-request-error'), '');
  $('#deletion-request-status').classList.add('hidden');
  try {
    const { request } = await fetchJson(`${API_BASE}/account/deletion-request`);
    const pending = request?.status === 'PENDING';
    $('#deletion-request-submit').classList.toggle('hidden', pending);
    $('#deletion-request-cancel').classList.toggle('hidden', !pending);
    if (request) {
      const labels = { PENDING: 'O seu pedido aguarda aprovação administrativa.', APPROVED: 'O pedido foi aprovado.', REJECTED: 'O pedido foi recusado.', CANCELLED: 'O pedido anterior foi cancelado.' };
      $('#deletion-request-status').textContent = labels[request.status] || 'Pedido de exclusão registado.';
      $('#deletion-request-status').classList.remove('hidden');
    }
  } catch (error) {
    showError($('#deletion-request-error'), error.message);
  }
}

async function submitDeletionRequest(event) {
  event.preventDefault();
  showError($('#deletion-request-error'), '');
  const button = $('#deletion-request-submit');
  button.disabled = true;
  try {
    await fetchJson(`${API_BASE}/account/deletion-request`, {
      method: 'POST',
      body: JSON.stringify({ reason: $('#deletion-request-reason').value.trim() }),
    });
    $('#deletion-request-reason').value = '';
    await loadDeletionRequest();
  } catch (error) {
    showError($('#deletion-request-error'), error.message);
  } finally {
    button.disabled = false;
  }
}

async function cancelDeletionRequest() {
  const confirmed = await requestAdminAction({
    title: 'Cancelar pedido de exclusão',
    description: 'O pedido pendente será cancelado. Poderá enviar outro mais tarde.',
    confirmLabel: 'Cancelar pedido',
  });
  if (confirmed === null) return;
  try {
    await fetchJson(`${API_BASE}/account/deletion-request`, { method: 'DELETE' });
    await loadDeletionRequest();
  } catch (error) {
    showError($('#deletion-request-error'), error.message);
  }
}

async function requestPendingAccountDeletion() {
  const reason = await requestAdminAction({
    title: 'Solicitar exclusão da conta',
    description: 'A sua conta continuará ativa até a administração analisar o pedido.',
    reasonRequired: true,
    reasonLabel: 'Motivo do pedido',
    confirmLabel: 'Enviar pedido',
  });
  if (reason === null) return;
  showError($('#pending-delete-error'), '');
  $('#pending-delete-success').classList.add('hidden');
  const button = $('#pending-delete-button');
  button.disabled = true;
  try {
    await fetchJson(`${API_BASE}/account/deletion-request`, {
      method: 'POST',
      body: JSON.stringify({ reason: reason.trim() }),
    });
    $('#pending-delete-success').textContent = 'Pedido registado. A administração irá analisá-lo.';
    $('#pending-delete-success').classList.remove('hidden');
  } catch (error) {
    showError($('#pending-delete-error'), error.message);
    button.disabled = false;
  }
}

function renderAdmin() {
  const totals = state.overview || {};
  const stats = [
    ['Utilizadores', totals.users, 'Contas registadas'],
    ['Membros ativos', totals.active_users, 'Acesso aprovado'],
    ['Candidaturas', totals.pending_applications, 'A aguardar análise'],
    ['Sessões ativas', totals.active_sessions, 'Últimos 60 minutos'],
    ['Denúncias abertas', totals.open_reports, 'Requerem atenção'],
    ['Mensagens', totals.total_messages, 'Na comunidade'],
  ];
  $('#admin-overview').innerHTML = stats.map(([label, value, note], index) => `
    <article class="stat-card"><div class="stat-label">${label}</div><div class="stat-value ${index === 2 || index === 4 ? 'stat-accent' : ''}">${Number(value || 0).toLocaleString('pt-PT')}</div><div class="member-detail">${note}</div></article>
  `).join('');

  $('#audit-list').innerHTML = state.audit.length
    ? state.audit.map((item) => `<div class="audit-item">
        <div><div class="audit-event">${escapeHtml(item.action || 'EVENTO')}</div><div class="audit-actor">${escapeHtml(item.actor_name || 'Sistema')}</div></div>
        <time class="audit-time" datetime="${escapeHtml(item.created_at)}">${escapeHtml(formatDate(item.created_at))}</time>
      </div>`).join('')
    : '<div class="empty-state">Ainda não há atividade de auditoria registada.</div>';
}

function renderApplications() {
  const container = $('#application-list');
  if (!state.applications.length) {
    container.innerHTML = '<div class="empty-state">Não há candidaturas neste filtro.</div>';
    return;
  }
  const labels = { PENDING: 'Aguardando', UNDER_REVIEW: 'Em análise', NEEDS_CLARIFICATION: 'Aguardando esclarecimento', APPROVED: 'Aprovada', REJECTED: 'Rejeitada', SUSPENDED: 'Suspensa' };
  container.innerHTML = state.applications.map((application) => {
    const actions = [];
    if (application.status === 'PENDING') actions.push(`<button class="button button-quiet" type="button" data-review-application="START_REVIEW" data-application-id="${escapeHtml(application.id)}">Iniciar análise</button>`);
    if (['PENDING', 'UNDER_REVIEW', 'NEEDS_CLARIFICATION'].includes(application.status)) {
      if (application.status === 'UNDER_REVIEW') actions.push(`<button class="button button-primary" type="button" data-review-application="APPROVE" data-application-id="${escapeHtml(application.id)}">Aprovar</button>`);
      actions.push(`<button class="button button-danger" type="button" data-review-application="REJECT" data-application-id="${escapeHtml(application.id)}">Rejeitar</button>`);
    }
    if (application.status === 'SUSPENDED') {
      actions.push(`<button class="button button-primary" type="button" data-review-application="REINSTATE" data-application-id="${escapeHtml(application.id)}">Reativar acesso</button>`);
    }
    return `<article class="admin-row">
      <div class="admin-row-main"><div class="admin-row-title">${escapeHtml(application.full_name)} <span class="invite-status">${labels[application.status] || escapeHtml(application.status)}</span></div>
      <div class="member-detail">@${escapeHtml(application.username)} · ${escapeHtml(application.branch)} · ${escapeHtml(application.rank)}</div>
      <div class="admin-row-detail">${escapeHtml(application.phone_e164)} · ${escapeHtml(formatDate(application.created_at))}</div>
      ${application.decision_reason ? `<p class="admin-row-reason">${escapeHtml(application.decision_reason)}</p>` : ''}</div>
      <div class="admin-row-actions">${actions.join('')}</div>
    </article>`;
  }).join('');
}

async function loadApplications() {
  showError($('#application-error'), '');
  const status = $('#application-status-filter').value;
  const params = new URLSearchParams({ limit: '100' });
  if (status) params.set('status', status);
  try {
    const result = await fetchJson(`${API_BASE}/admin/applications?${params}`);
    state.applications = result.applications || [];
    renderApplications();
  } catch (error) {
    showError($('#application-error'), error.message);
    $('#application-list').innerHTML = '';
  }
}

async function reviewApplication(id, action, button) {
  let reason;
  if (['APPROVE', 'REJECT', 'REINSTATE'].includes(action)) {
    reason = await requestAdminAction({
      title: { APPROVE: 'Aprovar candidatura', REJECT: 'Rejeitar candidatura', REINSTATE: 'Reativar acesso' }[action],
      description: action === 'APPROVE'
        ? 'Confirme que os dados e os critérios de elegibilidade foram verificados.'
        : action === 'REJECT'
          ? 'A rejeição será registada e o candidato continuará sem acesso.'
          : 'A conta suspensa voltará a ter acesso à comunidade.',
      reasonRequired: true,
      confirmLabel: { APPROVE: 'Aprovar', REJECT: 'Rejeitar', REINSTATE: 'Reativar acesso' }[action],
      danger: action === 'REJECT',
    });
    if (reason === null) return;
  }
  button.disabled = true;
  showError($('#application-error'), '');
  try {
    await fetchJson(`${API_BASE}/admin/applications/${encodeURIComponent(id)}/review`, {
      method: 'POST',
      body: JSON.stringify({ action, ...(reason ? { reason: reason.trim() } : {}) }),
    });
    await Promise.all([loadApplications(), loadAdminOverview()]);
  } catch (error) {
    showError($('#application-error'), error.message);
    button.disabled = false;
  }
}

function renderAdminUsers() {
  const container = $('#admin-user-list');
  if (!state.adminUsers.length) {
    container.innerHTML = '<div class="empty-state">Nenhuma conta encontrada.</div>';
    return;
  }
  container.innerHTML = state.adminUsers.map((user) => {
    const staff = user.roles.some((role) => ['ADMIN', 'SUPER_ADMIN'].includes(role));
    const canManageStaff = state.user?.roles?.includes('SUPER_ADMIN');
    const actions = [];
    if (user.status === 'ACTIVE' && !user.restriction_kind && (!staff || canManageStaff)) {
      actions.push(`<button class="button button-quiet" type="button" data-user-action="BLOCK" data-user-id="${escapeHtml(user.id)}">Bloquear</button>`);
      actions.push(`<button class="button button-danger" type="button" data-user-action="BAN" data-user-id="${escapeHtml(user.id)}">Banir</button>`);
    } else if (user.status === 'SUSPENDED' && user.restriction_kind && (!staff || canManageStaff)) {
      const action = user.restriction_kind === 'BAN' ? 'UNBAN' : 'UNBLOCK';
      actions.push(`<button class="button button-quiet" type="button" data-user-action="${action}" data-user-id="${escapeHtml(user.id)}">${action === 'UNBAN' ? 'Retirar banimento' : 'Desbloquear'}</button>`);
    }
    if (user.roles.length === 1 && user.roles[0] === 'PRIVATE_CONTACT') {
      actions.push(`<button class="button button-danger" type="button" data-user-delete="${escapeHtml(user.id)}">Eliminar permanentemente</button>`);
    }
    const status = user.restriction_kind === 'BAN' ? 'Banido' : user.restriction_kind === 'BLOCK' ? 'Bloqueado' : user.status === 'ACTIVE' ? 'Ativo' : user.status === 'PENDING' ? 'Pendente' : 'Suspenso';
    const roles = user.roles.map((role) => role === 'SUPER_ADMIN'
      ? '<span class="super-admin-role"><img class="super-admin-mark" src="/logo-mark.png" alt="">Super administrador</span>'
      : escapeHtml(role)).join(', ');
    return `<article class="admin-row">
      <div class="admin-row-main"><div class="admin-row-title"><span class="admin-user-emoji">${escapeHtml(user.avatar_emoji || '🧭')}</span>${escapeHtml(user.display_name)} <span class="invite-status">${status}</span></div>
      <div class="member-detail">@${escapeHtml(user.username)}${roles ? ` · ${roles}` : ''}</div>
      <div class="admin-row-detail">Registo ${escapeHtml(formatDate(user.created_at))}${user.restriction_reason ? ` · Motivo: ${escapeHtml(user.restriction_reason)}` : ''}</div></div>
      <div class="admin-row-actions">${actions.join('')}</div>
    </article>`;
  }).join('');
}

async function loadAdminUsers() {
  showError($('#user-admin-error'), '');
  const params = new URLSearchParams({ limit: '100' });
  const search = $('#user-search').value.trim();
  const status = $('#user-status-filter').value;
  if (search) params.set('q', search);
  if (status) params.set('status', status);
  try {
    const result = await fetchJson(`${API_BASE}/admin/users?${params}`);
    state.adminUsers = result.users || [];
    renderAdminUsers();
  } catch (error) {
    showError($('#user-admin-error'), error.message);
    $('#admin-user-list').innerHTML = '';
  }
}

async function manageUser(id, action, button) {
  const restricting = ['BLOCK', 'BAN'].includes(action);
  const labels = { BLOCK: 'Bloquear conta', BAN: 'Banir conta', UNBLOCK: 'Desbloquear conta', UNBAN: 'Retirar banimento' };
  const reason = await requestAdminAction({
    title: labels[action],
    description: restricting
      ? 'A conta perderá o acesso e todas as sessões ativas serão encerradas.'
      : 'A conta voltará a poder iniciar sessão.',
    reasonRequired: restricting,
    reasonLabel: restricting ? 'Motivo da restrição' : 'Observação (opcional)',
    confirmLabel: labels[action],
    danger: action === 'BAN',
  });
  if (reason === null) return;
  button.disabled = true;
  showError($('#user-admin-error'), '');
  try {
    await fetchJson(`${API_BASE}/admin/users/${encodeURIComponent(id)}/restriction`, {
      method: 'POST',
      body: JSON.stringify({ action, ...(reason.trim() ? { reason: reason.trim() } : {}) }),
    });
    await loadAdminUsers();
  } catch (error) {
    showError($('#user-admin-error'), error.message);
    button.disabled = false;
  }
}

async function permanentlyDeleteContact(id, button) {
  const user = state.adminUsers.find((item) => item.id === id);
  if (!user || user.roles.length !== 1 || user.roles[0] !== 'PRIVATE_CONTACT') return;
  const reason = await requestAdminAction({
    title: 'Eliminar contacto permanentemente',
    description: `A conta @${user.username}, as sessões, os dados pessoais, as publicações e todo o histórico das conversas privadas serão eliminados para ambos os participantes. Denúncias e auditoria necessária podem conservar o identificador opaco da conta.`,
    reasonRequired: true,
    reasonLabel: 'Motivo da eliminação',
    confirmLabel: 'Eliminar conta e conversas',
    danger: true,
  });
  if (reason === null) return;
  button.disabled = true;
  showError($('#user-admin-error'), '');
  try {
    await fetchJson(`${API_BASE}/admin/users/${encodeURIComponent(id)}/permanent-delete`, {
      method: 'POST',
      body: JSON.stringify({ confirm_username: user.username, reason: reason.trim() }),
    });
    await Promise.all([loadAdminUsers(), loadAdminOverview()]);
  } catch (error) {
    showError($('#user-admin-error'), error.message);
    button.disabled = false;
  }
}

function renderDeletionRequests() {
  const container = $('#deletion-admin-list');
  if (!state.deletionRequests.length) {
    container.innerHTML = '<div class="empty-state">Não há pedidos pendentes de exclusão.</div>';
    return;
  }
  container.innerHTML = state.deletionRequests.map((request) => `<article class="admin-row">
    <div class="admin-row-main"><div class="admin-row-title">${escapeHtml(request.display_name)} <span class="invite-status">Pedido pendente</span></div>
    <div class="member-detail">@${escapeHtml(request.username)} · ${escapeHtml(formatDate(request.requested_at))}</div>
    <p class="admin-row-reason">${escapeHtml(request.request_reason)}</p></div>
    <div class="admin-row-actions"><button class="button button-primary" type="button" data-deletion-action="APPROVE" data-deletion-id="${escapeHtml(request.id)}">Aprovar exclusão</button>
    <button class="button button-danger" type="button" data-deletion-action="REJECT" data-deletion-id="${escapeHtml(request.id)}">Recusar</button></div>
  </article>`).join('');
}

async function loadDeletionRequests() {
  showError($('#deletion-admin-error'), '');
  try {
    const result = await fetchJson(`${API_BASE}/admin/users/deletion-requests?status=PENDING`);
    state.deletionRequests = result.requests || [];
    renderDeletionRequests();
  } catch (error) {
    showError($('#deletion-admin-error'), error.message);
    $('#deletion-admin-list').innerHTML = '';
  }
}

async function decideDeletionRequest(id, action, button) {
  const reason = await requestAdminAction({
    title: action === 'APPROVE' ? 'Aprovar exclusão da conta' : 'Recusar pedido de exclusão',
    description: action === 'APPROVE'
      ? 'A conta será desativada, os dados pessoais serão removidos e as sessões encerradas. Esta ação não pode ser desfeita.'
      : 'Informe o motivo da recusa. O membro poderá enviar um novo pedido.',
    reasonRequired: action === 'REJECT',
    reasonLabel: action === 'REJECT' ? 'Motivo da recusa' : 'Observação (opcional)',
    confirmLabel: action === 'APPROVE' ? 'Aprovar exclusão' : 'Recusar pedido',
    danger: action === 'APPROVE',
  });
  if (reason === null) return;
  button.disabled = true;
  showError($('#deletion-admin-error'), '');
  try {
    await fetchJson(`${API_BASE}/admin/users/deletion-requests/${encodeURIComponent(id)}/decision`, {
      method: 'POST',
      body: JSON.stringify({ action, ...(reason.trim() ? { reason: reason.trim() } : {}) }),
    });
    await loadDeletionRequests();
  } catch (error) {
    showError($('#deletion-admin-error'), error.message);
    button.disabled = false;
  }
}

function renderInvitations() {
  const container = $('#invite-list');
  if (!state.invitations.length) {
    container.innerHTML = '<div class="empty-state">Ainda não foram criados convites.</div>';
    return;
  }
  const labels = { ACTIVE: 'Ativo', USED: 'Utilizado', REVOKED: 'Revogado', EXPIRED: 'Expirado' };
  const classes = { ACTIVE: 'active', USED: 'used', REVOKED: 'revoked', EXPIRED: 'expired' };
  container.innerHTML = state.invitations.map((invite) => {
    const status = invite.state || 'ACTIVE';
    const kind = invite.kind === 'PHONE' ? 'Por telefone' : 'Código';
    const recipient = invite.recipient_label || invite.phone_e164 || (invite.kind === 'CODE' ? 'Partilha manual' : 'Sem identificação');
    const usage = `${Number(invite.uses_count || 0)} de ${Number(invite.max_uses || 1)} utilizações`;
    const action = status === 'ACTIVE'
      ? `<div class="invite-actions"><button class="button" type="button" data-revoke-invite="${escapeHtml(invite.id)}">Revogar</button></div>`
      : '<div class="invite-actions"></div>';
    return `<article class="invite-row">
      <div class="invite-main"><div class="invite-kind">${kind}</div><div class="invite-recipient">${escapeHtml(recipient)}</div></div>
      <time class="invite-date" datetime="${escapeHtml(invite.expires_at)}">Expira ${escapeHtml(formatDate(invite.expires_at))} · ${escapeHtml(usage)}</time>
      <span class="invite-status invite-status-${classes[status] || 'expired'}">${labels[status] || escapeHtml(status)}</span>
      ${action}
    </article>`;
  }).join('');
}

async function loadInvitations() {
  showError($('#invite-error'), '');
  try {
    const result = await fetchJson(`${API_BASE}/admin/invites`);
    state.invitations = result.invitations || [];
    renderInvitations();
  } catch (error) {
    showError($('#invite-error'), error.message);
    $('#invite-list').innerHTML = '';
  }
}

async function createInvitation(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const kind = $('#invite-kind').value;
  const button = $('#invite-submit');
  showError($('#invite-error'), '');
  button.disabled = true;
  const payload = {
    kind,
    ttl_hours: Number($('#invite-ttl').value),
    max_uses: Number($('#invite-max-uses').value),
  };
  const recipient = $('#invite-recipient').value.trim();
  if (recipient) payload.recipient_label = recipient;
  if (kind === 'PHONE') payload.phone = $('#invite-phone').value.trim();

  try {
    const invitation = await fetchJson(`${API_BASE}/admin/invites`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    state.latestInvitation = { ...invitation, phone: payload.phone || '', kind };
    $('#sms-invite').disabled = kind !== 'PHONE';
    $('#invite-created-code').textContent = invitation.code;
    $('#invite-created').classList.remove('hidden');
    $('#copy-invite-code').textContent = 'Copiar código';
    form.reset();
    $('#invite-ttl').value = '48';
    $('#invite-max-uses').value = '1';
    $('#invite-phone-field').classList.add('hidden');
    $('#invite-phone').required = false;
    await loadInvitations();
  } catch (error) {
    showError($('#invite-error'), error.mfaRequired
      ? 'Confirme a sua identidade antes de gerir convites.'
      : error.message);
  } finally {
    button.disabled = false;
  }
}

async function revokeInvitation(id, button) {
  const confirmed = await requestAdminAction({
    title: 'Revogar convite',
    description: 'O código deixará de poder ser utilizado imediatamente.',
    confirmLabel: 'Revogar convite',
    danger: true,
  });
  if (confirmed === null) return;
  button.disabled = true;
  showError($('#invite-error'), '');
  try {
    await fetchJson(`${API_BASE}/admin/invites/${encodeURIComponent(id)}/revoke`, { method: 'POST', body: '{}' });
    await loadInvitations();
  } catch (error) {
    showError($('#invite-error'), error.message);
    button.disabled = false;
  }
}

async function copyInvitationCode() {
  const code = state.latestInvitation?.code;
  if (!code) return;
  try {
    await navigator.clipboard.writeText(code);
    $('#copy-invite-code').textContent = 'Copiado';
  } catch {
    showError($('#invite-error'), 'Não foi possível copiar. Selecione e copie o código manualmente.');
  }
}

function inviteLink() {
  const code = state.latestInvitation?.code;
  return code ? `${location.origin}/?invite=${encodeURIComponent(code)}` : '';
}

async function copyInviteLink() {
  const link = inviteLink();
  if (!link) return;
  try {
    await navigator.clipboard.writeText(link);
    $('#copy-invite-link').textContent = 'Link copiado';
  } catch {
    showError($('#invite-error'), 'Não foi possível copiar o link.');
  }
}

async function shareInvite() {
  const link = inviteLink();
  if (!link) return;
  const code = state.latestInvitation.code;
  if (navigator.share) {
    try {
      await navigator.share({
        title: 'Rede Secreta',
        text: `Junta-te à Rede Secreta com este convite: ${code}\n${link}`,
        url: link,
      });
      return;
    } catch (error) {
      if (error.name === 'AbortError') return;
    }
  }
  await copyInviteLink();
}

function openInviteSms() {
  const code = state.latestInvitation?.code;
  if (!code) return;
  if (state.latestInvitation.kind !== 'PHONE') {
    showError($('#invite-error'), 'Convites por código não têm destinatário SMS. Utilize copiar/link ou partilhar.');
    return;
  }
  const link = inviteLink();
  const message = `Olá! O nível mais alto de privacidade e segurança nas tuas conversas chegou hoje.\n\nJunta-te à Rede Secreta e faz o teu registo através deste convite exclusivo:\n${code}\n\nAcede aqui:\n${link}\n\nEsperamos por ti!`;
  const phone = state.latestInvitation.phone?.replace(/[\s()-]/g, '') || '';
  const separator = /Android/i.test(navigator.userAgent) ? '?' : '&';
  window.location.href = `sms:${phone}${separator}body=${encodeURIComponent(message)}`;
}

function requestAdminAction(options) {
  const dialog = $('#admin-action-dialog');
  const reasonField = $('#admin-action-reason-field');
  const reasonInput = $('#admin-action-reason');
  $('#admin-action-title').textContent = options.title;
  $('#admin-action-description').textContent = options.description;
  $('#admin-action-reason-label').textContent = options.reasonLabel || 'Motivo';
  $('#admin-action-eyebrow').textContent = options.reasonRequired ? 'AÇÃO ADMINISTRATIVA · JUSTIFICATIVA OBRIGATÓRIA' : 'CONFIRMAR AÇÃO';
  reasonField.classList.toggle('hidden', !options.reasonRequired && !options.reasonLabel);
  reasonInput.required = Boolean(options.reasonRequired);
  reasonInput.value = '';
  showError($('#admin-action-error'), '');
  const confirmButton = $('#admin-action-confirm');
  confirmButton.textContent = options.confirmLabel || 'Confirmar';
  confirmButton.classList.toggle('button-danger', Boolean(options.danger));
  confirmButton.classList.toggle('button-primary', !options.danger);
  return new Promise((resolve) => {
    state.pendingAdminAction = resolve;
    dialog.showModal();
    if (options.reasonRequired || options.reasonLabel) reasonInput.focus();
    else confirmButton.focus();
  });
}

function finishAdminAction(value) {
  const resolve = state.pendingAdminAction;
  state.pendingAdminAction = null;
  const dialog = $('#admin-action-dialog');
  if (dialog.open) dialog.close();
  if (resolve) resolve(value);
}

function submitAdminAction(event) {
  event.preventDefault();
  const reason = $('#admin-action-reason').value.trim();
  if ($('#admin-action-reason').required && reason.length < 3) {
    showError($('#admin-action-error'), 'Informe um motivo com pelo menos 3 caracteres.');
    $('#admin-action-reason').focus();
    return;
  }
  finishAdminAction(reason);
}

async function loadAdminOverview() {
  const [overview, audit] = await Promise.all([
    fetchJson(`${API_BASE}/admin/overview`),
    fetchJson(`${API_BASE}/admin/audit?limit=12`),
  ]);
  state.overview = overview.totals || {};
  state.audit = audit.audit || [];
  renderAdmin();
}

async function loadAdmin() {
  showError($('#admin-error'), '');
  const mfaCard = $('#admin-mfa-card');
  mfaCard.classList.toggle('hidden', Boolean(state.user?.mfa_enabled));
  if (!state.user?.mfa_enabled) {
    $('#admin-overview').innerHTML = '';
    $('#audit-list').innerHTML = '';
    $('#invite-list').innerHTML = '';
    $('#application-list').innerHTML = '';
    $('#admin-user-list').innerHTML = '';
    $('#deletion-admin-list').innerHTML = '';
    return;
  }
  try {
    await loadAdminOverview();
  } catch (error) {
    showError($('#admin-error'), error.message);
  }
  await Promise.all([loadInvitations(), loadApplications(), loadAdminUsers(), loadDeletionRequests()]);
}

async function startMfaSetup() {
  const button = $('#mfa-setup-button');
  showError($('#mfa-error'), '');
  button.disabled = true;
  try {
    const result = await fetchJson(`${API_BASE}/auth/mfa/setup`, { method: 'POST', body: '{}' });
    state.mfaSetup = result;
    $('#mfa-secret').textContent = result.secret;
    $('#mfa-otpauth').textContent = result.otpauth;
    $('#mfa-setup-details').classList.remove('hidden');
    $('#mfa-code').focus();
  } catch (error) {
    showError($('#mfa-error'), error.message);
  } finally {
    button.disabled = false;
  }
}

async function enableMfa(event) {
  event.preventDefault();
  showError($('#mfa-error'), '');
  const button = event.currentTarget.querySelector('button[type="submit"]');
  button.disabled = true;
  try {
    await fetchJson(`${API_BASE}/auth/mfa/enable`, {
      method: 'POST',
      body: JSON.stringify({ code: $('#mfa-code').value.trim() }),
    });
    state.user.mfa_enabled = true;
    state.mfaSetup = null;
    renderUser();
    await loadAdmin();
  } catch (error) {
    showError($('#mfa-error'), error.message);
  } finally {
    button.disabled = false;
  }
}

function switchAuthMode(mode) {
  const login = mode === 'login';
  $('#login-form').classList.toggle('hidden', !login);
  $('#register-kind-wrap').classList.toggle('hidden', login);
  $('#forgot-password-open').classList.toggle('hidden', !login);
  $('#auth-mode-login').classList.toggle('active', login);
  $('#auth-mode-register').classList.toggle('active', !login);
  $('#auth-mode-login').setAttribute('aria-selected', String(login));
  $('#auth-mode-register').setAttribute('aria-selected', String(!login));
  $('#auth-title').textContent = login ? 'Entre na sua conta' : $('#register-kind').value === 'CONTACT' ? 'Criar conta privada' : 'Faça a sua candidatura';
  $('#auth-description').textContent = login ? 'Aceda ao seu espaço privado.' : 'O acesso começa com um convite válido.';
  showError($('#login-error'), '');
  showError($('#register-error'), '');
  showError($('#contact-register-error'), '');
  $('#register-status').classList.add('hidden');
  $('#contact-register-status').classList.add('hidden');
  if (login) {
    $('#register-form').classList.add('hidden');
    $('#contact-register-form').classList.add('hidden');
  } else {
    updateRegistrationMode();
  }
}

function updateRegistrationMode() {
  if ($('#auth-mode-login').classList.contains('active')) {
    $('#register-form').classList.add('hidden');
    $('#contact-register-form').classList.add('hidden');
    return;
  }
  const isContact = $('#register-kind').value === 'CONTACT';
  $('#register-form').classList.toggle('hidden', isContact);
  $('#contact-register-form').classList.toggle('hidden', !isContact);
  if (isContact) {
    $('#auth-title').textContent = 'Criar conta privada';
    $('#auth-description').textContent = 'Apenas contactos diretos autorizados.';
  } else {
    $('#auth-title').textContent = 'Faça a sua candidatura';
    $('#auth-description').textContent = 'O acesso começa com um convite válido.';
  }
}
function startMatrixRain() {
  const canvas = $('#matrix-rain');
  if (!canvas || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const context = canvas.getContext('2d');
  const stage = canvas.parentElement;
  const fontSize = 14;
  const glyphs = 'アカサタナハマヤラワ012345789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  let drops = [];
  let width = 0;
  let height = 0;
  let frame = 0;

  const resize = () => {
    const ratio = Math.min(window.devicePixelRatio || 1, 2);
    width = stage.clientWidth;
    height = stage.clientHeight;
    canvas.width = Math.floor(width * ratio);
    canvas.height = Math.floor(height * ratio);
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;
    context.setTransform(ratio, 0, 0, ratio, 0, 0);
    drops = Array.from({ length: Math.ceil(width / fontSize) }, () => Math.random() * -height / fontSize);
  };
  if ('ResizeObserver' in window) new ResizeObserver(resize).observe(stage);
  const draw = () => {
    frame += 1;
    if (!document.hidden && frame % 2 === 0) {
      context.fillStyle = 'rgba(7, 17, 25, 0.12)';
      context.fillRect(0, 0, width, height);
      context.fillStyle = 'rgba(54, 240, 174, 0.62)';
      context.font = `${fontSize}px monospace`;
      for (let column = 0; column < drops.length; column += 1) {
        const x = column * fontSize;
        const y = drops[column] * fontSize;
        context.fillText(glyphs[Math.floor(Math.random() * glyphs.length)], x, y);
        drops[column] += 0.03 + Math.random() * 0.035;
        if (y > height && Math.random() > 0.975) drops[column] = 0;
      }
    }
    window.requestAnimationFrame(draw);
  };
  resize();
  window.addEventListener('resize', resize);
  window.requestAnimationFrame(draw);
}

let userSearchTimer;
function updateVisibleViewport() {
  const height = window.visualViewport?.height || window.innerHeight;
  document.documentElement.style.setProperty('--visible-viewport-height', `${Math.round(height)}px`);
}

function handleCommunityClick(event) {
  const profileButton = event.target.closest('[data-open-member-profile]');
  if (profileButton) {
    openMemberProfile(profileButton.dataset.openMemberProfile);
    return;
  }
  const toggle = event.target.closest('[data-toggle-community-comments]');
  if (toggle) {
    const messageId = toggle.dataset.toggleCommunityComments;
    const expanded = state.expandedCommunityComments.has(messageId);
    if (expanded) state.expandedCommunityComments.delete(messageId);
    else state.expandedCommunityComments.add(messageId);
    renderMessages();
    if (!expanded && !state.communityComments[messageId]?.loaded) {
      loadCommunityComments(messageId).catch((error) => {
        const panel = $(`#community-list [data-community-comments-panel="${CSS.escape(messageId)}"]`);
        showError(panel?.querySelector('[data-community-comment-error]'), error.message);
      });
    }
    return;
  }
  const more = event.target.closest('[data-more-community-comments]');
  if (more) {
    const messageId = more.dataset.moreCommunityComments;
    loadCommunityComments(messageId, state.communityComments[messageId]?.next_before).catch((error) => {
      const panel = $(`#community-list [data-community-comments-panel="${CSS.escape(messageId)}"]`);
      showError(panel?.querySelector('[data-community-comment-error]'), error.message);
    });
    return;
  }
  const editMessage = event.target.closest('[data-start-edit-community-message]');
  if (editMessage) {
    state.editingCommunityMessageId = editMessage.dataset.startEditCommunityMessage;
    renderMessages();
    $('#community-list').querySelector('[data-save-community-message] textarea')?.focus();
    return;
  }
  if (event.target.closest('[data-cancel-community-message]')) {
    state.editingCommunityMessageId = null;
    renderMessages();
    return;
  }
  const deleteMessage = event.target.closest('[data-delete-community-message]');
  if (deleteMessage) {
    deleteCommunityMessage(deleteMessage.dataset.deleteCommunityMessage);
    return;
  }
  const messageReaction = event.target.closest('[data-community-message-reaction]');
  if (messageReaction) {
    reactToCommunityTarget(messageReaction.dataset.communityMessageReaction, messageReaction.dataset.emoji);
    return;
  }
  const commentReaction = event.target.closest('[data-community-comment-reaction]');
  if (commentReaction) {
    reactToCommunityTarget(commentReaction.dataset.messageId, commentReaction.dataset.emoji, commentReaction.dataset.communityCommentReaction);
    return;
  }
  const reply = event.target.closest('[data-reply-community-comment]');
  if (reply) {
    const messageId = reply.dataset.messageId;
    state.replyingCommunityComment = { messageId, parentId: reply.dataset.replyCommunityComment, author: reply.dataset.author };
    renderMessages();
    $('#community-list').querySelector(`[data-create-community-comment="${messageId}"] textarea`)?.focus();
    return;
  }
  if (event.target.closest('[data-cancel-community-reply]')) {
    state.replyingCommunityComment = null;
    renderMessages();
    return;
  }
  const editComment = event.target.closest('[data-start-edit-community-comment]');
  if (editComment) {
    state.editingCommunityComment = { messageId: editComment.dataset.messageId, commentId: editComment.dataset.startEditCommunityComment };
    renderMessages();
    $('#community-list').querySelector('[data-save-community-comment] textarea')?.focus();
    return;
  }
  if (event.target.closest('[data-cancel-community-comment]')) {
    state.editingCommunityComment = null;
    renderMessages();
    return;
  }
  const deleteComment = event.target.closest('[data-delete-community-comment]');
  if (deleteComment) deleteCommunityComment(deleteComment.dataset.messageId, deleteComment.dataset.deleteCommunityComment);
}

function handleCommunitySubmit(event) {
  const form = event.target.closest('form');
  if (!form) return;
  if (form.matches('[data-create-community-comment]')) createCommunityComment(event);
  else if (form.matches('[data-save-community-message]')) saveCommunityMessage(event);
  else if (form.matches('[data-save-community-comment]')) saveCommunityComment(event);
}

function showReauthLock(mfaEnabled) {
  state.reauthLocked = true;
  const dialog = $('#reauth-dialog');
  if (!dialog) return;
  $('#reauth-label').textContent = mfaEnabled ? 'Código de confirmação de identidade' : 'Palavra-passe da conta';
  const input = $('#reauth-code');
  input.type = mfaEnabled ? 'text' : 'password';
  input.value = '';
  input.inputMode = mfaEnabled ? 'numeric' : 'text';
  input.maxLength = mfaEnabled ? 6 : 128;
  input.pattern = mfaEnabled ? '[0-9]{6}' : null;
  input.autocomplete = mfaEnabled ? 'one-time-code' : 'current-password';
  showError($('#reauth-error'), '');
  if (!dialog.open) dialog.showModal();
  input.focus();
}

function hideReauthLock() {
  state.reauthLocked = false;
  const dialog = $('#reauth-dialog');
  if (dialog?.open) dialog.close();
}

async function markSessionBackground(keepalive = false) {
  if (!state.user) return;
  try {
    await fetchJson(`${API_BASE}/auth/activity/background`, { method: 'POST', body: '{}', keepalive });
  } catch (error) {
    if (error.status === 401) {
      state.user = null;
      renderShell();
    }
  }
}

async function resumeSession() {
  if (!state.user) return;
  try {
    const result = await fetchJson(`${API_BASE}/auth/activity/resume`, { method: 'POST', body: '{}' });
    if (result.locked) showReauthLock(result.mfa_enabled);
  } catch (error) {
    if (error.status === 401) {
      state.user = null;
      renderShell();
    } else if (error.code === 'REAUTH_REQUIRED') {
      showReauthLock(state.user.mfa_enabled);
    }
  }
}

async function verifyReauthentication(event) {
  event.preventDefault();
  const button = event.currentTarget.querySelector('button[type="submit"]');
  const input = $('#reauth-code');
  const code = input.value.trim();
  if (!code) {
    showError($('#reauth-error'), 'Introduza o código de segurança.');
    input.focus();
    return;
  }
  button.disabled = true;
  showError($('#reauth-error'), '');
  try {
    await fetchJson(`${API_BASE}/auth/reauth/verify`, {
      method: 'POST',
      body: JSON.stringify({ code }),
    });
    input.value = '';
    hideReauthLock();
  } catch (error) {
    showError($('#reauth-error'), error.message);
    input.select();
  } finally {
    button.disabled = false;
  }
}

function bindEvents() {
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) markSessionBackground();
    else resumeSession();
  });
  window.addEventListener('pagehide', () => markSessionBackground(true));
  window.addEventListener('pageshow', (event) => {
    if (event.persisted) loadSession();
  });
  updateVisibleViewport();
  window.visualViewport?.addEventListener('resize', updateVisibleViewport);
  window.addEventListener('resize', updateVisibleViewport);
  $('#login-form').addEventListener('submit', handleLogin);
  $('#register-form').addEventListener('submit', handleRegister);
  $('#contact-register-form').addEventListener('submit', handleContactRegister);
  $('#forgot-password-form').addEventListener('submit', requestPasswordReset);
  $('#password-reset-form').addEventListener('submit', resetPassword);
  $('#email-verification-form').addEventListener('submit', verifyEmail);
  $('#forgot-password-open').addEventListener('click', openForgotPassword);
  $('#forgot-password-back').addEventListener('click', showLoginForm);
  $('#password-reset-back').addEventListener('click', showLoginForm);
  $('#logout-button').addEventListener('click', doLogout);
  $('#mobile-logout-button').addEventListener('click', doLogout);
  $('#resend-verification-button').addEventListener('click', resendVerification);
  $('#community-form').addEventListener('submit', publishMessage);
  $('#reauth-form').addEventListener('submit', verifyReauthentication);
  $('#reauth-dialog').addEventListener('cancel', (event) => event.preventDefault());
  $('#community-list').addEventListener('click', handleCommunityClick);
  $('#community-list').addEventListener('submit', handleCommunitySubmit);
  $('#members-list').addEventListener('click', (event) => {
    const button = event.target.closest('[data-open-member-profile]');
    if (button) openMemberProfile(button.dataset.openMemberProfile);
  });
  $('#notifications-button').addEventListener('click', () => {
    const panel = $('#notifications-panel');
    const opening = panel.classList.contains('hidden');
    panel.classList.toggle('hidden', !opening);
    $('#notifications-button').setAttribute('aria-expanded', String(opening));
    if (opening) loadNotificationCenter().catch((error) => showError($('#auth-global-error'), error.message));
  });
  $('#notifications-refresh').addEventListener('click', () => loadNotificationCenter().catch((error) => showError($('#auth-global-error'), error.message)));
  $('#notifications-list').addEventListener('click', (event) => {
    const button = event.target.closest('[data-open-notification]');
    if (button) openNotification(button.dataset.openNotification).catch((error) => showError($('#auth-global-error'), error.message));
  });
  $('#notifications-panel').addEventListener('change', async (event) => {
    const input = event.target.closest('[data-notification-muted]');
    if (!input) return;
    const muted = new Set(state.mutedNotificationKinds);
    if (input.checked) muted.add(input.dataset.notificationMuted);
    else muted.delete(input.dataset.notificationMuted);
    try {
      const result = await fetchJson(`${API_BASE}/notifications/preferences`, {
        method: 'PATCH',
        body: JSON.stringify({ muted_kinds: [...muted] }),
      });
      state.mutedNotificationKinds = result.preferences?.muted_kinds || [];
      renderNotificationCenter();
    } catch (error) {
      input.checked = !input.checked;
      showError($('#auth-global-error'), error.message);
    }
  });
  $('#member-profile-close').addEventListener('click', () => $('#member-profile-dialog').close());
  $('#member-profile-dialog').addEventListener('click', (event) => {
    if (event.target === $('#member-profile-dialog')) $('#member-profile-dialog').close();
  });
  $('#member-profile-dialog').addEventListener('close', () => { state.viewedProfileId = null; });
  $('#member-profile-chat').addEventListener('click', () => {
    const userId = state.viewedProfileId;
    $('#member-profile-dialog').close();
    if (userId) openChat(userId);
  });
  $('#profile-form').addEventListener('submit', submitProfile);
  $('#profile-email-form').addEventListener('submit', saveProfileEmail);
  $('#push-device-refresh').addEventListener('click', loadPushDevices);
  $('#push-device-list').addEventListener('click', (event) => {
    const button = event.target.closest('[data-revoke-push-device]');
    if (button) revokePushDevice(button.dataset.revokePushDevice, button);
  });
  $('#deletion-request-form').addEventListener('submit', submitDeletionRequest);
  $('#deletion-request-cancel').addEventListener('click', cancelDeletionRequest);
  $('#pending-delete-button').addEventListener('click', requestPendingAccountDeletion);
  $('#profile-avatar-emoji').addEventListener('input', () => setAvatar($('#profile-avatar'), $('#profile-avatar-emoji').value, state.user?.display_name));
  $('#invite-form').addEventListener('submit', createInvitation);
  $('#invite-kind').addEventListener('change', () => {
    const phoneInvite = $('#invite-kind').value === 'PHONE';
    $('#invite-phone-field').classList.toggle('hidden', !phoneInvite);
    $('#invite-phone').required = phoneInvite;
  });
  $('#copy-invite-code').addEventListener('click', copyInvitationCode);
  $('#copy-invite-link').addEventListener('click', copyInviteLink);
  $('#share-invite').addEventListener('click', shareInvite);
  $('#sms-invite').addEventListener('click', openInviteSms);
  $('#register-kind').addEventListener('change', updateRegistrationMode);
  $('#contact-invite-create').addEventListener('click', createContactInvitation);
  $('#contact-invite-copy').addEventListener('click', copyContactInvitation);
  $('#contact-invite-link-copy').addEventListener('click', copyContactInviteLink);
  $('#contact-invite-share').addEventListener('click', shareContactInvite);
  $('#contact-accept-form').addEventListener('submit', acceptContactInvitation);
  $('#contact-reject-button').addEventListener('click', rejectContactInvitation);
  $('#contact-refresh').addEventListener('click', loadContacts);
  $('#contacts-list').addEventListener('click', (event) => {
    const profileButton = event.target.closest('[data-open-contact-profile]');
    if (profileButton) return openMemberProfile(profileButton.dataset.openContactProfile, true);
    const remove = event.target.closest('[data-remove-contact]');
    if (remove) return removeContact(remove.dataset.removeContact, remove);
    const button = event.target.closest('[data-open-chat]');
    if (button) openChat(button.dataset.openChat);
  });
  $('#contact-invitations-list').addEventListener('click', (event) => {
    const button = event.target.closest('[data-revoke-contact-invite]');
    if (button) revokeContactInvitation(button.dataset.revokeContactInvite, button);
  });
  $('#chat-compose-form').addEventListener('submit', submitChatMessage);
  $('#chat-audio-button').addEventListener('click', startChatAudioRecording);
  $('#chat-messages').addEventListener('playing', (event) => {
    if (event.target.matches?.('audio[data-audio-player]')) reportAudioPlayed(event.target);
  }, true);
  $('#chat-audio-stop').addEventListener('click', stopChatAudioRecording);
  $('#chat-audio-cancel').addEventListener('click', cancelChatAudioRecording);
  $('#chat-e2ee-enable').addEventListener('click', requestChatE2eeActivation);
  $('#chat-reauth-submit').addEventListener('click', reauthorizeE2eeDevice);
  $('#chat-recovery-confirm-submit').addEventListener('click', () => {
    confirmRecoveryKeySaved().catch((error) => showError($('#chat-e2ee-error'), error.message));
  });
  $('#chat-upgrade-submit').addEventListener('click', async () => {
    const input = $('#chat-upgrade-password');
    const button = $('#chat-upgrade-submit');
    showError($('#chat-e2ee-error'), '');
    if (!input.value) { showError($('#chat-e2ee-error'), 'Introduza a sua senha para gerar a chave de recuperação própria.'); return; }
    button.disabled = true;
    try { await upgradeRecoveryBackup(input.value); input.value = ''; } catch (error) { showError($('#chat-e2ee-error'), error.message); } finally { button.disabled = false; }
  });
  $('#chat-e2ee-devices-open').addEventListener('click', () => {
    loadMyE2eeDevices().catch((error) => showError($('#chat-e2ee-error'), error.message));
  });
  $('#chat-e2ee-devices').addEventListener('click', (event) => {
    const button = event.target.closest('[data-revoke-e2ee-device]');
    if (button) revokeE2eeDevice(button.dataset.revokeE2eeDevice, button);
  });
  $('#chat-attachment-button').addEventListener('click', () => $('#chat-attachment-input').click());
  $('#chat-attachment-input').addEventListener('change', () => {
    const files = Array.from($('#chat-attachment-input').files || []);
    $('#chat-attachment-list').textContent = files.map((file) => `${file.name} (${Math.ceil(file.size / 1024)} KB)`).join(' · ');
  });
  $('#chat-recovery-copy').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText($('#chat-recovery-created-key').value);
      $('#chat-recovery-copy').textContent = 'Copiado';
    } catch {
      $('#chat-recovery-created-key').select();
      showError($('#chat-e2ee-error'), 'Selecione e copie a chave de recuperação manualmente.');
    }
  });
  $('#chat-peer-header').addEventListener('click', (event) => {
    if (event.target.closest('[data-chat-back]')) {
      cancelChatAudioRecording();
      clearChatAudioUrls();
      state.activeChatId = null;
      state.activeChatKeys = null;
      state.chatMessages = [];
      renderChats();
      renderChatMessages();
      return;
    }
    const button = event.target.closest('[data-mark-chat-unread]');
    if (button) markChatUnread(button.dataset.markChatUnread);
  });
  $('#chat-list').addEventListener('click', (event) => {
    const button = event.target.closest('[data-open-existing-chat]');
    if (button) openExistingChat(button.dataset.openExistingChat);
  });
  $('#chat-messages').addEventListener('click', (event) => {
    const audioButton = event.target.closest('[data-audio-load]');
    if (audioButton) return loadChatAudio(audioButton);
    const attachmentButton = event.target.closest('[data-attachment-message]');
    if (attachmentButton) {
      const message = state.chatMessages.find((item) => item.id === attachmentButton.dataset.attachmentMessage);
      const metadata = message?.decrypted?.attachments?.[Number(attachmentButton.dataset.attachmentIndex)];
      return downloadAttachment(message, metadata, attachmentButton);
    }
    const retry = event.target.closest('[data-chat-retry]');
    if (retry) return retryChatMessage(retry.dataset.chatRetry);
    const react = event.target.closest('[data-chat-reaction]');
    if (react) return reactToChatMessage(react.dataset.chatReaction, react.dataset.emoji);
    const reply = event.target.closest('[data-chat-reply]');
    if (reply) {
      state.replyTo = reply.dataset.chatReply;
      state.editingMessageId = null;
      renderReplyPreview();
      $('#chat-message-input').focus();
      return;
    }
    const edit = event.target.closest('[data-chat-edit]');
    if (edit) {
      const message = state.chatMessages.find((item) => item.id === edit.dataset.chatEdit);
      if (!message) return;
      state.editingMessageId = message.id;
      state.replyTo = null;
      $('#chat-message-input').value = message.body || '';
      renderReplyPreview();
      $('#chat-message-input').focus();
      return;
    }
    const remove = event.target.closest('[data-chat-delete]');
    if (remove) deleteChatMessage(remove.dataset.chatDelete);
    const hide = event.target.closest('[data-chat-hide]');
    if (hide) deleteChatMessage(hide.dataset.chatHide, 'me');
  });
  $('#chat-search').addEventListener('input', renderChats);
  $('#refresh-invites').addEventListener('click', loadInvitations);
  $('#refresh-applications').addEventListener('click', loadApplications);
  $('#application-status-filter').addEventListener('change', loadApplications);
  $('#refresh-users').addEventListener('click', loadAdminUsers);
  $('#user-status-filter').addEventListener('change', loadAdminUsers);
  $('#refresh-deletion-requests').addEventListener('click', loadDeletionRequests);
  $('#user-search').addEventListener('input', () => {
    clearTimeout(userSearchTimer);
    userSearchTimer = setTimeout(loadAdminUsers, 250);
  });
  $('#application-list').addEventListener('click', (event) => {
    const button = event.target.closest('[data-review-application]');
    if (button) reviewApplication(button.dataset.applicationId, button.dataset.reviewApplication, button);
  });
  $('#admin-user-list').addEventListener('click', (event) => {
    const remove = event.target.closest('[data-user-delete]');
    if (remove) return permanentlyDeleteContact(remove.dataset.userDelete, remove);
    const button = event.target.closest('[data-user-action]');
    if (button) manageUser(button.dataset.userId, button.dataset.userAction, button);
  });
  $('#deletion-admin-list').addEventListener('click', (event) => {
    const button = event.target.closest('[data-deletion-action]');
    if (button) decideDeletionRequest(button.dataset.deletionId, button.dataset.deletionAction, button);
  });
  $('#admin-action-form').addEventListener('submit', submitAdminAction);
  $('#admin-action-cancel').addEventListener('click', () => finishAdminAction(null));
  $('#admin-action-dialog').addEventListener('close', () => {
    if (state.pendingAdminAction) {
      const resolve = state.pendingAdminAction;
      state.pendingAdminAction = null;
      resolve(null);
    }
  });
  $('#invite-list').addEventListener('click', (event) => {
    const button = event.target.closest('[data-revoke-invite]');
    if (button) revokeInvitation(button.dataset.revokeInvite, button);
  });
  $('#mfa-setup-button').addEventListener('click', startMfaSetup);
  $('#mfa-enable-form').addEventListener('submit', enableMfa);
  $('#copy-mfa-secret').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText($('#mfa-secret').textContent);
      $('#copy-mfa-secret').textContent = 'Copiado';
    } catch {
      showError($('#mfa-error'), 'Não foi possível copiar. Selecione e copie a chave manualmente.');
    }
  });
  $('#auth-mode-login').addEventListener('click', () => switchAuthMode('login'));
  $('#auth-mode-register').addEventListener('click', () => switchAuthMode('register'));
  document.querySelectorAll('.side-link[data-tab]').forEach((button) => {
    button.addEventListener('click', () => setTab(button.dataset.tab));
  });
  document.querySelectorAll('[data-view-link]').forEach((link) => {
    link.addEventListener('click', (event) => {
      event.preventDefault();
      setTab(link.dataset.viewLink);
    });
  });
  $('#members-search').addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(loadMembers, 250);
  });
  window.addEventListener('rede-secreta-push-token', async (event) => {
    const { token, deviceName } = event.detail || {};
    if (!state.user || typeof token !== 'string' || !token) return;
    try {
      await fetchJson(`${API_BASE}/pushy/devices`, {
        method: 'POST',
        body: JSON.stringify({ token, device_name: deviceName }),
      });
      window.RedeSecretaAndroid?.onRegistrationResult(true, 200);
      if (state.tab === 'profile') await loadPushDevices();
    } catch (error) {
      window.RedeSecretaAndroid?.onRegistrationResult(false, Number(error.status) || 0);
      if (state.tab === 'profile') showError($('#push-device-error'), error.message);
    }
  });
  window.addEventListener('rede-secreta-push-open', (event) => {
    handleNativePushOpen(event.detail).catch((error) => {
      showError($('#chat-error'), error.message);
    });
  });
}

async function applyInviteLink(code) {
  if (!code) return;
  $('#auth-mode-register').classList.remove('hidden');
  switchAuthMode('register');
  try {
    let invitation;
    try {
      invitation = await fetchJson(`${API_BASE}/auth/invite/${encodeURIComponent(code)}`);
    } catch (memberError) {
      if (memberError.status !== 404) throw memberError;
      invitation = await fetchJson(`${API_BASE}/auth/contact-invite/${encodeURIComponent(code)}`);
    }
    if (invitation.kind === 'CONTACT') {
      $('#register-kind').value = 'CONTACT';
      $('#contact-register-invite').value = code;
    } else {
      $('#register-kind').value = 'MEMBER';
      $('#register-invite').value = code;
    }
    updateRegistrationMode();
  } catch (error) {
    showError($('#register-error'), error.message);
  }
}

function syncThemeControl() {
  const theme = document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
  document.querySelectorAll('#theme-toggle, #theme-toggle-auth').forEach((button) => {
    if (!button) return;
    button.setAttribute('aria-label', theme === 'dark' ? 'Usar tema claro' : 'Usar tema escuro');
    button.setAttribute('aria-pressed', theme === 'dark' ? 'true' : 'false');
    button.textContent = theme === 'dark' ? '☀' : '◐';
  });
}

function toggleTheme() {
  const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  localStorage.setItem('classifield-theme', next);
  syncThemeControl();
}

document.addEventListener('DOMContentLoaded', async () => {
  $('#current-year').textContent = new Date().getFullYear();
  syncThemeControl();
  $('#theme-toggle')?.addEventListener('click', toggleTheme);
  $('#theme-toggle-auth')?.addEventListener('click', toggleTheme);
  bindEvents();
  renderShell();
  const route = new URL(window.location.href);
  const fragment = new URLSearchParams(route.hash.slice(1));
  state.emailVerificationToken = fragment.get('verify_email') || route.searchParams.get('verify_email') || '';
  state.passwordResetToken = fragment.get('reset_password') || route.searchParams.get('reset_password') || '';
  const inviteCode = route.searchParams.get('invite') || '';
  if (state.emailVerificationToken || state.passwordResetToken) {
    window.history.replaceState(null, '', route.pathname);
    $('#login-form').classList.add('hidden');
    $('#register-form').classList.add('hidden');
    $('#forgot-password-form').classList.add('hidden');
    $('#forgot-password-open').classList.add('hidden');
    $('#auth-mode-login').classList.add('hidden');
    $('#auth-mode-register').classList.add('hidden');
    if (state.emailVerificationToken) {
      $('#email-verification-form').classList.remove('hidden');
      $('#auth-title').textContent = 'Confirmar email';
      $('#auth-description').textContent = 'Confirme o endereço associado à sua conta.';
    } else {
      $('#password-reset-form').classList.remove('hidden');
      $('#auth-title').textContent = 'Definir nova senha';
      $('#auth-description').textContent = 'Escolha uma senha segura para a sua conta.';
    }
  }
  startMatrixRain();
  if (inviteCode) {
    route.searchParams.delete('invite');
    window.history.replaceState(null, '', route.pathname + (route.searchParams.toString() ? `?${route.searchParams}` : '') + route.hash);
    await applyInviteLink(inviteCode);
  }
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }
  if (!state.emailVerificationToken && !state.passwordResetToken) await loadSession();
});
