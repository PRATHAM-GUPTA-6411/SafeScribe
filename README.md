# SafeScribe

Private notes that are encrypted **in your browser** before they are saved. Write on your phone, continue on your PC. Firebase only ever stores ciphertext, so the app's host (or anyone with database access) cannot read your notes.

Live app: `https://pratham-gupta-6411.github.io/SafeScribe/`

## Features

- **Rich notes**: text, headings, bullet/numbered lists with sub-lists, checklists, **images** and **drawings** (Editor.js; press `/` or `+`)
- **Images**: pick, paste or drag in a photo. It is resized in your browser (max 1600 px, under 450 KB), encrypted, and stored separately — no paid Firebase Storage needed
- **Drawings**: a sketch pad with colours, pen sizes, eraser and undo; saved as strokes, so it stays sharp and follows the light/dark theme
- **Share & export** (⋯ menu on a note): share through your phone's share sheet, export as PDF, Markdown or text, duplicate
- **Templates**: to-do list, daily plan, meeting notes, project, study notes, plus your own ("Save as template")
- **Share into SafeScribe** (Android, installed app): share text or a link from any app → pick SafeScribe → it lands in Inbox
- **Shapes**: line, arrow, rectangle, ellipse and triangle tools — or draw roughly with the pen and **hold still at the end** to snap it into a perfect line, circle, ellipse, rectangle or triangle
- **Organise many notes at once**: the select button (or long-press / right-click a note) → pick notes → Move to group, Pin or Trash. On a PC you can also drag notes onto a group in the sidebar
- **Fingerprint unlock** (per device): after unlocking with your password, SafeScribe offers to use your fingerprint / face / screen lock next time. Your password is kept only on that device, encrypted with a key that your passkey releases after the fingerprint check (WebAuthn PRF; supported by Google Password Manager passkeys on Android). Turn it off any time from the fingerprint button in the menu
- **Organise**: Inbox, Pinned, coloured groups with emoji (Projects, Studies…), tags, 30-day Trash
- **Find**: instant search across titles, text and tags with highlights (`Ctrl K`)
- **Views**: list or grid, dark or light theme
- **Phone-friendly**: bottom bar with a quick + button, slide-out menu, installable as an app
- **Sync**: live updates across devices, with a warning if the same note was edited on two devices at once
- **Offline**: open and write without internet; changes sync when you're back online
- **Safety**: auto-lock after 15 minutes idle, backup download (Markdown or JSON) and JSON import

Shortcuts (PC): `Alt N` new note · `Ctrl K` search · `Ctrl S` save now · `Ctrl P` export as PDF · `Esc` close search

## One-time setup after upgrading to Release 1

1. **Firestore rules** — Firebase Console → Firestore Database → **Rules** → replace everything with the contents of [`firestore.rules`](firestore.rules) → **Publish**. (The new rules still allow the old data, so do this *before* merging.)
2. Open the app and enter your vault password once. Your notes are upgraded to the new encryption. The old copies in `users/{uid}/notes` are left untouched as a backup.

## How encryption works

| Step | What happens |
|---|---|
| Unlock | Your vault password + a random per-account salt → **PBKDF2-SHA256 (310,000 rounds)** → an AES key that stays in memory only |
| Save | Each note (title, content, group, tags…) → JSON → **AES-256-GCM** with a fresh random IV → Firestore |
| Lock | The key is dropped from memory |

The password is never stored or sent anywhere. There is **no recovery**: if you forget it, "Forgot vault password?" can only wipe the vault and start fresh.

### Firestore data shape

```
users/{uid}/meta/vault         { v, salt, iterations, check:{iv,ct}, migrated }   salt is not secret
users/{uid}/meta/settings      { iv, ct }                                         encrypted groups
users/{uid}/notes_v2/{noteId}  { iv, ct, rev, device, updatedAt }                 encrypted note
users/{uid}/attachments/{id}   { iv, ct, noteId, type, size, createdAt }          encrypted image bytes
users/{uid}/notes/{noteId}     { ciphertext, ... }                                old version (backup)
```

What the database can see: how many notes and images you have, which note an image belongs to (by random id), when they changed and roughly how big they are. Not titles, text, groups, tags, drawings or image contents.

## Run locally

```bash
python -m http.server 8080
# open http://localhost:8080
```

`localhost` must be in Firebase → Authentication → Settings → Authorized domains (it is by default).

## Files

| File | Role |
|---|---|
| `index.html`, `style.css` | Layout and themes |
| `app.js` | UI, notes, groups, search, sync, backup |
| `crypto.js` | Web Crypto encryption (and reading old CryptoJS notes once) |
| `blocks.js` | Note content helpers (text ↔ blocks, Markdown/text/PDF export) |
| `tools.js` | Editor blocks for images and drawings |
| `drawing.js` | The sketch pad, shape tools, snap-to-shape and drawing → SVG |
| `bio.js` | Fingerprint unlock (passkey + PRF, kept on the device only) |
| `firebase.js` | Firebase config, sign-in and Firestore reads/writes |
| `service-worker.js`, `manifest.json` | Offline support and install as an app |
| `vendor/` | Editor.js and CryptoJS, copied in so no build step is needed (see `vendor/LICENSES.md`) |
