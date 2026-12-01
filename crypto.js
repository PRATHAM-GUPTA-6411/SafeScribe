/**
 * crypto.js — SafeScribe encryption (runs only in your browser)
 *
 * Release 1 moves from CryptoJS to the browser's built-in Web Crypto API:
 *   - Key:  PBKDF2-SHA256 (vault password + random per-vault salt, 310k rounds)
 *   - Data: AES-GCM 256 with a fresh random 12-byte IV for every write
 * AES-GCM also detects tampering: a changed ciphertext fails to decrypt.
 *
 * The derived key is a non-extractable CryptoKey held in memory only.
 * The vault password and the key are never stored or sent anywhere.
 *
 * CryptoJS is still shipped (vendor/crypto-js.js) but loaded lazily, only to
 * read notes written by the old version during the one-time migration.
 */
(function () {
  "use strict";

  const enc = new TextEncoder();
  const dec = new TextDecoder();
  const DEFAULT_ITERATIONS = 310000;
  const CHECK_TEXT = "safescribe-vault-ok";

  function toB64(bytes) {
    let s = "";
    const arr = new Uint8Array(bytes);
    for (let i = 0; i < arr.length; i += 0x8000) {
      s += String.fromCharCode.apply(null, arr.subarray(i, i + 0x8000));
    }
    return btoa(s);
  }

  function fromB64(b64) {
    const s = atob(b64);
    const out = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
    return out;
  }

  function randomBytes(n) {
    return crypto.getRandomValues(new Uint8Array(n));
  }

  async function deriveKey(password, saltB64, iterations) {
    const base = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveKey"]);
    return crypto.subtle.deriveKey(
      { name: "PBKDF2", salt: fromB64(saltB64), iterations, hash: "SHA-256" },
      base,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"]
    );
  }

  /** Encrypts any JSON-able value. Returns { iv, ct } (both base64). */
  async function encryptJSON(key, value) {
    const iv = randomBytes(12);
    const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, enc.encode(JSON.stringify(value)));
    return { iv: toB64(iv), ct: toB64(ct) };
  }

  /** Throws if the key is wrong or the data was modified. */
  async function decryptJSON(key, box) {
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromB64(box.iv) }, key, fromB64(box.ct));
    return JSON.parse(dec.decode(plain));
  }

  /** Encrypts raw bytes (images). Returns { iv, ct } (both base64). */
  async function encryptBytes(key, bytes) {
    const iv = randomBytes(12);
    const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, bytes);
    return { iv: toB64(iv), ct: toB64(ct) };
  }

  /** Returns a Uint8Array; throws if the key is wrong or the data was modified. */
  async function decryptBytes(key, box) {
    return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromB64(box.iv) }, key, fromB64(box.ct)));
  }

  /** Creates the public vault record (salt + an encrypted check value). */
  async function createVault(password) {
    const salt = toB64(randomBytes(16));
    const iterations = DEFAULT_ITERATIONS;
    const key = await deriveKey(password, salt, iterations);
    const check = await encryptJSON(key, CHECK_TEXT);
    return { key, record: { v: 2, salt, iterations, check } };
  }

  /** Returns the key if the password is right, otherwise null. */
  async function openVault(password, record) {
    const key = await deriveKey(password, record.salt, record.iterations || DEFAULT_ITERATIONS);
    try {
      const value = await decryptJSON(key, record.check);
      return value === CHECK_TEXT ? key : null;
    } catch (err) {
      return null;
    }
  }

  // ----- Legacy (Release 0) support ----------------------------------------

  let legacyLoad = null;
  function loadLegacyLib() {
    if (window.CryptoJS) return Promise.resolve();
    if (!legacyLoad) {
      legacyLoad = new Promise((resolve, reject) => {
        const s = document.createElement("script");
        s.src = "vendor/crypto-js.js";
        s.onload = resolve;
        s.onerror = () => reject(new Error("Could not load the migration helper. Check your connection."));
        document.head.appendChild(s);
      });
    }
    return legacyLoad;
  }

  /** Decrypts an old CryptoJS note. Returns { title, body } or null. */
  function legacyDecrypt(ciphertext, password) {
    try {
      const plain = window.CryptoJS.AES.decrypt(ciphertext, password).toString(window.CryptoJS.enc.Utf8);
      if (!plain) return null;
      const data = JSON.parse(plain);
      return {
        title: typeof data.title === "string" ? data.title : "",
        body: typeof data.body === "string" ? data.body : ""
      };
    } catch (err) {
      return null;
    }
  }

  window.SSCrypto = { createVault, openVault, encryptJSON, decryptJSON, encryptBytes, decryptBytes, toB64, fromB64, loadLegacyLib, legacyDecrypt };
})();
