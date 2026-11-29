/* NEXUS-X · Capa de acceso por roles (alumno, docente, administrador).
 * Hashing seguro con Web Crypto PBKDF2 + salt aleatorio (nunca contraseñas en texto plano).
 * Matriz centralizada de permisos para visibilidad en UI y bloqueo en código/comandos. */
(function (root) {
  'use strict';

  const ROLES = Object.freeze({
    ALUMNO: 'alumno',
    DOCENTE: 'docente',
    ADMIN: 'administrador'
  });

  const VALID_ROLES = new Set([ROLES.ALUMNO, ROLES.DOCENTE, ROLES.ADMIN]);

  const ROLE_LABELS = Object.freeze({
    alumno: 'Alumno',
    docente: 'Docente',
    administrador: 'Administrador'
  });

  const ALUMNO_VIEWS = new Set(['dashboard', 'research', 'ai', 'qr', 'lens', 'documents']);
  const DOCENTE_VIEWS = new Set([...ALUMNO_VIEWS, 'experiments', 'inventory', 'reports']);
  const ADMIN_VIEWS = new Set([...DOCENTE_VIEWS, 'settings']);

  const ALUMNO_ACTIONS = new Set([
    'open_view', 'search_inventory', 'open_item', 'search_documents', 'open_document',
    'research', 'open_qr', 'start_camera', 'stop_camera', 'analyze_camera',
    'open_lens', 'start_lens_camera', 'stop_lens_camera', 'analyze_lens_camera',
    'identify_lens_code', 'get_lens_context', 'open_calendar', 'create_note',
    'status', 'clear_chat', 'start_voice', 'stop_voice',
    'get_inventory', 'get_documents', 'get_activity', 'get_state',
    'read_hardware_sensor', 'sequence'
  ]);

  const DOCENTE_ACTIONS = new Set([
    ...ALUMNO_ACTIONS,
    'generate_experiment', 'create_calendar_event', 'toggle_web', 'web_search',
    'set_hardware_led', 'export_report', 'sync_drive'
  ]);

  const ROLE_PERMISSIONS = Object.freeze({
    alumno: Object.freeze({
      views: ALUMNO_VIEWS,
      actions: ALUMNO_ACTIONS,
      canEditInventory: false,
      canManageUsers: false,
      canGenerateExperiments: false,
      canAccessSettings: false,
      canSyncDrive: false
    }),
    docente: Object.freeze({
      views: DOCENTE_VIEWS,
      actions: DOCENTE_ACTIONS,
      canEditInventory: false,
      canManageUsers: false,
      canGenerateExperiments: true,
      canAccessSettings: false,
      canSyncDrive: true
    }),
    administrador: Object.freeze({
      views: ADMIN_VIEWS,
      actions: new Set(['*']),
      canEditInventory: true,
      canManageUsers: true,
      canGenerateExperiments: true,
      canAccessSettings: true,
      canSyncDrive: true
    })
  });

  const USERS_KEY = 'nexus_x_users_v1';
  const SESSION_KEY = 'nexus_x_session_v1';
  const DEFAULT_PBKDF2_ITERATIONS = 100000;

  function toHex(bytes) {
    return Array.from(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes))
      .map(b => b.toString(16).padStart(2, '0'))
      .join('');
  }

  function fromHex(hex) {
    const clean = String(hex || '').replace(/[^0-9a-f]/gi, '');
    const out = new Uint8Array(Math.floor(clean.length / 2));
    for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
    return out;
  }

  function constantTimeEqual(a, b) {
    const s1 = String(a || '');
    const s2 = String(b || '');
    if (s1.length !== s2.length) return false;
    let diff = 0;
    for (let i = 0; i < s1.length; i++) diff |= s1.charCodeAt(i) ^ s2.charCodeAt(i);
    return diff === 0;
  }

  async function hashPassword(password, { saltHex = '', iterations = DEFAULT_PBKDF2_ITERATIONS, cryptoObj = globalThis.crypto } = {}) {
    const pwd = String(password || '');
    if (pwd.length < 4) throw new Error('La contraseña debe tener al menos 4 caracteres.');
    if (!cryptoObj?.subtle || !cryptoObj?.getRandomValues) {
      throw new Error('Web Crypto PBKDF2 no disponible en este entorno.');
    }
    const salt = saltHex ? fromHex(saltHex) : cryptoObj.getRandomValues(new Uint8Array(16));
    const keyMaterial = await cryptoObj.subtle.importKey(
      'raw',
      new TextEncoder().encode(pwd),
      'PBKDF2',
      false,
      ['deriveBits']
    );
    const derived = await cryptoObj.subtle.deriveBits(
      { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
      keyMaterial,
      256
    );
    return {
      algo: 'PBKDF2-SHA256',
      iterations,
      salt: toHex(salt),
      hash: toHex(new Uint8Array(derived))
    };
  }

  async function verifyPassword(password, record, cryptoObj = globalThis.crypto) {
    if (!record || !record.salt || !record.hash) return false;
    try {
      const derived = await hashPassword(password, {
        saltHex: record.salt,
        iterations: Number(record.iterations || DEFAULT_PBKDF2_ITERATIONS),
        cryptoObj
      });
      return constantTimeEqual(derived.hash, record.hash);
    } catch {
      return false;
    }
  }

  function canRoleAccessView(role, view) {
    const perms = ROLE_PERMISSIONS[role];
    if (!perms) return false;
    return perms.views.has(String(view || ''));
  }

  function canRoleExecuteAction(role, actionName, actionObj = null) {
    const perms = ROLE_PERMISSIONS[role];
    if (!perms) return false;
    if (perms.actions.has('*')) return true;
    const name = String(actionName || '').trim();
    if (!perms.actions.has(name)) return false;
    if (name === 'open_view' && actionObj) {
      const targetView = String(actionObj.view || actionObj.query || '').trim();
      if (targetView && !perms.views.has(targetView)) return false;
    }
    if (name === 'sequence' && Array.isArray(actionObj?.steps)) {
      return actionObj.steps.every(step => canRoleExecuteAction(role, step?.action, step));
    }
    return true;
  }

  function createRolesAuthModule(ctx = {}) {
    const {
      $, $$, state, readJsonStorage, writeStorage, toast, showModal, hideModal, saveActivity
    } = ctx;
    const cryptoObj = ctx.crypto || globalThis.crypto;
    const pbkdf2Iterations = Number(ctx.pbkdf2Iterations || DEFAULT_PBKDF2_ITERATIONS);
    const escapeHtml = root.NexusSecurityIds?.escapeHtml || (s => String(s ?? ''));

    let users = [];
    let session = loadStoredSession();
    let readyPromise = null;

    function loadStoredSession() {
      const saved = readJsonStorage?.(SESSION_KEY, null);
      if (saved && VALID_ROLES.has(saved.role) && typeof saved.username === 'string' && saved.username) {
        return {
          username: saved.username,
          displayName: String(saved.displayName || saved.username),
          role: saved.role,
          signedInAt: saved.signedInAt || new Date().toISOString()
        };
      }
      // Sesión inicial por defecto compatible con el arranque offline-first
      return {
        username: 'admin',
        displayName: 'Administrador',
        role: ROLES.ADMIN,
        signedInAt: new Date().toISOString()
      };
    }

    function persistSession() {
      try { writeStorage?.(SESSION_KEY, JSON.stringify(session)); } catch {}
    }

    function persistUsers() {
      writeStorage?.(USERS_KEY, JSON.stringify(users));
    }

    async function ensureUsersInitialized() {
      if (readyPromise) return readyPromise;
      readyPromise = (async () => {
        const stored = readJsonStorage?.(USERS_KEY, null);
        if (Array.isArray(stored) && stored.length && stored.every(u => u?.username && u?.hash && u?.salt && VALID_ROLES.has(u.role))) {
          users = stored;
          return users;
        }
        const defaults = [
          { username: 'admin', displayName: 'Administrador', role: ROLES.ADMIN, pass: 'admin123' },
          { username: 'docente', displayName: 'Docente de Laboratorio', role: ROLES.DOCENTE, pass: 'docente123' },
          { username: 'alumno', displayName: 'Estudiante', role: ROLES.ALUMNO, pass: 'alumno123' }
        ];
        const seeded = [];
        for (const item of defaults) {
          const creds = await hashPassword(item.pass, { iterations: pbkdf2Iterations, cryptoObj });
          seeded.push({
            username: item.username,
            displayName: item.displayName,
            role: item.role,
            active: true,
            createdAt: new Date().toISOString(),
            ...creds
          });
        }
        users = seeded;
        try { persistUsers(); } catch {}
        return users;
      })();
      return readyPromise;
    }

    function getCurrentSession() {
      return { ...session };
    }

    function getCurrentRole() {
      return session.role;
    }

    function canAccessView(view) {
      return canRoleAccessView(session.role, view);
    }

    function canExecuteAction(actionName, actionObj = null) {
      return canRoleExecuteAction(session.role, actionName, actionObj);
    }

    function listUsers() {
      return users.map(({ hash, salt, ...pub }) => ({ ...pub }));
    }

    async function login(username, password) {
      await ensureUsersInitialized();
      const uname = String(username || '').trim().toLowerCase();
      const user = users.find(u => u.username === uname);
      if (!user) return { ok: false, error: 'Usuario o contraseña incorrectos.' };
      if (user.active === false) return { ok: false, error: 'Esta cuenta está desactivada. Contactá al administrador.' };
      const valid = await verifyPassword(password, user, cryptoObj);
      if (!valid) return { ok: false, error: 'Usuario o contraseña incorrectos.' };
      session = {
        username: user.username,
        displayName: user.displayName,
        role: user.role,
        signedInAt: new Date().toISOString()
      };
      persistSession();
      applyRoleVisibility();
      if (state?.view && !canAccessView(state.view)) {
        ctx.setView?.('dashboard');
      }
      saveActivity?.(`Sesión iniciada: ${user.displayName} (${ROLE_LABELS[user.role]})`);
      return { ok: true, session: getCurrentSession() };
    }

    async function createUser({ username, displayName, role, password }) {
      await ensureUsersInitialized();
      if (session.role !== ROLES.ADMIN) {
        return { ok: false, error: 'Solo el administrador puede gestionar usuarios.' };
      }
      const uname = String(username || '').trim().toLowerCase().replace(/[^a-z0-9._-]/g, '');
      if (!uname || uname.length < 3 || uname.length > 32) {
        return { ok: false, error: 'El usuario debe tener entre 3 y 32 caracteres alfanuméricos.' };
      }
      if (!VALID_ROLES.has(role)) {
        return { ok: false, error: 'Rol inválido. Usá alumno, docente o administrador.' };
      }
      if (users.some(u => u.username === uname)) {
        return { ok: false, error: 'Ya existe un usuario con ese nombre.' };
      }
      const creds = await hashPassword(password, { iterations: pbkdf2Iterations, cryptoObj });
      const entry = {
        username: uname,
        displayName: String(displayName || uname).trim().slice(0, 60) || uname,
        role,
        active: true,
        createdAt: new Date().toISOString(),
        ...creds
      };
      users.push(entry);
      persistUsers();
      renderUsersAdmin();
      saveActivity?.(`Usuario creado: ${entry.username} (${ROLE_LABELS[entry.role]})`);
      return { ok: true, user: { username: entry.username, displayName: entry.displayName, role: entry.role, active: true } };
    }

    async function updateUser(username, { displayName, role, password, active } = {}) {
      await ensureUsersInitialized();
      if (session.role !== ROLES.ADMIN) {
        return { ok: false, error: 'Solo el administrador puede modificar usuarios.' };
      }
      const uname = String(username || '').trim().toLowerCase();
      const idx = users.findIndex(u => u.username === uname);
      if (idx < 0) return { ok: false, error: 'Usuario no encontrado.' };
      const current = users[idx];
      const nextRole = role !== undefined ? role : current.role;
      const nextActive = active !== undefined ? Boolean(active) : current.active !== false;
      if (!VALID_ROLES.has(nextRole)) return { ok: false, error: 'Rol inválido.' };
      const otherActiveAdmins = users.filter(u => u.username !== uname && u.role === ROLES.ADMIN && u.active !== false).length;
      if (current.role === ROLES.ADMIN && (nextRole !== ROLES.ADMIN || !nextActive) && otherActiveAdmins === 0) {
        return { ok: false, error: 'Debe permanecer al menos un administrador activo.' };
      }
      let nextCreds = {};
      if (password && String(password).trim()) {
        nextCreds = await hashPassword(password, { iterations: pbkdf2Iterations, cryptoObj });
      }
      users[idx] = {
        ...current,
        displayName: displayName !== undefined ? (String(displayName).trim().slice(0, 60) || current.displayName) : current.displayName,
        role: nextRole,
        active: nextActive,
        ...nextCreds
      };
      persistUsers();
      if (session.username === uname) {
        session = { ...session, displayName: users[idx].displayName, role: users[idx].role };
        persistSession();
        applyRoleVisibility();
      }
      renderUsersAdmin();
      return { ok: true };
    }

    function applyRoleVisibility() {
      const perms = ROLE_PERMISSIONS[session.role] || ROLE_PERMISSIONS.alumno;

      // 1) Botones de navegación del sidebar
      if (typeof $$ === 'function') {
        $$('.nav-btn').forEach(btn => {
          const view = btn.dataset?.view;
          if (!view) return;
          btn.hidden = !perms.views.has(view);
        });
      }

      // 2) Controles de cabecera y acciones restringidas
      const settingsBtn = $('#settingsBtn');
      if (settingsBtn) settingsBtn.hidden = !perms.canAccessSettings;

      for (const id of ['newItemBtn', 'importExcelBtn', 'saveItemBtn', 'deleteItemBtn', 'resetMasterBtn', 'clearLocalBtn', 'restoreInventoryBtn']) {
        const el = $('#' + id);
        if (el) el.hidden = !perms.canEditInventory;
      }

      const driveCard = $('#driveSyncCard');
      if (driveCard) driveCard.hidden = !perms.canSyncDrive;

      const usersCard = $('#usersAdminCard');
      if (usersCard) usersCard.hidden = !perms.canManageUsers;

      // 3) Indicador de usuario y rol en cabecera
      const userNameEl = $('#authUserName');
      const userRoleEl = $('#authUserRole');
      const avatarEl = $('#authUserAvatar');
      if (userNameEl) userNameEl.textContent = session.displayName || session.username;
      if (userRoleEl) userRoleEl.textContent = ROLE_LABELS[session.role] || session.role;
      if (avatarEl) {
        const initials = String(session.displayName || session.username || 'NX').trim().slice(0, 2).toUpperCase();
        avatarEl.textContent = initials || 'NX';
      }

      // 4) Si la vista activa dejó de estar permitida, redirigir a inicio
      if (state?.view && !perms.views.has(state.view)) {
        ctx.setView?.('dashboard');
      }
    }

    function renderUsersAdmin() {
      const list = $('#usersAdminList');
      if (!list) return;
      if (session.role !== ROLES.ADMIN) {
        list.innerHTML = '<div class="muted">Solo disponible para administradores.</div>';
        return;
      }
      list.innerHTML = users.map(u => {
        const active = u.active !== false;
        const badgeClass = active ? 'ok' : 'danger';
        return `<div class="task"><span><strong>${escapeHtml(u.displayName)}</strong> <span class="muted">(@${escapeHtml(u.username)} · ${escapeHtml(ROLE_LABELS[u.role] || u.role)})</span> <span class="badge ${badgeClass}">${active ? 'Activo' : 'Desactivado'}</span></span><button class="btn ${active ? 'danger' : 'teal'}" type="button" data-toggle-user="${escapeHtml(u.username)}" data-next-active="${active ? '0' : '1'}">${active ? 'Desactivar' : 'Activar'}</button></div>`;
      }).join('');
      if (typeof $$ === 'function') {
        $$('[data-toggle-user]', list).forEach(btn => {
          btn.onclick = async () => {
            const r = await updateUser(btn.dataset.toggleUser, { active: btn.dataset.nextActive === '1' });
            if (!r.ok) toast?.(r.error);
          };
        });
      }
    }

    function openAuthModal() {
      const currentEl = $('#authCurrentSession');
      if (currentEl) {
        currentEl.textContent = `Sesión activa: ${session.displayName} (@${session.username}) · Rol: ${ROLE_LABELS[session.role] || session.role}`;
      }
      const errEl = $('#authLoginError');
      if (errEl) { errEl.textContent = ''; errEl.hidden = true; }
      const pwdEl = $('#authPassword');
      if (pwdEl) pwdEl.value = '';
      showModal?.('authModal');
    }

    function initRolesAuth() {
      const userBtn = $('#authUserBtn');
      if (userBtn) userBtn.onclick = openAuthModal;

      const loginBtn = $('#authLoginBtn');
      if (loginBtn) {
        loginBtn.onclick = async () => {
          const u = $('#authUsername')?.value || '';
          const p = $('#authPassword')?.value || '';
          const errEl = $('#authLoginError');
          const res = await login(u, p);
          if (!res.ok) {
            if (errEl) { errEl.textContent = res.error; errEl.hidden = false; }
            return;
          }
          hideModal?.('authModal');
          toast?.(`Sesión cambiada a ${res.session.displayName} (${ROLE_LABELS[res.session.role]}).`);
        };
      }

      const addUserBtn = $('#adminCreateUserBtn');
      if (addUserBtn) {
        addUserBtn.onclick = async () => {
          const res = await createUser({
            username: $('#adminNewUsername')?.value || '',
            displayName: $('#adminNewDisplayName')?.value || '',
            role: $('#adminNewRole')?.value || ROLES.ALUMNO,
            password: $('#adminNewPassword')?.value || ''
          });
          if (!res.ok) { toast?.(res.error); return; }
          if ($('#adminNewUsername')) $('#adminNewUsername').value = '';
          if ($('#adminNewDisplayName')) $('#adminNewDisplayName').value = '';
          if ($('#adminNewPassword')) $('#adminNewPassword').value = '';
          toast?.(`Usuario @${res.user.username} creado correctamente.`);
        };
      }

      ensureUsersInitialized().then(() => {
        applyRoleVisibility();
        renderUsersAdmin();
      }).catch(() => {});
      applyRoleVisibility();
    }

    return {
      ROLES,
      ROLE_LABELS,
      ROLE_PERMISSIONS,
      ensureUsersInitialized,
      getCurrentSession,
      getCurrentRole,
      canAccessView,
      canExecuteAction,
      listUsers,
      login,
      createUser,
      updateUser,
      applyRoleVisibility,
      renderUsersAdmin,
      openAuthModal,
      initRolesAuth
    };
  }

  root.NexusRolesAuth = Object.freeze({
    ROLES,
    ROLE_LABELS,
    ROLE_PERMISSIONS,
    hashPassword,
    verifyPassword,
    canRoleAccessView,
    canRoleExecuteAction,
    createRolesAuthModule
  });
})(globalThis);
