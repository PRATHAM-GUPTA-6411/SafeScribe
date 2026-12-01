# SafeScribe

Private notes that are encrypted **in your browser** before they are saved. Write on your phone, continue on your PC. Firebase only ever stores ciphertext, so the app's host (or anyone with database access) cannot read your notes.

Live app: `https://pratham-gupta-6411.github.io/SafeScribe/`

## Features (Release 1)

- **Rich notes**: text, headings, bullet/numbered lists with sub-lists, checklists (Editor.js; press `/` or `+`)
- **Organise**: Inbox, Pinned, coloured groups with emoji (Projects, Studies…), tags, 30-day Trash
- **Find**: instant search across titles, text and tags with highlights (`Ctrl K`)
- **Views**: list or grid, dark or light theme
- **Phone-friendly**: bottom bar with a quick + button, slide-out menu, installable as an app
- **Sync**: live updates across devices, with a warning if the same note was edited on two devices at once
- **Offline**: open and write without internet; changes sync when you're back online
- **Safety**: auto-lock after 15 minutes idle, backup download (Markdown or JSON) and JSON import

Shortcuts (PC): `Alt N` new note · `Ctrl K` search · `Ctrl S` save now · `Esc` close search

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
users/{uid}/notes/{noteId}     { ciphertext, ... }                                old version (backup)
```

What the database can see: how many notes you have, when they changed and roughly how big they are. Not titles, text, groups or tags.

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
| `blocks.js` | Note content helpers (text ↔ blocks, Markdown export) |
| `firebase.js` | Firebase config, sign-in and Firestore reads/writes |
| `service-worker.js`, `manifest.json` | Offline support and install as an app |
| `vendor/` | Editor.js and CryptoJS, copied in so no build step is needed (see `vendor/LICENSES.md`) |

## Coming in Release 2

Images, drawings, sharing text from other Android apps into SafeScribe, per-note export (PDF, Markdown, text) and sharing, note templates.
