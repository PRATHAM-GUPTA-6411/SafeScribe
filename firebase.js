/**
 * firebase.js — SafeScribe storage layer (Firebase Auth + Firestore)
 *
 * PRIVACY: everything written here is already encrypted by crypto.js.
 * Firestore only ever sees: random IVs, AES-GCM ciphertext, a revision
 * number, a random device id and server timestamps.
 *
 * Layout (Release 1):
 *   users/{uid}/meta/vault        { v, salt, iterations, check:{iv,ct} }  (salt is not secret)
 *   users/{uid}/meta/settings     { iv, ct }   encrypted { groups }
 *   users/{uid}/notes_v2/{noteId} { iv, ct, rev, device, updatedAt }
 *   users/{uid}/attachments/{id}  { iv, ct, noteId, type, size }  encrypted image bytes (Release 2)
 *   users/{uid}/notes/{noteId}    old CryptoJS notes — read once for migration, never modified
 */

const firebaseConfig = {
  apiKey: "AIzaSyAxLl-z0vSSdHF4PL4KLIudd5Q46iynItM",
  authDomain: "safescribe-274bb.firebaseapp.com",
  projectId: "safescribe-274bb",
  storageBucket: "safescribe-274bb.firebasestorage.app",
  messagingSenderId: "362632932145",
  appId: "1:362632932145:web:1e81aadfa995cfdf109e10",
  measurementId: "G-9YT8Z103LE"
};

(function () {
  "use strict";

  let auth = null;
  let db = null;
  let provider = null;

  function init() {
    if (!window.firebase) return false;
    if (!firebase.apps.length) firebase.initializeApp(firebaseConfig);
    auth = firebase.auth();
    db = firebase.firestore();
    // Offline support: keeps a local copy of the (encrypted) documents so the
    // app opens and saves without a network; changes sync when back online.
    db.enablePersistence({ synchronizeTabs: true }).catch(() => {
      /* not supported in this browser (e.g. private mode); app still works online */
    });
    provider = new firebase.auth.GoogleAuthProvider();
    provider.setCustomParameters({ prompt: "select_account" });
    return true;
  }

  const userDoc = (uid) => db.collection("users").doc(uid);
  const notesCol = (uid) => userDoc(uid).collection("notes_v2");
  const metaDoc = (uid, id) => userDoc(uid).collection("meta").doc(id);
  const attCol = (uid) => userDoc(uid).collection("attachments");
  const legacyCol = (uid) => userDoc(uid).collection("notes");
  const now = () => firebase.firestore.FieldValue.serverTimestamp();

  async function deleteAll(query) {
    const snap = await query.get();
    const docs = snap.docs;
    for (let i = 0; i < docs.length; i += 400) {
      const batch = db.batch();
      docs.slice(i, i + 400).forEach((d) => batch.delete(d.ref));
      await batch.commit();
    }
  }

  window.SSStore = {
    init,

    signIn() {
      return auth.signInWithPopup(provider).catch((error) => {
        if (error.code === "auth/popup-blocked" || error.code === "auth/cancelled-popup-request") {
          return auth.signInWithRedirect(provider);
        }
        throw error;
      });
    },
    signOut: () => auth.signOut(),
    onAuth: (cb) => auth.onAuthStateChanged(cb),

    async getMeta(uid, id) {
      // Ask the server first; if the network is slow or offline, fall back to
      // this device's cached copy (it exists after the first successful load).
      let snap;
      try {
        snap = await metaDoc(uid, id).get({ source: "server" });
      } catch (err) {
        if (err.code === "permission-denied") throw err;
        try {
          snap = await metaDoc(uid, id).get({ source: "cache" });
        } catch (cacheErr) {
          throw err;
        }
        // Never treat "missing in cache" as "missing": that could start a new vault.
        if (!snap.exists) throw err;
      }
      return snap.exists ? snap.data() : null;
    },
    setMeta: (uid, id, data) => metaDoc(uid, id).set(data),

    watchMeta(uid, id, cb) {
      return metaDoc(uid, id).onSnapshot((snap) => cb(snap.exists ? snap.data() : null), () => {});
    },

    newNoteId: (uid) => notesCol(uid).doc().id,

    putNote(uid, id, box, rev, device) {
      return notesCol(uid).doc(id).set({ iv: box.iv, ct: box.ct, rev, device, updatedAt: now() });
    },
    deleteNote: (uid, id) => notesCol(uid).doc(id).delete(),

    /** Live updates. cb receives [{ type: "added"|"modified"|"removed", id, data }] */
    watchNotes(uid, cb, onError) {
      return notesCol(uid).onSnapshot(
        { includeMetadataChanges: false },
        (snap) => cb(snap.docChanges().map((c) => ({ type: c.type, id: c.doc.id, data: c.doc.data() }))),
        onError
      );
    },

    newAttachmentId: (uid) => attCol(uid).doc().id,

    /** Image bytes, already encrypted. noteId is a random id (not secret) used for cleanup. */
    putAttachment(uid, id, box, noteId, type) {
      return attCol(uid).doc(id).set({ iv: box.iv, ct: box.ct, noteId, type, size: box.ct.length, createdAt: now() });
    },
    async getAttachment(uid, id) {
      const ref = attCol(uid).doc(id);
      const snap = await ref.get().catch(() => ref.get({ source: "cache" }));
      return snap.exists ? snap.data() : null;
    },
    deleteAttachmentsForNote: (uid, noteId) => deleteAll(attCol(uid).where("noteId", "==", noteId)),

    async listLegacyNotes(uid) {
      const snap = await legacyCol(uid).get({ source: "server" }).catch(() => legacyCol(uid).get());
      return snap.docs.map((d) => {
        const data = d.data();
        const ts = (data.updatedAt && data.updatedAt.toMillis && data.updatedAt.toMillis()) || Date.now();
        const created = (data.createdAt && data.createdAt.toMillis && data.createdAt.toMillis()) || ts;
        return { id: d.id, ciphertext: data.ciphertext, updatedAt: ts, createdAt: created };
      });
    },

    /** Forgot-password reset: wipes new notes, settings, vault and old notes. */
    async wipeVault(uid) {
      await deleteAll(notesCol(uid));
      await deleteAll(attCol(uid));
      await deleteAll(legacyCol(uid));
      await metaDoc(uid, "settings").delete();
      await metaDoc(uid, "vault").delete();
    }
  };
})();
