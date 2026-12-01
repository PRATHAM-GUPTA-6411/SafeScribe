/**
 * app.js — SafeScribe UI and note logic
 *
 * Encryption happens in crypto.js before anything reaches firebase.js.
 * The vault key lives only in memory (`key` below) and is dropped on lock.
 * UI preferences (theme, list/grid, last filter, a random device id) are kept
 * in localStorage; no note content or password is ever stored there.
 */
(function () {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const S = window.SSStore;
  const C = window.SSCrypto;
  const B = window.SSBlocks;

  const AUTO_LOCK_MS = 15 * 60 * 1000;
  const TRASH_DAYS = 30;
  const COLORS = ["#3dd6c6", "#7aa2f7", "#bb9af7", "#f7768e", "#ff9e64", "#e0af68", "#9ece6a", "#a9b1d6"];

  // ----- State (memory only) -------------------------------------------------
  let user = null;
  let key = null;
  let vaultRecord = null;
  let unlockMode = "unlock"; // unlock | migrate | create | reset
  let notes = new Map();
  let settings = { groups: [], templates: [] };
  const mediaCache = new Map(); // attachment id -> Promise<object URL>
  let filter = loadPref("ss-filter", { kind: "all" });
  let view = loadPref("ss-view", "list");
  let query = "";
  let openId = null;
  let dirty = false;
  let saveTimer = null;
  let saveChain = Promise.resolve();
  let snapChain = Promise.resolve();
  let pendingRemote = null;
  let forceSave = false;
  let selecting = false;
  const selected = new Set();
  let bioAutoTried = false; // "Keep mine" must re-send even if nothing new was typed
  let unsubs = [];
  let editor = null;
  let rendering = false;
  let firstSnapshot = true;
  let failedDecrypts = 0;
  let lastActivity = Date.now();

  const device = (() => {
    let id = loadPref("ss-device", null);
    if (!id) {
      id = Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, "0")).join("");
      savePref("ss-device", id);
    }
    return id;
  })();

  function loadPref(k, fallback) {
    try { const v = localStorage.getItem(k); return v === null ? fallback : JSON.parse(v); } catch (e) { return fallback; }
  }
  function savePref(k, v) {
    try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* ignore */ }
  }

  const app = $("screen-app");

  // ----- Small UI helpers ----------------------------------------------------

  function showScreen(name) {
    ["login", "unlock", "app"].forEach((n) => { $("screen-" + n).hidden = n !== name; });
  }

  function showError(node, message) {
    node.textContent = message || "";
    node.hidden = !message;
  }

  let toastTimer = null;
  function toast(message, action) {
    const t = $("toast");
    t.innerHTML = "";
    const span = document.createElement("span");
    span.textContent = message;
    t.appendChild(span);
    if (action) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "btn-link";
      b.textContent = action.label;
      b.addEventListener("click", () => { t.hidden = true; action.run(); });
      t.appendChild(b);
    }
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.hidden = true; }, action ? 6000 : 3200);
  }

  function friendlyError(err) {
    if (err && err.code === "permission-denied") {
      return "Firestore blocked this. Publish the new Firestore rules from the README (one-time step), then refresh.";
    }
    const code = err && err.code ? ` (${err.code})` : "";
    return ((err && err.message) || String(err)) + code;
  }

  /** Promise-based dialog. buttons: [{ label, value, kind }] */
  function ask(title, text, buttons) {
    const dlg = $("confirm-dialog");
    $("confirm-title").textContent = title;
    $("confirm-text").textContent = text;
    const actions = dlg.querySelector(".dialog-actions");
    actions.innerHTML = '<span class="spacer"></span>';
    (buttons || [{ label: "Cancel", value: "cancel", kind: "ghost" }, { label: "OK", value: "ok", kind: "primary" }]).forEach((b) => {
      const el = document.createElement("button");
      el.value = b.value;
      el.className = "btn small " + (b.kind || "");
      el.textContent = b.label;
      actions.appendChild(el);
    });
    return new Promise((resolve) => {
      dlg.returnValue = "cancel";
      dlg.addEventListener("close", () => resolve(dlg.returnValue || "cancel"), { once: true });
      dlg.showModal();
    });
  }
  const confirmDanger = async (title, text, label) =>
    (await ask(title, text, [{ label: "Cancel", value: "cancel", kind: "ghost" }, { label, value: "ok", kind: "danger" }])) === "ok";

  function relTime(ms) {
    const diff = Date.now() - ms;
    const m = Math.round(diff / 60000);
    if (m < 1) return "just now";
    if (m < 60) return m + "m ago";
    const h = Math.round(m / 60);
    if (h < 24) return h + "h ago";
    const d = Math.round(h / 24);
    if (d < 7) return d + "d ago";
    return new Date(ms).toLocaleDateString(undefined, { day: "numeric", month: "short", year: d > 300 ? "numeric" : undefined });
  }

  function download(name, text, type) {
    const blob = new Blob([text], { type });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }

  // ----- Note model ------------------------------------------------------------

  function normalizeNote(id, p, rev) {
    const note = {
      id,
      rev: rev || 0,
      title: typeof p.title === "string" ? p.title : "",
      doc: p.doc && Array.isArray(p.doc.blocks) ? p.doc : B.emptyDoc(),
      group: typeof p.group === "string" ? p.group : "inbox",
      tags: Array.isArray(p.tags) ? p.tags.filter((t) => typeof t === "string") : [],
      pinned: !!p.pinned,
      trashedAt: typeof p.trashedAt === "number" ? p.trashedAt : null,
      createdAt: p.createdAt || Date.now(),
      updatedAt: p.updatedAt || Date.now()
    };
    indexNote(note);
    return note;
  }

  function indexNote(note) {
    note.text = B.toText(note.doc);
    note.hay = (note.title + "\n" + note.text + "\n" + note.tags.map((t) => "#" + t).join(" ")).toLowerCase();
    note.checks = B.checklistStats(note.doc);
    note.media = B.mediaStats(note.doc);
  }

  const payloadOf = (n) => ({
    title: n.title, doc: n.doc, group: n.group, tags: n.tags, pinned: n.pinned,
    trashedAt: n.trashedAt, createdAt: n.createdAt, updatedAt: n.updatedAt
  });

  /** Encrypts and writes a note. Resolves once queued locally (works offline). */
  function persist(note, { touch = true } = {}) {
    if (!key || !user) return Promise.resolve();
    if (touch) note.updatedAt = Date.now();
    note.rev += 1;
    indexNote(note);
    const rev = note.rev;
    return C.encryptJSON(key, payloadOf(note)).then((box) => {
      const write = S.putNote(user.uid, note.id, box, rev, device);
      if (note.id === openId) setSaveStatus(navigator.onLine ? "Saving…" : "Saved on this device");
      write.then(() => { if (note.id === openId && !dirty) setSaveStatus("Saved"); })
        .catch((err) => { setSaveStatus("Not saved"); toast(friendlyError(err)); });
    });
  }

  function setSaveStatus(text) {
    $("save-status").textContent = text;
  }

  const groupById = (id) => settings.groups.find((g) => g.id === id);
  const groupOf = (note) => groupById(note.group) || null;

  // ----- Images (encrypted attachments) ----------------------------------------

  async function compressImage(file) {
    if (!file || !/^image\//.test(file.type)) throw new Error("That file is not an image.");
    let src;
    try {
      src = await createImageBitmap(file, { imageOrientation: "from-image" });
    } catch (e) {
      src = await new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = () => reject(new Error("This image format can't be opened here."));
        img.src = URL.createObjectURL(file);
      });
    }
    const sw = src.width || src.naturalWidth;
    const sh = src.height || src.naturalHeight;
    let max = 1600;
    let q = 0.82;
    for (let i = 0; i < 10; i++) {
      const scale = Math.min(1, max / Math.max(sw, sh));
      const w = Math.max(1, Math.round(sw * scale));
      const h = Math.max(1, Math.round(sh * scale));
      const canvas = document.createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, w, h);
      ctx.drawImage(src, 0, 0, w, h);
      const blob = await new Promise((r) => canvas.toBlob(r, "image/jpeg", q));
      if (blob && blob.size <= 450 * 1024) return { blob, w, h };
      if (q > 0.5) q -= 0.12;
      else { max = Math.round(max * 0.75); q = 0.75; }
    }
    throw new Error("That image is too large to save.");
  }

  const media = {
    /** Resize → encrypt → store. Returns block data { att, w, h }. */
    async upload(file) {
      if (!key || !openId) throw new Error("Open a note first.");
      const { blob, w, h } = await compressImage(file);
      const box = await C.encryptBytes(key, new Uint8Array(await blob.arrayBuffer()));
      const att = S.newAttachmentId(user.uid);
      mediaCache.set(att, Promise.resolve(URL.createObjectURL(blob)));
      S.putAttachment(user.uid, att, box, openId, "image/jpeg").catch((e) => toast(friendlyError(e)));
      return { att, w, h };
    },
    /** Object URL for an attachment (decrypted on this device, cached in memory). */
    url(att) {
      if (!mediaCache.has(att)) {
        const p = (async () => {
          const d = await S.getAttachment(user.uid, att);
          if (!d) throw new Error("missing");
          const bytes = await C.decryptBytes(key, d);
          return URL.createObjectURL(new Blob([bytes], { type: d.type || "image/jpeg" }));
        })();
        p.catch(() => mediaCache.delete(att));
        mediaCache.set(att, p);
      }
      return mediaCache.get(att);
    },
    error(e) { toast(friendlyError(e)); }
  };

  async function attachmentDataUrl(att) {
    const url = await media.url(att);
    const blob = await (await fetch(url)).blob();
    return new Promise((resolve) => {
      const r = new FileReader();
      r.onload = () => resolve(r.result);
      r.readAsDataURL(blob);
    });
  }

  async function dataUrlToAttachment(dataUrl, noteId) {
    const blob = await (await fetch(dataUrl)).blob();
    const box = await C.encryptBytes(key, new Uint8Array(await blob.arrayBuffer()));
    const att = S.newAttachmentId(user.uid);
    mediaCache.set(att, Promise.resolve(URL.createObjectURL(blob)));
    S.putAttachment(user.uid, att, box, noteId, blob.type || "image/jpeg").catch(() => {});
    return att;
  }

  function clearMediaCache() {
    mediaCache.forEach((p) => p.then((u) => URL.revokeObjectURL(u)).catch(() => {}));
    mediaCache.clear();
  }

  // ----- Settings (groups) -------------------------------------------------------

  async function saveSettings() {
    const box = await C.encryptJSON(key, settings);
    await S.setMeta(user.uid, "settings", box);
  }

  async function applySettingsDoc(data) {
    if (!data || !key) return;
    try {
      const s = await C.decryptJSON(key, data);
      settings = { groups: Array.isArray(s.groups) ? s.groups : [], templates: Array.isArray(s.templates) ? s.templates : [] };
      renderSidebar();
      renderList();
      if (openId) fillGroupSelect(notes.get(openId));
    } catch (e) { /* ignore unreadable settings */ }
  }

  // ----- Unlock / vault ------------------------------------------------------

  function setUnlockMode(mode) {
    unlockMode = mode;
    const copy = {
      unlock: ["Unlock your vault", "This is not your Google password. It encrypts notes on this device and is never sent anywhere.", "Unlock notes"],
      migrate: ["One-time upgrade", "SafeScribe now uses stronger encryption. Enter your vault password once to move your notes over. Your old copies are left untouched as a backup.", "Unlock and upgrade"],
      create: ["Create your vault password", "Choose a password to encrypt your notes. It never leaves this device, and it cannot be recovered if you forget it.", "Create vault"],
      reset: ["Reset vault", "Choose a new vault password.", "Reset and create new vault"],
      error: ["Couldn't open your vault", "SafeScribe couldn't reach your data. Nothing was changed. Check the message below, then try again.", "Try again"]
    }[mode];
    document.querySelectorAll("#form-unlock label[for=vault-password], #form-unlock .password-field").forEach((el) => {
      if (!el.closest("#confirm-wrap")) el.hidden = mode === "error";
    });
    $("vault-password").required = mode !== "error";
    $("unlock-heading").textContent = copy[0];
    $("unlock-lede").textContent = copy[1];
    $("btn-unlock-submit").textContent = copy[2];
    $("confirm-wrap").hidden = !(mode === "create" || mode === "reset");
    $("vault-confirm").required = mode === "create" || mode === "reset";
    $("vault-password").autocomplete = mode === "unlock" || mode === "migrate" ? "current-password" : "new-password";
    $("reset-copy").hidden = mode !== "reset";
    if (mode !== "unlock") { $("btn-bio").hidden = true; $("bio-or").hidden = true; $("btn-unlock-submit").classList.add("primary"); }
    $("btn-forgot").hidden = !(mode === "unlock" || mode === "migrate");
    if (mode === "error") $("btn-forgot").hidden = true;
    $("btn-cancel-reset").hidden = mode !== "reset";
  }

  function setProgress(text) {
    const p = $("unlock-progress");
    p.textContent = text || "";
    p.hidden = !text;
  }

  async function prepareUnlock() {
    showScreen("unlock");
    showError($("unlock-error"), "");
    $("btn-unlock-submit").disabled = true;
    setProgress("Checking your vault…");
    try {
      vaultRecord = await S.getMeta(user.uid, "vault");
      if (vaultRecord) setUnlockMode("unlock");
      else {
        const legacy = await S.listLegacyNotes(user.uid);
        setUnlockMode(legacy.length ? "migrate" : "create");
      }
      setProgress("");
      await refreshBioButton();
      if (!bioAutoTried && !$("btn-bio").hidden && document.visibilityState === "visible") {
        bioAutoTried = true;
        bioUnlock();
      }
    } catch (err) {
      console.error("Vault check failed", err);
      setProgress("");
      setUnlockMode("error");
      showError($("unlock-error"), friendlyError(err));
    } finally {
      $("btn-unlock-submit").disabled = false;
    }
    $("vault-password").focus();
  }

  async function decryptLegacy(password) {
    await C.loadLegacyLib();
    const legacy = await S.listLegacyNotes(user.uid);
    const ok = [];
    legacy.forEach((n) => {
      const p = C.legacyDecrypt(n.ciphertext, password);
      if (p) ok.push({ ...n, ...p });
    });
    return { total: legacy.length, ok };
  }

  async function migrateLegacy(items) {
    let i = 0;
    for (const n of items) {
      i += 1;
      setProgress(`Upgrading note ${i} of ${items.length}…`);
      const note = normalizeNote(n.id, {
        title: n.title, doc: B.textToBlocks(n.body), group: "inbox", tags: [], pinned: false,
        trashedAt: null, createdAt: n.createdAt, updatedAt: n.updatedAt
      }, 0);
      note.rev = 1;
      const box = await C.encryptJSON(key, payloadOf(note));
      await S.putNote(user.uid, note.id, box, 1, device);
    }
  }

  async function submitUnlock(event, bioPassword) {
    if (event) event.preventDefault();
    const err = $("unlock-error");
    showError(err, "");
    if (unlockMode === "error" || (unlockMode === "unlock" && !vaultRecord)) return prepareUnlock();
    const password = bioPassword || $("vault-password").value;
    if (password.length < 8) return showError(err, "Use at least 8 characters.");
    const btn = $("btn-unlock-submit");
    btn.disabled = true;
    try {
      if (unlockMode === "create" || unlockMode === "reset") {
        if (password !== $("vault-confirm").value) return showError(err, "Passwords do not match.");
        if (unlockMode === "reset") {
          const sure = await confirmDanger("Delete all notes?", "Every note encrypted with your old password will be deleted permanently.", "Reset vault");
          if (!sure) return;
          setProgress("Deleting old encrypted notes…");
          await S.wipeVault(user.uid);
          await window.SSBio.remove(user.uid).catch(() => {});
        }
        setProgress("Creating your vault…");
        const v = await C.createVault(password);
        key = v.key;
        vaultRecord = { ...v.record, migrated: true };
        await S.setMeta(user.uid, "vault", vaultRecord);
        settings = { groups: [], templates: [] };
        await saveSettings();
      } else if (unlockMode === "migrate") {
        setProgress("Checking your password…");
        const { total, ok } = await decryptLegacy(password);
        if (total && !ok.length) return showError(err, "Wrong vault password.");
        const v = await C.createVault(password);
        key = v.key;
        vaultRecord = { ...v.record, migrated: false };
        await S.setMeta(user.uid, "vault", vaultRecord);
        await migrateLegacy(ok);
        vaultRecord.migrated = true;
        await S.setMeta(user.uid, "vault", vaultRecord);
        settings = { groups: [], templates: [] };
        await saveSettings();
        if (ok.length < total) toast(`${total - ok.length} old note(s) could not be read with this password and were skipped.`);
      } else {
        setProgress("Unlocking…");
        const k = await C.openVault(password, vaultRecord);
        if (!k && bioPassword) {
          await window.SSBio.remove(user.uid).catch(() => {});
          refreshBioButton();
          return showError(err, "Your vault password has changed, so fingerprint unlock was turned off. Enter your password, then turn it on again.");
        }
        if (!k) return showError(err, "Wrong vault password.");
        key = k;
        if (vaultRecord.migrated === false) {
          const { ok } = await decryptLegacy(password);
          await migrateLegacy(ok);
          vaultRecord.migrated = true;
          await S.setMeta(user.uid, "vault", vaultRecord);
        }
      }
      $("vault-password").value = "";
      $("vault-confirm").value = "";
      await enterApp();
      if (!bioPassword) offerBio(password);
    } catch (e) {
      key = null;
      showError(err, friendlyError(e));
    } finally {
      setProgress("");
      btn.disabled = false;
    }
  }

  // ----- Fingerprint unlock ---------------------------------------------------------

  async function refreshBioButton() {
    const show = unlockMode === "unlock" && !!user && (await window.SSBio.has(user.uid));
    $("btn-bio").hidden = !show;
    $("bio-or").hidden = !show;
    $("btn-unlock-submit").classList.toggle("primary", !show);
  }

  async function bioUnlock() {
    const err = $("unlock-error");
    showError(err, "");
    $("btn-bio").disabled = true;
    try {
      setProgress("Waiting for your fingerprint…");
      const pw = await window.SSBio.unlock(user.uid);
      setProgress("");
      await submitUnlock(null, pw);
    } catch (e) {
      setProgress("");
      if (e && (e.name === "NotAllowedError" || e.name === "AbortError")) return; // cancelled
      showError(err, friendlyError(e));
    } finally {
      $("btn-bio").disabled = false;
    }
  }

  async function enrollBio(password) {
    try {
      const mode = await window.SSBio.enroll(user.uid, user.email, password);
      toast(mode === "prf" ? "Fingerprint unlock is on for this device" : "Fingerprint unlock is on (this device's passkey doesn't support the strongest mode)");
    } catch (e) {
      if (e && (e.name === "NotAllowedError" || e.name === "AbortError")) toast("Fingerprint setup cancelled");
      else toast(friendlyError(e));
    }
    refreshBioSetup();
  }

  async function offerBio(password) {
    if (!user || !(await window.SSBio.available()) || (await window.SSBio.has(user.uid))) return;
    const flag = "ss-bio-asked-" + user.uid;
    if (loadPref(flag, false)) return;
    savePref(flag, true);
    const choice = await ask("Unlock with your fingerprint?",
      "Skip typing your vault password on this device. Your password is stored only on this device, locked by your fingerprint. You can turn this off from the fingerprint button in the menu.",
      [{ label: "Not now", value: "cancel", kind: "ghost" }, { label: "Turn on", value: "ok", kind: "primary" }]);
    if (choice === "ok") await enrollBio(password);
  }

  async function refreshBioSetup() {
    const b = $("btn-bio-setup");
    if (!user || !(await window.SSBio.available())) { b.hidden = true; return; }
    const on = await window.SSBio.has(user.uid);
    b.hidden = false;
    b.classList.toggle("on", on);
    b.title = on ? "Fingerprint unlock is on (tap to turn off)" : "Turn on fingerprint unlock";
  }

  async function toggleBioSetup() {
    if (await window.SSBio.has(user.uid)) {
      if ((await ask("Turn off fingerprint unlock?", "You'll type your vault password on this device again. (The SafeScribe passkey stays in your password manager; you can delete it there.)",
        [{ label: "Cancel", value: "cancel", kind: "ghost" }, { label: "Turn off", value: "ok", kind: "danger" }])) !== "ok") return;
      await window.SSBio.remove(user.uid);
      toast("Fingerprint unlock turned off");
      return refreshBioSetup();
    }
    const pw = await askText("Turn on fingerprint unlock", "Vault password", "", "password");
    if (!pw) return;
    if (!(await C.openVault(pw, vaultRecord))) return toast("Wrong vault password.");
    await enrollBio(pw);
  }

  // ----- Entering / leaving the app ------------------------------------------------

  async function enterApp() {
    notes = new Map();
    firstSnapshot = true;
    failedDecrypts = 0;
    showScreen("app");
    $("side-email").textContent = user.email || "";
    $("side-avatar").src = user.photoURL || "icon.svg";
    applyView();
    $("list-status").textContent = "Loading notes…";
    $("note-list").innerHTML = "";
    try {
      const s = await S.getMeta(user.uid, "settings");
      if (s) await applySettingsDoc(s);
    } catch (e) { /* settings are optional */ }
    await ensureEditor();
    renderSidebar();
    unsubs.push(S.watchNotes(user.uid, (changes) => {
      snapChain = snapChain.then(() => applyChanges(changes)).catch((e) => console.error(e));
    }, (err) => toast(friendlyError(err))));
    unsubs.push(S.watchMeta(user.uid, "settings", (data) => applySettingsDoc(data)));
    closeEditor(false);
    setSelecting(false);
    refreshBioSetup();
    bioAutoTried = true; // only prompt automatically when the app is first opened, not after locking
    lastActivity = Date.now();
  }

  async function lockVault() {
    if (!key) return;
    try { await flushSave(); } catch (e) { /* ignore */ }
    unsubs.forEach((u) => { try { u(); } catch (e) { /* ignore */ } });
    unsubs = [];
    key = null;
    notes = new Map();
    clearMediaCache();
    openId = null;
    dirty = false;
    pendingRemote = null;
    if (editor) { try { rendering = true; editor.clear(); } catch (e) { /* ignore */ } }
    $("note-list").innerHTML = "";
    $("note-title").value = "";
    selecting = false;
    selected.clear();
    $("bulk-bar").hidden = true;
    app.classList.remove("is-editing", "sidebar-open", "selecting");
    if (user) {
      fillUnlockProfile(user);
      await prepareUnlock();
    }
  }

  function fillUnlockProfile(u) {
    $("unlock-name").textContent = u.displayName || "Signed in";
    $("unlock-email").textContent = u.email || "";
    $("unlock-avatar").src = u.photoURL || "icon.svg";
  }

  // ----- Live sync ------------------------------------------------------------

  async function applyChanges(changes) {
    for (const c of changes) {
      if (c.type === "removed") {
        notes.delete(c.id);
        if (c.id === openId) closeEditor(false);
        continue;
      }
      const existing = notes.get(c.id);
      if (existing && c.data.rev <= existing.rev) continue; // our own write echoing back
      let payload;
      try {
        payload = await C.decryptJSON(key, c.data);
      } catch (e) {
        if (!existing) failedDecrypts += 1;
        continue;
      }
      if (!key) return; // locked meanwhile
      const note = normalizeNote(c.id, payload, c.data.rev);
      if (c.id === openId && c.data.device !== device) {
        if (dirty) {
          pendingRemote = note;
          $("conflict-banner").hidden = false;
          continue;
        }
        notes.set(c.id, note);
        await loadIntoEditor(note);
        toast("Updated from another device");
        continue;
      }
      notes.set(c.id, note);
    }
    if (firstSnapshot) {
      firstSnapshot = false;
      purgeOldTrash();
      const params = new URLSearchParams(location.search);
      if (params.has("new")) {
        history.replaceState(null, "", location.pathname);
        createNote();
      }
      let shared = null;
      try { shared = JSON.parse(sessionStorage.getItem("ss-share") || "null"); sessionStorage.removeItem("ss-share"); } catch (e) { /* ignore */ }
      if (shared) createFromShare(shared);
    }
    renderSidebar();
    renderList();
    updateListStatus();
  }

  function purgeOldTrash() {
    const cutoff = Date.now() - TRASH_DAYS * 86400000;
    notes.forEach((n) => {
      if (n.trashedAt && n.trashedAt < cutoff) {
        notes.delete(n.id);
        S.deleteNote(user.uid, n.id).catch(() => {});
        S.deleteAttachmentsForNote(user.uid, n.id).catch(() => {});
      }
    });
  }

  // ----- Filtering & rendering -------------------------------------------------

  function matchesFilter(n) {
    if (filter.kind === "trash") return !!n.trashedAt;
    if (n.trashedAt) return false;
    switch (filter.kind) {
      case "inbox": return !groupById(n.group);
      case "pinned": return n.pinned;
      case "group": return n.group === filter.value;
      case "tag": return n.tags.includes(filter.value);
      default: return true;
    }
  }

  function queryTerms() {
    return query.toLowerCase().split(/\s+/).filter(Boolean);
  }

  function visibleNotes() {
    const terms = queryTerms();
    const list = [];
    notes.forEach((n) => {
      if (terms.length) {
        if (!!n.trashedAt !== (filter.kind === "trash")) return;
        if (!terms.every((t) => n.hay.includes(t))) return;
      } else if (!matchesFilter(n)) return;
      list.push(n);
    });
    return list.sort((a, b) => (b.pinned - a.pinned) || (b.updatedAt - a.updatedAt));
  }

  function filterLabel() {
    if (query) return "Search";
    switch (filter.kind) {
      case "inbox": return "Inbox";
      case "pinned": return "Pinned";
      case "trash": return "Trash";
      case "group": { const g = groupById(filter.value); return g ? `${g.emoji || ""} ${g.name}`.trim() : "Group"; }
      case "tag": return "#" + filter.value;
      default: return "All notes";
    }
  }

  /** Appends text to `parent`, wrapping search matches in <mark>. */
  function appendHighlighted(parent, text, terms) {
    if (!terms.length) { parent.textContent = text; return; }
    const re = new RegExp("(" + terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|") + ")", "ig");
    text.split(re).forEach((part, i) => {
      if (!part) return;
      if (i % 2) { const m = document.createElement("mark"); m.textContent = part; parent.appendChild(m); }
      else parent.appendChild(document.createTextNode(part));
    });
  }

  function previewText(n, terms) {
    const flat = n.text.replace(/\s+/g, " ").trim();
    if (!terms.length) return flat.slice(0, 220);
    const idx = flat.toLowerCase().indexOf(terms[0]);
    if (idx < 60) return flat.slice(0, 220);
    return "…" + flat.slice(idx - 40, idx + 180);
  }

  function renderList() {
    if (!key) return;
    const list = $("note-list");
    const terms = queryTerms();
    const items = visibleNotes();
    $("browse-title").textContent = filterLabel();
    $("note-count").textContent = String(items.length);
    $("trash-bar").hidden = filter.kind !== "trash" || query !== "";
    const frag = document.createDocumentFragment();
    items.forEach((n) => {
      const card = document.createElement("button");
      card.type = "button";
      card.className = "note-card" + (n.id === openId && !selecting ? " active" : "") + (selected.has(n.id) ? " selected" : "");
      card.dataset.id = n.id;
      card.draggable = !n.trashedAt;
      card.insertAdjacentHTML("afterbegin", '<span class="sel-check" aria-hidden="true"><svg><use href="#i-check"/></svg></span>');
      if (selecting) card.setAttribute("aria-pressed", String(selected.has(n.id)));
      card.setAttribute("role", "listitem");

      const top = document.createElement("div");
      top.className = "card-top";
      const title = document.createElement("span");
      title.className = "card-title";
      appendHighlighted(title, n.title.trim() || "Untitled", terms);
      top.appendChild(title);
      if (n.pinned) top.insertAdjacentHTML("beforeend", '<svg class="pin-mark" aria-label="Pinned"><use href="#i-pin"/></svg>');
      card.appendChild(top);

      const pv = previewText(n, terms);
      if (pv) {
        const p = document.createElement("p");
        p.className = "card-preview";
        appendHighlighted(p, pv, terms);
        card.appendChild(p);
      }

      const meta = document.createElement("div");
      meta.className = "card-meta";
      const g = groupOf(n);
      if (g) {
        const chip = document.createElement("span");
        chip.className = "group-chip";
        chip.style.setProperty("--c", g.color || COLORS[0]);
        chip.textContent = `${g.emoji ? g.emoji + " " : ""}${g.name}`;
        meta.appendChild(chip);
      }
      if (n.checks) {
        const c = document.createElement("span");
        c.className = "check-stat" + (n.checks.done === n.checks.total ? " done" : "");
        c.innerHTML = '<svg><use href="#i-check"/></svg>';
        c.appendChild(document.createTextNode(`${n.checks.done}/${n.checks.total}`));
        meta.appendChild(c);
      }
      if (n.media.images) {
        const c = document.createElement("span");
        c.className = "check-stat";
        c.innerHTML = '<svg><use href="#i-image"/></svg>';
        c.appendChild(document.createTextNode(String(n.media.images)));
        meta.appendChild(c);
      }
      if (n.media.drawings) {
        const c = document.createElement("span");
        c.className = "check-stat";
        c.innerHTML = '<svg><use href="#i-pen"/></svg>';
        c.appendChild(document.createTextNode(String(n.media.drawings)));
        meta.appendChild(c);
      }
      n.tags.slice(0, 3).forEach((t) => {
        const s = document.createElement("span");
        s.className = "tag-mini";
        s.textContent = "#" + t;
        meta.appendChild(s);
      });
      const time = document.createElement("time");
      time.textContent = relTime(n.updatedAt);
      meta.appendChild(time);
      card.appendChild(meta);
      frag.appendChild(card);
    });
    list.innerHTML = "";
    list.appendChild(frag);
    updateListStatus(items.length);
  }

  function updateListStatus(count) {
    if (count === undefined) count = visibleNotes().length;
    const s = $("list-status");
    if (firstSnapshot) return;
    let msg = "";
    if (!count) {
      if (query) msg = "No notes match your search.";
      else if (filter.kind === "trash") msg = "Trash is empty.";
      else if (!notes.size) msg = "No notes yet. Tap + to write your first one.";
      else msg = "Nothing here yet.";
    }
    if (failedDecrypts) msg += (msg ? " " : "") + `${failedDecrypts} note(s) could not be decrypted.`;
    s.textContent = msg;
    s.hidden = !msg;
  }

  function renderSidebar() {
    if (!key) return;
    const counts = { all: 0, inbox: 0, pinned: 0, trash: 0 };
    const groupCounts = {};
    const tagCounts = {};
    notes.forEach((n) => {
      if (n.trashedAt) { counts.trash += 1; return; }
      counts.all += 1;
      if (n.pinned) counts.pinned += 1;
      if (!groupById(n.group)) counts.inbox += 1;
      else groupCounts[n.group] = (groupCounts[n.group] || 0) + 1;
      n.tags.forEach((t) => { tagCounts[t] = (tagCounts[t] || 0) + 1; });
    });
    document.querySelectorAll("[data-count]").forEach((el) => { el.textContent = counts[el.dataset.count] || ""; });
    document.querySelectorAll(".nav-item[data-filter]").forEach((el) => {
      el.classList.toggle("active", !query && filter.kind === el.dataset.filter);
    });

    const gl = $("group-list");
    gl.innerHTML = "";
    settings.groups.forEach((g) => {
      const row = document.createElement("div");
      row.className = "group-row";
      const b = document.createElement("button");
      b.type = "button";
      b.className = "nav-item" + (!query && filter.kind === "group" && filter.value === g.id ? " active" : "");
      b.dataset.group = g.id;
      const dot = document.createElement("i");
      dot.className = "dot";
      dot.style.background = g.color || COLORS[0];
      const label = document.createElement("span");
      label.textContent = `${g.emoji ? g.emoji + " " : ""}${g.name}`;
      const count = document.createElement("em");
      count.textContent = groupCounts[g.id] || "";
      b.append(dot, label, count);
      const edit = document.createElement("button");
      edit.type = "button";
      edit.className = "icon-btn tiny group-edit";
      edit.dataset.editGroup = g.id;
      edit.setAttribute("aria-label", "Edit group " + g.name);
      edit.innerHTML = '<svg><use href="#i-dots"/></svg>';
      row.append(b, edit);
      gl.appendChild(row);
    });
    if (!settings.groups.length) {
      gl.innerHTML = '<p class="side-hint">Make groups like Projects or Studies with +</p>';
    }

    const tags = Object.keys(tagCounts).sort();
    $("tags-section").hidden = !tags.length;
    const tl = $("tag-list");
    tl.innerHTML = "";
    tags.forEach((t) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "tag-pill" + (!query && filter.kind === "tag" && filter.value === t ? " active" : "");
      b.dataset.tag = t;
      b.textContent = "#" + t;
      tl.appendChild(b);
    });
    if (filter.kind === "group" && !groupById(filter.value)) setFilter({ kind: "all" });
  }

  function setFilter(f) {
    if (selecting) { selecting = false; selected.clear(); app.classList.remove("selecting"); $("bulk-bar").hidden = true; $("btn-select").classList.remove("on"); }
    filter = f;
    savePref("ss-filter", f);
    if (query) { query = ""; $("search").value = ""; }
    app.classList.remove("sidebar-open");
    $("scrim").hidden = true;
    renderSidebar();
    renderList();
    if (window.matchMedia("(max-width: 760px)").matches) closeEditor();
  }

  function applyView() {
    if (view === "grid" && openId && app.classList.contains("is-editing") && !app.classList.contains("view-grid")) closeEditor();
    app.classList.toggle("view-grid", view === "grid");
    document.querySelectorAll("[data-view]").forEach((b) => b.classList.toggle("active", b.dataset.view === view));
    $("btn-mobile-view").querySelector("use").setAttribute("href", view === "grid" ? "#i-list" : "#i-grid");
  }

  // ----- Editor ----------------------------------------------------------------

  async function ensureEditor() {
    if (editor) return;
    editor = new window.EditorJS({
      holder: "editorjs",
      placeholder: "Start writing… press / or + for lists, checklists, images and drawings",
      minHeight: 160,
      autofocus: false,
      inlineToolbar: ["bold", "italic", "link"],
      tools: {
        header: { class: window.Header, inlineToolbar: true, config: { levels: [1, 2, 3], defaultLevel: 2 }, shortcut: "CMD+SHIFT+H" },
        list: { class: window.EditorjsList, inlineToolbar: true, config: { defaultStyle: "unordered", maxLevel: 6 }, shortcut: "CMD+SHIFT+L" },
        image: { class: window.SSTools.ImageTool, config: { media } },
        drawing: { class: window.SSTools.DrawingTool }
      },
      onChange: () => { if (!rendering) markDirty(); }
    });
    await editor.isReady;
  }

  async function loadIntoEditor(note) {
    rendering = true;
    $("note-title").value = note.title;
    autoGrow($("note-title"));
    renderTagChips(note);
    fillGroupSelect(note);
    updatePinButton(note);
    const trashed = !!note.trashedAt;
    $("trashed-banner").hidden = !trashed;
    $("btn-trash").hidden = trashed;
    $("btn-restore").hidden = !trashed;
    $("btn-pin").hidden = trashed;
    $("note-title").readOnly = trashed;
    $("tag-input").hidden = trashed;
    $("conflict-banner").hidden = true;
    pendingRemote = null;
    try {
      if (editor.readOnly.isEnabled !== trashed) await editor.readOnly.toggle(trashed);
      if (note.doc.blocks.length) await editor.render(note.doc);
      else await editor.clear();
    } catch (e) {
      console.error(e);
    }
    updateFooter(note);
    setTimeout(() => { rendering = false; }, 300);
  }

  function updateFooter(note) {
    const words = (note.title + " " + note.text).trim().split(/\s+/).filter(Boolean).length;
    $("word-count").textContent = words + (words === 1 ? " word" : " words");
    $("updated-at").textContent = "Edited " + relTime(note.updatedAt);
  }

  async function openNote(id) {
    if (id === openId) { app.classList.add("is-editing"); return; }
    await flushSave();
    const note = notes.get(id);
    if (!note) return;
    openId = id;
    dirty = false;
    setSaveStatus("");
    $("editor-empty").hidden = true;
    $("editor-wrap").hidden = false;
    app.classList.add("is-editing");
    document.querySelectorAll(".note-card.active").forEach((c) => c.classList.remove("active"));
    const card = document.querySelector(`.note-card[data-id="${CSS.escape(id)}"]`);
    if (card) card.classList.add("active");
    await loadIntoEditor(note);
  }

  function closeEditor(save = true) {
    if (save) flushSave();
    openId = null;
    dirty = false;
    $("editor-wrap").hidden = true;
    $("editor-empty").hidden = false;
    app.classList.remove("is-editing");
    document.querySelectorAll(".note-card.active").forEach((c) => c.classList.remove("active"));
  }

  function markDirty() {
    if (!openId) return;
    const n = notes.get(openId);
    if (n && n.trashedAt) return;
    dirty = true;
    setSaveStatus("Editing…");
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => { flushSave(); }, 700);
  }

  /** Saves the open note if it has unsaved edits. Calls are serialized. */
  function flushSave() {
    clearTimeout(saveTimer);
    saveChain = saveChain.then(async () => {
      if (!dirty || !openId || !key) return;
      const note = notes.get(openId);
      if (!note) return;
      dirty = false;
      const title = $("note-title").value;
      let doc = note.doc;
      try {
        doc = await editor.save();
      } catch (e) {
        console.error(e);
      }
      // Editor.js also reports layout changes (e.g. an image finishing loading).
      // Only save when the title or content really changed.
      const sig = (d) => JSON.stringify((d.blocks || []).map((b) => [b.type, b.data]));
      const force = forceSave;
      forceSave = false;
      if (!force && title === note.title && sig(doc) === sig(note.doc)) {
        setSaveStatus("");
        return;
      }
      note.title = title;
      note.doc = doc;
      await persist(note);
      updateFooter(note);
      renderList();
      renderSidebar();
    }).catch((e) => { console.error(e); setSaveStatus("Not saved"); });
    return saveChain;
  }

  async function createNote(init = {}) {
    if (!key) return;
    await flushSave();
    if (query) { query = ""; $("search").value = ""; }
    if (filter.kind === "trash") setFilter({ kind: "all" });
    const id = init.id || S.newNoteId(user.uid);
    const note = normalizeNote(id, {
      title: init.title || "",
      doc: init.doc || B.emptyDoc(),
      group: init.group || (filter.kind === "group" ? filter.value : "inbox"),
      tags: init.tags || (filter.kind === "tag" ? [filter.value] : []),
      pinned: init.pinned !== undefined ? init.pinned : filter.kind === "pinned"
    }, 0);
    notes.set(id, note);
    await persist(note);
    renderSidebar();
    renderList();
    await openNote(id);
    if (init.focus !== false) $("note-title").focus();
    return note;
  }

  function autoGrow(el) {
    el.style.height = "auto";
    el.style.height = el.scrollHeight + "px";
  }

  // ----- Group / tags / pin / trash on the open note ------------------------------

  function fillGroupSelect(note) {
    const sel = $("note-group");
    sel.innerHTML = "";
    const inbox = new Option("Inbox", "inbox");
    sel.add(inbox);
    settings.groups.forEach((g) => sel.add(new Option(`${g.emoji ? g.emoji + " " : ""}${g.name}`, g.id)));
    sel.value = note && groupById(note.group) ? note.group : "inbox";
  }

  function updatePinButton(note) {
    const b = $("btn-pin");
    b.setAttribute("aria-pressed", String(note.pinned));
    b.classList.toggle("on", note.pinned);
    b.title = note.pinned ? "Unpin" : "Pin";
  }

  /** Applies a metadata change to the open note, saving content too. */
  async function changeOpenNote(mutator) {
    const note = notes.get(openId);
    if (!note) return;
    await flushSave();
    mutator(note);
    if (!note.trashedAt) note.title = $("note-title").value;
    await persist(note);
    renderSidebar();
    renderList();
  }

  function normalizeTag(raw) {
    return raw.trim().replace(/^#+/, "").toLowerCase().replace(/\s+/g, "-").replace(/[^\p{L}\p{N}_\-/]/gu, "").slice(0, 30);
  }

  function renderTagChips(note) {
    const wrap = $("tag-chips");
    wrap.innerHTML = "";
    note.tags.forEach((t) => {
      const chip = document.createElement("span");
      chip.className = "tag-chip";
      chip.textContent = "#" + t;
      if (!note.trashedAt) {
        const x = document.createElement("button");
        x.type = "button";
        x.dataset.removeTag = t;
        x.setAttribute("aria-label", "Remove tag " + t);
        x.textContent = "×";
        chip.appendChild(x);
      }
      wrap.appendChild(chip);
    });
  }

  async function addTag(raw) {
    const t = normalizeTag(raw);
    if (!t) return;
    await changeOpenNote((n) => { if (!n.tags.includes(t)) n.tags.push(t); });
    renderTagChips(notes.get(openId));
  }

  async function trashNote(id) {
    const note = notes.get(id);
    if (!note) return;
    if (id === openId) await flushSave();
    note.trashedAt = Date.now();
    await persist(note, { touch: false });
    if (id === openId) closeEditor(false);
    renderSidebar();
    renderList();
    toast("Moved to Trash", { label: "Undo", run: () => restoreNote(id) });
  }

  async function restoreNote(id) {
    const note = notes.get(id);
    if (!note) return;
    note.trashedAt = null;
    await persist(note, { touch: false });
    if (id === openId) await loadIntoEditor(note);
    renderSidebar();
    renderList();
    toast("Note restored");
  }

  async function deleteForever(id) {
    const note = notes.get(id);
    if (!note) return;
    if (!(await confirmDanger("Delete forever?", `"${note.title || "Untitled"}" will be permanently deleted.`, "Delete"))) return;
    notes.delete(id);
    if (id === openId) closeEditor(false);
    S.deleteNote(user.uid, id).catch((e) => toast(friendlyError(e)));
    S.deleteAttachmentsForNote(user.uid, id).catch(() => {});
    renderSidebar();
    renderList();
  }

  async function emptyTrash() {
    const trashed = [...notes.values()].filter((n) => n.trashedAt);
    if (!trashed.length) return;
    if (!(await confirmDanger("Empty Trash?", `${trashed.length} note(s) will be permanently deleted.`, "Empty Trash"))) return;
    trashed.forEach((n) => {
      notes.delete(n.id);
      if (n.id === openId) closeEditor(false);
      S.deleteNote(user.uid, n.id).catch(() => {});
      S.deleteAttachmentsForNote(user.uid, n.id).catch(() => {});
    });
    renderSidebar();
    renderList();
  }

  // ----- Select mode, bulk actions, drag & drop ----------------------------------

  function setSelecting(on, firstId) {
    selecting = !!on;
    selected.clear();
    if (firstId) selected.add(firstId);
    app.classList.toggle("selecting", selecting);
    $("bulk-bar").hidden = !selecting;
    $("btn-select").classList.toggle("on", selecting);
    $("btn-select").setAttribute("aria-pressed", String(selecting));
    if (selecting && openId && window.matchMedia("(max-width: 760px)").matches) closeEditor();
    if (selecting) fillBulkGroup();
    renderList();
    updateBulk();
  }

  function updateBulk() {
    if (!selecting) return;
    const n = selected.size;
    $("bulk-count").textContent = n ? `${n} selected` : "Tap notes to select";
    ["bulk-group", "bulk-pin", "bulk-trash"].forEach((id) => { $(id).disabled = !n; });
  }

  function fillBulkGroup() {
    const sel = $("bulk-group");
    sel.innerHTML = "";
    sel.add(new Option("Move to…", ""));
    sel.add(new Option("Inbox", "inbox"));
    settings.groups.forEach((g) => sel.add(new Option(`${g.emoji ? g.emoji + " " : ""}${g.name}`, g.id)));
    sel.value = "";
  }

  /** Applies a change to several notes. Keeps their order (no "edited" bump). */
  async function applyToNotes(ids, mutator) {
    if (ids.includes(openId)) await flushSave();
    const list = ids.map((id) => notes.get(id)).filter(Boolean);
    for (const n of list) {
      mutator(n);
      await persist(n, { touch: false });
    }
    if (openId && ids.includes(openId)) {
      const open = notes.get(openId);
      if (open) { fillGroupSelect(open); updatePinButton(open); }
    }
    renderSidebar();
    renderList();
    return list.length;
  }

  async function moveNotes(ids, groupId) {
    const g = groupById(groupId);
    const count = await applyToNotes(ids, (n) => { n.group = g ? g.id : "inbox"; });
    toast(`Moved ${count} note${count === 1 ? "" : "s"} to ${g ? g.name : "Inbox"}`);
  }

  async function trashNotes(ids) {
    const count = await applyToNotes(ids, (n) => { n.trashedAt = Date.now(); });
    if (ids.includes(openId)) closeEditor(false);
    toast(`Moved ${count} note${count === 1 ? "" : "s"} to Trash`, { label: "Undo", run: () => applyToNotes(ids, (n) => { n.trashedAt = null; }) });
  }

  let dragIds = null;
  $("note-list").addEventListener("dragstart", (e) => {
    const card = e.target.closest(".note-card");
    if (!card) return;
    dragIds = selecting && selected.has(card.dataset.id) ? [...selected] : [card.dataset.id];
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", dragIds.length + " note(s)");
    app.classList.add("dragging");
  });
  $("note-list").addEventListener("dragend", () => {
    dragIds = null;
    app.classList.remove("dragging");
    document.querySelectorAll(".drop-target").forEach((x) => x.classList.remove("drop-target"));
  });
  const dropTarget = (e) => e.target.closest("[data-group], .nav-item[data-filter=inbox], .nav-item[data-filter=pinned], .nav-item[data-filter=trash]");
  $("sidebar").addEventListener("dragover", (e) => {
    const t = dropTarget(e);
    if (!t || !dragIds) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    document.querySelectorAll(".drop-target").forEach((x) => { if (x !== t) x.classList.remove("drop-target"); });
    t.classList.add("drop-target");
  });
  $("sidebar").addEventListener("dragleave", (e) => {
    const t = dropTarget(e);
    if (t && !t.contains(e.relatedTarget)) t.classList.remove("drop-target");
  });
  $("sidebar").addEventListener("drop", async (e) => {
    const t = dropTarget(e);
    if (!t || !dragIds) return;
    e.preventDefault();
    t.classList.remove("drop-target");
    const ids = dragIds;
    dragIds = null;
    if (t.dataset.group) await moveNotes(ids, t.dataset.group);
    else if (t.dataset.filter === "inbox") await moveNotes(ids, "inbox");
    else if (t.dataset.filter === "pinned") { await applyToNotes(ids, (n) => { n.pinned = true; }); toast("Pinned"); }
    else if (t.dataset.filter === "trash") await trashNotes(ids);
    if (selecting) setSelecting(false);
  });

  // ----- Group dialog -------------------------------------------------------------

  let editingGroupId = null;
  let chosenColor = COLORS[0];

  function openGroupDialog(id) {
    editingGroupId = id || null;
    const g = id ? groupById(id) : null;
    $("group-dialog-title").textContent = g ? "Edit group" : "New group";
    $("group-name").value = g ? g.name : "";
    $("group-emoji").value = g ? g.emoji || "" : "";
    chosenColor = g ? g.color || COLORS[0] : COLORS[settings.groups.length % COLORS.length];
    $("btn-group-delete").hidden = !g;
    const row = $("group-colors");
    row.innerHTML = "";
    COLORS.forEach((c) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "swatch" + (c === chosenColor ? " on" : "");
      b.style.background = c;
      b.dataset.color = c;
      b.setAttribute("role", "radio");
      b.setAttribute("aria-checked", String(c === chosenColor));
      b.setAttribute("aria-label", "Colour " + c);
      row.appendChild(b);
    });
    $("group-dialog").showModal();
    $("group-name").focus();
  }

  async function saveGroup(event) {
    event.preventDefault();
    const name = $("group-name").value.trim();
    if (!name) return;
    const emoji = $("group-emoji").value.trim();
    if (editingGroupId) {
      const g = groupById(editingGroupId);
      Object.assign(g, { name, emoji, color: chosenColor });
    } else {
      const id = "g" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
      settings.groups.push({ id, name, emoji, color: chosenColor });
    }
    $("group-dialog").close();
    renderSidebar();
    renderList();
    if (openId) fillGroupSelect(notes.get(openId));
    try { await saveSettings(); } catch (e) { toast(friendlyError(e)); }
  }

  async function deleteGroup() {
    const g = groupById(editingGroupId);
    if (!g) return;
    $("group-dialog").close();
    if (!(await confirmDanger(`Delete "${g.name}"?`, "Its notes are not deleted; they move to Inbox.", "Delete group"))) return;
    settings.groups = settings.groups.filter((x) => x.id !== g.id);
    for (const n of notes.values()) {
      if (n.group === g.id) { n.group = "inbox"; await persist(n, { touch: false }); }
    }
    if (filter.kind === "group" && filter.value === g.id) setFilter({ kind: "all" });
    renderSidebar();
    renderList();
    if (openId) fillGroupSelect(notes.get(openId));
    try { await saveSettings(); } catch (e) { toast(friendlyError(e)); }
  }

  // ----- Backup ------------------------------------------------------------------

  async function exportBackup() {
    await flushSave();
    const choice = await ask("Download backup", "Backups are NOT encrypted. Keep the file somewhere safe.", [
      { label: "Cancel", value: "cancel", kind: "ghost" },
      { label: "Markdown (readable)", value: "md", kind: "" },
      { label: "JSON (can be imported)", value: "json", kind: "primary" }
    ]);
    if (choice === "cancel") return;
    const all = [...notes.values()].filter((n) => !n.trashedAt).sort((a, b) => b.updatedAt - a.updatedAt);
    const stamp = new Date().toISOString().slice(0, 10);
    if (choice === "json") {
      const attachments = {};
      const ids = all.flatMap((n) => B.attachmentIds(n.doc));
      for (let i = 0; i < ids.length; i++) {
        toast(`Preparing images ${i + 1} of ${ids.length}…`);
        try { attachments[ids[i]] = await attachmentDataUrl(ids[i]); } catch (e) { /* skip unavailable */ }
      }
      const data = { app: "SafeScribe", format: 2, exportedAt: new Date().toISOString(), groups: settings.groups, templates: settings.templates, notes: all.map(payloadOf), attachments };
      download(`safescribe-backup-${stamp}.json`, JSON.stringify(data, null, 2), "application/json");
    } else {
      const parts = all.map((n) => {
        const g = groupOf(n);
        const meta = [g ? "Group: " + g.name : "Group: Inbox", n.tags.length ? "Tags: " + n.tags.map((t) => "#" + t).join(" ") : "", "Edited: " + new Date(n.updatedAt).toLocaleString()].filter(Boolean).join(" · ");
        return `# ${n.title || "Untitled"}\n\n_${meta}_\n\n${B.toMarkdown(n.doc)}`.trim();
      });
      download(`safescribe-notes-${stamp}.md`, parts.join("\n\n---\n\n") + "\n", "text/markdown");
    }
    toast("Backup downloaded");
  }

  async function importBackup(file) {
    let data;
    try {
      data = JSON.parse(await file.text());
    } catch (e) {
      return toast("That file is not a SafeScribe JSON backup.");
    }
    if (!data || data.app !== "SafeScribe" || !Array.isArray(data.notes)) return toast("That file is not a SafeScribe JSON backup.");
    if ((await ask("Import backup?", `${data.notes.length} note(s) will be added as new notes. Nothing existing is changed.`)) !== "ok") return;
    let groupsChanged = false;
    (data.groups || []).forEach((g) => {
      if (g && g.id && g.name && !groupById(g.id)) { settings.groups.push({ id: g.id, name: g.name, emoji: g.emoji || "", color: g.color || COLORS[0] }); groupsChanged = true; }
    });
    (data.templates || []).forEach((t) => {
      if (t && t.id && t.name && t.doc && !settings.templates.find((x) => x.id === t.id)) { settings.templates.push(t); groupsChanged = true; }
    });
    if (groupsChanged) await saveSettings();
    const atts = data.attachments || {};
    for (const p of data.notes) {
      const id = S.newNoteId(user.uid);
      if (p.doc && Array.isArray(p.doc.blocks)) {
        for (const b of p.doc.blocks) {
          if (b.type === "image" && b.data && b.data.att) {
            const src = atts[b.data.att];
            if (typeof src === "string" && src.startsWith("data:image/")) b.data.att = await dataUrlToAttachment(src, id);
          }
        }
      }
      const note = normalizeNote(id, p, 0);
      notes.set(id, note);
      await persist(note, { touch: false });
    }
    renderSidebar();
    renderList();
    toast(`Imported ${data.notes.length} note(s)`);
  }

  // ----- Note menu: share, export, duplicate, template ---------------------------

  const safeFileName = (n) => ((n.title || "Untitled").replace(/[\\/:*?"<>|]+/g, " ").trim().slice(0, 80) || "Untitled");

  async function currentNote() {
    await flushSave();
    return notes.get(openId);
  }

  function toggleMenu(open) {
    const m = $("note-menu");
    const show = open === undefined ? m.hidden : open;
    m.hidden = !show;
    $("btn-more").setAttribute("aria-expanded", String(show));
  }

  async function shareNote(n) {
    const text = [n.title || "Untitled", B.toPlain(n.doc)].filter(Boolean).join("\n\n");
    if (navigator.share) {
      try { await navigator.share({ title: n.title || "Note", text }); } catch (e) { /* cancelled */ }
      return;
    }
    try {
      await navigator.clipboard.writeText(text);
      toast("Copied to clipboard. Paste it anywhere to share.");
    } catch (e) {
      toast("Sharing isn't available in this browser.");
    }
  }

  async function exportMarkdown(n) {
    const images = {};
    for (const att of B.attachmentIds(n.doc)) {
      try { images[att] = await attachmentDataUrl(att); } catch (e) { /* skip */ }
    }
    const md = `# ${n.title || "Untitled"}\n\n${B.toMarkdown(n.doc, { images })}\n`;
    download(safeFileName(n) + ".md", md, "text/markdown");
  }

  function exportText(n) {
    download(safeFileName(n) + ".txt", `${n.title || "Untitled"}\n\n${B.toPlain(n.doc)}\n`, "text/plain");
  }

  async function printNote(n) {
    const images = {};
    for (const att of B.attachmentIds(n.doc)) {
      try { images[att] = await media.url(att); } catch (e) { /* skip */ }
    }
    const g = groupOf(n);
    const meta = [g ? g.name : "", n.tags.map((t) => "#" + t).join(" "), new Date(n.updatedAt).toLocaleString()].filter(Boolean).join(" · ");
    const root = $("print-root");
    root.innerHTML = `<article><h1>${B.escapeHtml(n.title || "Untitled")}</h1><p class="print-meta">${B.escapeHtml(meta)}</p>${B.toHTML(n.doc, { images, ink: "#111111" })}</article>`;
    await Promise.all([...root.querySelectorAll("img")].map((img) => (img.complete ? null : new Promise((r) => { img.onload = img.onerror = r; }))));
    const oldTitle = document.title;
    document.title = safeFileName(n);
    const done = () => { document.title = oldTitle; root.innerHTML = ""; window.removeEventListener("afterprint", done); };
    window.addEventListener("afterprint", done);
    window.print();
  }

  async function duplicateNote(n) {
    const id = S.newNoteId(user.uid);
    const doc = JSON.parse(JSON.stringify(n.doc));
    for (const b of doc.blocks) {
      if (b.type === "image" && b.data && b.data.att) {
        const d = await S.getAttachment(user.uid, b.data.att).catch(() => null);
        if (!d) continue;
        const na = S.newAttachmentId(user.uid);
        S.putAttachment(user.uid, na, { iv: d.iv, ct: d.ct }, id, d.type).catch(() => {});
        if (mediaCache.has(b.data.att)) mediaCache.set(na, mediaCache.get(b.data.att));
        b.data.att = na;
      }
    }
    await createNote({ id, title: (n.title || "Untitled") + " (copy)", doc, group: n.group, tags: n.tags.slice(), pinned: false, focus: false });
    toast("Duplicated");
  }

  /** Small text prompt built on the confirm dialog. */
  function askText(title, label, value, type) {
    const dlg = $("confirm-dialog");
    $("confirm-title").textContent = title;
    const text = $("confirm-text");
    text.textContent = "";
    const input = document.createElement("input");
    input.className = "dialog-input";
    input.value = value || "";
    input.setAttribute("aria-label", label);
    input.maxLength = type === "password" ? 200 : 60;
    if (type) input.type = type;
    if (type === "password") input.autocomplete = "current-password";
    text.appendChild(input);
    const actions = dlg.querySelector(".dialog-actions");
    actions.innerHTML = '<span class="spacer"></span><button value="cancel" class="btn small ghost">Cancel</button><button value="ok" class="btn small primary">' + (type === "password" ? "Continue" : "Save") + "</button>";
    input.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); dlg.close("ok"); } });
    return new Promise((resolve) => {
      dlg.returnValue = "cancel";
      dlg.addEventListener("close", () => resolve(dlg.returnValue === "ok" ? input.value.trim() : null), { once: true });
      dlg.showModal();
      input.focus();
      input.select();
    });
  }

  async function saveAsTemplate(n) {
    const name = await askText("Save as template", "Template name", n.title || "My template");
    if (!name) return;
    const doc = JSON.parse(JSON.stringify(n.doc));
    const hadImages = doc.blocks.some((b) => b.type === "image");
    doc.blocks = doc.blocks.filter((b) => b.type !== "image");
    settings.templates.push({ id: "t" + Date.now().toString(36), name, title: n.title || "", doc });
    try { await saveSettings(); } catch (e) { return toast(friendlyError(e)); }
    toast(hadImages ? "Template saved (images aren't kept in templates)" : "Template saved");
  }

  const today = () => new Date().toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" });
  const P = (text) => ({ type: "paragraph", data: { text } });
  const H = (text, level = 2) => ({ type: "header", data: { text, level } });
  const L = (style, items) => ({ type: "list", data: { style, meta: style === "checklist" ? {} : style === "ordered" ? { counterType: "numeric" } : {}, items: items.map((t) => ({ content: t, meta: style === "checklist" ? { checked: false } : {}, items: [] })) } });
  const docOf = (blocks) => ({ time: Date.now(), blocks, version: "2.31.7" });

  const BUILTIN_TEMPLATES = [
    { id: "b-todo", name: "To-do list", icon: "✅", make: () => ({ title: "To-do", doc: docOf([L("checklist", ["", "", ""])]) }) },
    { id: "b-day", name: "Daily plan", icon: "🗓️", make: () => ({ title: "Plan · " + today(), doc: docOf([H("Top 3 today"), L("checklist", ["", "", ""]), H("Schedule"), L("unordered", [""]), H("Notes"), P("")]) }) },
    { id: "b-meet", name: "Meeting notes", icon: "👥", make: () => ({ title: "Meeting · " + today(), doc: docOf([H("Who"), P(""), H("Agenda"), L("unordered", [""]), H("Notes"), P(""), H("Action items"), L("checklist", [""])]) }) },
    { id: "b-project", name: "Project", icon: "🚀", make: () => ({ title: "Project name", doc: docOf([H("Goal"), P(""), H("Tasks"), L("checklist", ["", ""]), H("Links"), L("unordered", [""]), H("Ideas"), L("unordered", [""])]) }) },
    { id: "b-study", name: "Study notes", icon: "📚", make: () => ({ title: "Subject · Topic", doc: docOf([H("Key points"), L("unordered", [""]), H("Formulas / definitions"), P(""), H("Questions to revise"), L("checklist", [""])]) }) }
  ];

  function openTemplates() {
    app.classList.remove("sidebar-open");
    $("scrim").hidden = true;
    const list = $("template-list");
    list.innerHTML = "";
    const add = (label, icon, onPick, onDelete) => {
      const row = document.createElement("div");
      row.className = "template-row";
      const b = document.createElement("button");
      b.type = "button";
      b.className = "template-item";
      const i = document.createElement("span");
      i.className = "template-icon";
      i.textContent = icon;
      const t = document.createElement("span");
      t.textContent = label;
      b.append(i, t);
      b.addEventListener("click", () => { $("templates-dialog").close(); onPick(); });
      row.appendChild(b);
      if (onDelete) {
        const x = document.createElement("button");
        x.type = "button";
        x.className = "icon-btn tiny";
        x.setAttribute("aria-label", "Delete template " + label);
        x.innerHTML = '<svg><use href="#i-trash"/></svg>';
        x.addEventListener("click", onDelete);
        row.appendChild(x);
      }
      list.appendChild(row);
    };
    add("Blank note", "📝", () => createNote());
    BUILTIN_TEMPLATES.forEach((t) => add(t.name, t.icon, () => createNote(t.make())));
    if (settings.templates.length) {
      const h = document.createElement("p");
      h.className = "template-heading";
      h.textContent = "Your templates";
      list.appendChild(h);
      settings.templates.forEach((t) => add(t.name, "⭐", () => createNote({ title: t.title, doc: JSON.parse(JSON.stringify(t.doc)) }), async () => {
        settings.templates = settings.templates.filter((x) => x.id !== t.id);
        await saveSettings().catch((e) => toast(friendlyError(e)));
        openTemplates();
      }));
    }
    if (!$("templates-dialog").open) $("templates-dialog").showModal();
  }

  /** Text, links or titles shared from another app (Android share sheet). */
  function linkify(escaped) {
    return escaped.replace(/https?:\/\/[^\s<]+[^\s<.,;:!?)\]'"]/g, (u) => `<a href="${u}">${u}</a>`);
  }
  function createFromShare(sh) {
    const text = String(sh.text || "").trim();
    const url = String(sh.url || "").trim();
    let title = String(sh.title || "").trim();
    let body = text;
    if (!title) {
      const first = (text.split("\n")[0] || url || "Shared note").trim();
      title = first.length > 80 ? first.slice(0, 77) + "…" : first;
      if (first === text) body = "";
    }
    const doc = B.textToBlocks(body);
    doc.blocks.forEach((b) => {
      if (b.type === "paragraph") b.data.text = linkify(b.data.text);
      if (b.type === "list") b.data.items.forEach((it) => { it.content = linkify(it.content); });
    });
    if (url && !text.includes(url)) doc.blocks.push(P(linkify(B.escapeHtml(url))));
    if (!doc.blocks.length && /^https?:/.test(title)) doc.blocks.push(P(linkify(B.escapeHtml(title))));
    createNote({ title, doc, group: "inbox", tags: [], pinned: false, focus: false })
      .then(() => toast("Saved to Inbox"));
  }

  // ----- Events -------------------------------------------------------------------

  $("btn-google").addEventListener("click", async () => {
    showError($("login-error"), "");
    $("btn-google").disabled = true;
    try { await S.signIn(); } catch (err) { showError($("login-error"), err.message || "Google sign-in failed."); }
    finally { $("btn-google").disabled = false; }
  });

  $("form-unlock").addEventListener("submit", submitUnlock);
  document.querySelectorAll("[data-toggle-password]").forEach((button) => {
    button.addEventListener("click", () => {
      const input = $(button.dataset.togglePassword);
      const visible = input.type === "text";
      input.type = visible ? "password" : "text";
      button.textContent = visible ? "Show" : "Hide";
      button.setAttribute("aria-pressed", String(!visible));
    });
  });
  $("btn-forgot").addEventListener("click", () => { showError($("unlock-error"), ""); setUnlockMode("reset"); });
  $("btn-cancel-reset").addEventListener("click", () => { showError($("unlock-error"), ""); prepareUnlock(); });
  $("btn-signout-unlock").addEventListener("click", () => S.signOut());
  $("btn-signout").addEventListener("click", async () => { await flushSave(); S.signOut(); });
  $("btn-lock").addEventListener("click", lockVault);
  $("btn-mobile-lock").addEventListener("click", lockVault);

  ["btn-new-side", "btn-fab"].forEach((id) => $(id).addEventListener("click", () => {
    app.classList.remove("sidebar-open");
    $("scrim").hidden = true;
    createNote();
  }));

  document.querySelectorAll("[data-open-sidebar]").forEach((b) => b.addEventListener("click", () => {
    app.classList.add("sidebar-open");
    $("scrim").hidden = false;
  }));
  document.querySelectorAll("[data-close-sidebar]").forEach((b) => b.addEventListener("click", () => {
    app.classList.remove("sidebar-open");
    $("scrim").hidden = true;
  }));

  $("sidebar").addEventListener("click", (e) => {
    const f = e.target.closest("[data-filter]");
    if (f) return setFilter({ kind: f.dataset.filter });
    const g = e.target.closest("[data-group]");
    if (g) return setFilter({ kind: "group", value: g.dataset.group });
    const t = e.target.closest("[data-tag]");
    if (t) return setFilter({ kind: "tag", value: t.dataset.tag });
    const ed = e.target.closest("[data-edit-group]");
    if (ed) return openGroupDialog(ed.dataset.editGroup);
  });
  $("btn-add-group").addEventListener("click", () => openGroupDialog(null));
  $("group-form").addEventListener("submit", saveGroup);
  $("btn-group-cancel").addEventListener("click", () => $("group-dialog").close());
  $("btn-group-delete").addEventListener("click", deleteGroup);
  $("group-colors").addEventListener("click", (e) => {
    const s = e.target.closest("[data-color]");
    if (!s) return;
    chosenColor = s.dataset.color;
    $("group-colors").querySelectorAll(".swatch").forEach((x) => {
      x.classList.toggle("on", x === s);
      x.setAttribute("aria-checked", String(x === s));
    });
  });

  $("note-list").addEventListener("click", (e) => {
    const card = e.target.closest(".note-card");
    if (!card) return;
    if (selecting) {
      const id = card.dataset.id;
      if (selected.has(id)) selected.delete(id); else selected.add(id);
      card.classList.toggle("selected", selected.has(id));
      card.setAttribute("aria-pressed", String(selected.has(id)));
      updateBulk();
      return;
    }
    openNote(card.dataset.id);
  });
  // Long-press (phone) or right-click (PC) on a note starts selecting.
  $("note-list").addEventListener("contextmenu", (e) => {
    const card = e.target.closest(".note-card");
    if (!card || selecting || filter.kind === "trash") return;
    e.preventDefault();
    if (navigator.vibrate) navigator.vibrate(10);
    setSelecting(true, card.dataset.id);
  });
  $("btn-select").addEventListener("click", () => setSelecting(!selecting));
  $("bulk-done").addEventListener("click", () => setSelecting(false));
  $("bulk-group").addEventListener("change", async () => {
    const v = $("bulk-group").value;
    if (!v || !selected.size) return;
    await moveNotes([...selected], v);
    setSelecting(false);
  });
  $("bulk-pin").addEventListener("click", async () => {
    const ids = [...selected];
    const allPinned = ids.every((id) => notes.get(id) && notes.get(id).pinned);
    await applyToNotes(ids, (n) => { n.pinned = !allPinned; });
    toast(allPinned ? "Unpinned" : "Pinned");
    setSelecting(false);
  });
  $("bulk-trash").addEventListener("click", async () => {
    await trashNotes([...selected]);
    setSelecting(false);
  });
  $("btn-bio").addEventListener("click", bioUnlock);
  $("btn-bio-setup").addEventListener("click", toggleBioSetup);

  $("search").addEventListener("input", () => {
    query = $("search").value.trim();
    renderSidebar();
    renderList();
  });
  $("search").addEventListener("keydown", (e) => {
    if (e.key === "Escape") { $("search").value = ""; query = ""; renderSidebar(); renderList(); $("search").blur(); }
    if (e.key === "Enter") { const first = $("note-list").querySelector(".note-card"); if (first) openNote(first.dataset.id); }
  });
  $("btn-mobile-search").addEventListener("click", () => {
    closeEditor();
    $("search").focus();
  });

  document.querySelectorAll("[data-view]").forEach((b) => b.addEventListener("click", () => {
    view = b.dataset.view;
    savePref("ss-view", view);
    applyView();
  }));
  $("btn-mobile-view").addEventListener("click", () => {
    view = view === "grid" ? "list" : "grid";
    savePref("ss-view", view);
    applyView();
  });

  $("btn-back").addEventListener("click", () => { closeEditor(); renderList(); });
  $("note-title").addEventListener("input", () => { autoGrow($("note-title")); markDirty(); });
  $("note-title").addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      try { editor.caret.setToFirstBlock("start"); } catch (err) { editor.focus(); }
    }
  });
  $("note-group").addEventListener("change", () => {
    const v = $("note-group").value;
    changeOpenNote((n) => { n.group = v; });
  });
  $("btn-pin").addEventListener("click", async () => {
    await changeOpenNote((n) => { n.pinned = !n.pinned; });
    updatePinButton(notes.get(openId));
  });
  $("btn-trash").addEventListener("click", () => trashNote(openId));
  $("btn-restore").addEventListener("click", () => restoreNote(openId));
  $("btn-restore-2").addEventListener("click", () => restoreNote(openId));
  $("btn-delete-forever").addEventListener("click", () => deleteForever(openId));
  $("btn-empty-trash").addEventListener("click", emptyTrash);

  $("tag-input").addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === ",") {
      e.preventDefault();
      const v = $("tag-input").value;
      $("tag-input").value = "";
      addTag(v);
    } else if (e.key === "Backspace" && !$("tag-input").value) {
      const n = notes.get(openId);
      if (n && n.tags.length) changeOpenNote((x) => { x.tags.pop(); }).then(() => renderTagChips(n));
    }
  });
  $("tag-input").addEventListener("blur", () => {
    const v = $("tag-input").value;
    if (v.trim()) { $("tag-input").value = ""; addTag(v); }
  });
  $("tag-chips").addEventListener("click", (e) => {
    const x = e.target.closest("[data-remove-tag]");
    if (!x) return;
    const t = x.dataset.removeTag;
    changeOpenNote((n) => { n.tags = n.tags.filter((y) => y !== t); }).then(() => renderTagChips(notes.get(openId)));
  });

  $("btn-take-theirs").addEventListener("click", async () => {
    if (!pendingRemote) return;
    const remote = pendingRemote;
    dirty = false;
    clearTimeout(saveTimer);
    notes.set(remote.id, remote);
    await loadIntoEditor(remote);
    renderList();
  });
  $("btn-keep-mine").addEventListener("click", () => {
    if (!pendingRemote) return;
    const local = notes.get(openId);
    if (local) local.rev = Math.max(local.rev, pendingRemote.rev);
    pendingRemote = null;
    $("conflict-banner").hidden = true;
    dirty = true;
    forceSave = true;
    flushSave();
  });

  $("btn-theme").addEventListener("click", () => {
    const next = document.documentElement.dataset.theme === "light" ? "dark" : "light";
    document.documentElement.dataset.theme = next;
    try { localStorage.setItem("ss-theme", next); } catch (e) { /* ignore */ }
    document.querySelector('meta[name="theme-color"]').content = next === "light" ? "#f7f7f5" : "#111418";
  });
  $("btn-export").addEventListener("click", exportBackup);
  $("btn-import").addEventListener("click", () => $("import-file").click());
  $("import-file").addEventListener("change", () => {
    const f = $("import-file").files[0];
    $("import-file").value = "";
    if (f) importBackup(f);
  });

  $("btn-more").addEventListener("click", (e) => { e.stopPropagation(); toggleMenu(); });
  document.addEventListener("click", (e) => { if (!$("note-menu").hidden && !e.target.closest("#note-menu")) toggleMenu(false); });
  $("note-menu").addEventListener("click", async (e) => {
    const b = e.target.closest("[data-action]");
    if (!b) return;
    toggleMenu(false);
    const n = await currentNote();
    if (!n) return;
    const act = b.dataset.action;
    try {
      if (act === "share") await shareNote(n);
      else if (act === "pdf") await printNote(n);
      else if (act === "md") await exportMarkdown(n);
      else if (act === "txt") exportText(n);
      else if (act === "duplicate") await duplicateNote(n);
      else if (act === "template") await saveAsTemplate(n);
    } catch (err) {
      toast(friendlyError(err));
    }
  });
  $("btn-templates").addEventListener("click", openTemplates);

  document.addEventListener("keydown", (e) => {
    if (!key) return;
    if (e.key === "Escape" && !$("note-menu").hidden) { toggleMenu(false); return; }
    if (e.key === "Escape" && selecting) { setSelecting(false); return; }
    const mod = e.ctrlKey || e.metaKey;
    if (mod && e.key.toLowerCase() === "k") {
      e.preventDefault();
      if (window.matchMedia("(max-width: 760px)").matches || view === "grid") closeEditor();
      $("search").focus();
      $("search").select();
    } else if (e.altKey && !mod && e.code === "KeyN") {
      e.preventDefault();
      createNote();
    } else if (mod && e.key.toLowerCase() === "p" && openId) {
      e.preventDefault();
      currentNote().then((n) => n && printNote(n));
    } else if (mod && e.key.toLowerCase() === "s") {
      e.preventDefault();
      flushSave();
    } else if (e.key === "Escape" && document.activeElement === document.body && openId && (view === "grid" || window.matchMedia("(max-width: 760px)").matches)) {
      closeEditor();
    }
  });

  // Auto-lock after inactivity
  ["pointerdown", "keydown", "wheel", "touchstart"].forEach((ev) =>
    document.addEventListener(ev, () => { lastActivity = Date.now(); }, { passive: true }));
  setInterval(() => { if (key && Date.now() - lastActivity > AUTO_LOCK_MS) lockVault(); }, 30000);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") flushSave();
    else if (key && Date.now() - lastActivity > AUTO_LOCK_MS) lockVault();
  });
  window.addEventListener("pagehide", () => flushSave());
  window.addEventListener("offline", () => toast("You're offline. Changes are kept on this device and sync later."));
  window.addEventListener("online", () => toast("Back online. Syncing…"));

  // ----- Boot ------------------------------------------------------------------------

  if ("serviceWorker" in navigator && location.protocol !== "file:") {
    navigator.serviceWorker.register("service-worker.js").catch(() => {});
  }

  // Android share sheet → ?share_title=&share_text=&share_url= (see manifest.json).
  // Keep it until the vault is unlocked, then turn it into a note.
  (() => {
    const q = new URLSearchParams(location.search);
    if (!["share_title", "share_text", "share_url"].some((k) => q.get(k))) return;
    try {
      sessionStorage.setItem("ss-share", JSON.stringify({ title: q.get("share_title") || "", text: q.get("share_text") || "", url: q.get("share_url") || "" }));
    } catch (e) { /* ignore */ }
    history.replaceState(null, "", location.pathname);
  })();

  if (!S.init()) {
    $("config-warning").hidden = false;
    $("btn-google").disabled = true;
    showScreen("login");
    return;
  }

  S.onAuth((u) => {
    if (u) {
      if (user && user.uid === u.uid && key) return;
      user = u;
      fillUnlockProfile(u);
      prepareUnlock();
    } else {
      user = null;
      key = null;
      unsubs.forEach((x) => { try { x(); } catch (e) { /* ignore */ } });
      unsubs = [];
      notes = new Map();
      openId = null;
      showScreen("login");
    }
  });

  // Exposed for automated tests only (no secrets: the key is non-extractable).
  window.__SS_DEBUG__ = { state: () => ({ notes, settings, filter, openId, dirty, view }), editor: () => editor };
})();
