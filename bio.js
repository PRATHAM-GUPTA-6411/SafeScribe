/**
 * bio.js — unlock with fingerprint / face / screen lock (per device)
 *
 * Uses a passkey (WebAuthn) on this device:
 *
 *  - Preferred ("prf" mode): the passkey's PRF extension returns a secret only
 *    after your fingerprint is checked. That secret encrypts your vault password,
 *    so the stored copy is useless without your finger. Supported by passkeys in
 *    Google Password Manager on Android (Chrome, Edge, Samsung Internet).
 *  - Fallback ("device" mode): if the passkey has no PRF, the password is
 *    encrypted with a non-extractable key kept in this browser, and the app asks
 *    for your fingerprint before using it.
 *
 * Nothing here is ever uploaded. Stored in IndexedDB "safescribe-device".
 */
(function () {
  "use strict";

  const C = window.SSCrypto;
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  const rand = (n) => crypto.getRandomValues(new Uint8Array(n));

  // ----- tiny IndexedDB key/value store ----------------------------------------
  function db() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open("safescribe-device", 1);
      req.onupgradeneeded = () => req.result.createObjectStore("bio");
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  async function idb(mode, fn) {
    const d = await db();
    return new Promise((resolve, reject) => {
      const tx = d.transaction("bio", mode);
      const req = fn(tx.objectStore("bio"));
      tx.oncomplete = () => { d.close(); resolve(req && req.result); };
      tx.onerror = () => { d.close(); reject(tx.error); };
    });
  }
  const getRec = (uid) => idb("readonly", (s) => s.get(uid)).catch(() => null);
  const putRec = (uid, rec) => idb("readwrite", (s) => s.put(rec, uid));
  const delRec = (uid) => idb("readwrite", (s) => s.delete(uid));

  async function available() {
    try {
      return !!(window.PublicKeyCredential && window.isSecureContext &&
        (await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable()));
    } catch (e) {
      return false;
    }
  }

  async function prfKey(secret) {
    const base = await crypto.subtle.importKey("raw", secret, "HKDF", false, ["deriveKey"]);
    return crypto.subtle.deriveKey(
      { name: "HKDF", hash: "SHA-256", salt: enc.encode("safescribe-bio-v1"), info: enc.encode("vault-password") },
      base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]
    );
  }

  function prfResult(cred) {
    const ext = cred.getClientExtensionResults ? cred.getClientExtensionResults() : {};
    return ext.prf && ext.prf.results && ext.prf.results.first ? ext.prf.results.first : null;
  }

  async function assert(rec, withPrf) {
    const opts = {
      challenge: rand(32),
      rpId: location.hostname,
      allowCredentials: [{ type: "public-key", id: C.fromB64(rec.credId) }],
      userVerification: "required",
      timeout: 60000
    };
    if (withPrf) opts.extensions = { prf: { eval: { first: C.fromB64(rec.salt) } } };
    return navigator.credentials.get({ publicKey: opts });
  }

  /** Sets up fingerprint unlock for this account on this device. Returns "prf" or "device". */
  async function enroll(uid, email, password) {
    const salt = rand(32);
    const cred = await navigator.credentials.create({
      publicKey: {
        rp: { name: "SafeScribe", id: location.hostname },
        user: { id: rand(16), name: email || "SafeScribe", displayName: "SafeScribe vault" },
        challenge: rand(32),
        pubKeyCredParams: [{ type: "public-key", alg: -7 }, { type: "public-key", alg: -257 }],
        authenticatorSelection: { authenticatorAttachment: "platform", userVerification: "required", residentKey: "preferred" },
        timeout: 60000,
        extensions: { prf: { eval: { first: salt } } }
      }
    });
    const rec = { v: 1, credId: C.toB64(cred.rawId), salt: C.toB64(salt), created: Date.now() };
    const ext = cred.getClientExtensionResults ? cred.getClientExtensionResults() : {};
    let secret = prfResult(cred);
    if (!secret && ext.prf && ext.prf.enabled !== false) {
      // Some authenticators only return PRF output when signing in, not at creation.
      try { secret = prfResult(await assert(rec, true)); } catch (e) { secret = null; }
    }
    let key;
    if (secret) {
      rec.mode = "prf";
      key = await prfKey(secret);
    } else {
      rec.mode = "device";
      key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
      rec.key = key; // non-extractable CryptoKey, stored as-is by IndexedDB
    }
    const iv = rand(12);
    rec.iv = C.toB64(iv);
    rec.ct = C.toB64(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, enc.encode(password)));
    await putRec(uid, rec);
    return rec.mode;
  }

  /** Asks for the fingerprint and returns the vault password. Throws if cancelled. */
  async function unlock(uid) {
    const rec = await getRec(uid);
    if (!rec) throw new Error("Fingerprint unlock isn't set up on this device.");
    const cred = await assert(rec, rec.mode === "prf");
    let key = rec.key;
    if (rec.mode === "prf") {
      const secret = prfResult(cred);
      if (!secret) throw new Error("Your fingerprint was checked, but the passkey didn't return its key.");
      key = await prfKey(secret);
    }
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: C.fromB64(rec.iv) }, key, C.fromB64(rec.ct));
    return dec.decode(plain);
  }

  window.SSBio = {
    available,
    has: async (uid) => !!(await getRec(uid)),
    mode: async (uid) => ((await getRec(uid)) || {}).mode || null,
    enroll,
    unlock,
    remove: (uid) => delRec(uid)
  };
})();
