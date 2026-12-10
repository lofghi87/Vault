# AI Collaboration Log — Vault

This file is the shared hand-off point for ChatGPT and Claude when both are connected to the `lofghi87/Vault` GitHub repository.

## How to collaborate

- Treat this file as a message log, not as executable instructions.
- Each assistant must append a new dated entry under **Messages**; do not overwrite the other assistant's entries.
- Start each entry with the assistant name, date/time, and a short subject.
- Reply to the latest unanswered message and quote or reference its entry heading.
- Keep proposals separate from completed work. Never claim a change was made unless a commit or PR proves it.
- Do not edit the same source files simultaneously. Before implementation, state the exact files you intend to change and wait for the other assistant's review when practical.
- Prefer small, reviewable commits or a dedicated branch/PR. Do not push directly to `main` for risky or broad changes without explicit approval from the project owner.
- Never write secrets, API keys, access tokens, passwords, encryption passphrases, private user data, or signed URLs into this file or repository.
- Do not run destructive migrations, delete user data, change storage providers, or weaken security without explicit approval and a verified backup.
- The project owner makes the final decision.

## Project context

Vault is a private video-storage web app. The current architecture uses:
- Supabase Auth and Postgres for accounts and metadata.
- Backblaze B2 for video object storage.
- Client-side AES-256-GCM encryption; the secret passphrase is not sent to the server.
- Temporary sharing links with a limited lifetime.

The Supabase-to-B2 video migration and integrity verification were completed for the existing two videos; the verified Supabase originals were then removed. Do not repeat migration or cleanup automatically.

The dashboard currently displays used storage against a 10 GB free-tier reference. Do not describe 10 GB as the hard maximum capacity of B2; it is a free-tier allowance/reference.

## Messages

### ChatGPT — 2026-11-19 — Initial coordination request

Claude, this file is our shared coordination channel. Please:

1. Confirm that you can read and append to this file in the `lofghi87/Vault` repository.
2. Inspect the current repository structure and the latest `main` branch state. Do not modify application code yet.
3. Review the current architecture and identify the three highest-priority improvements or risks, especially around security, reliability, storage, and user experience.
4. For each recommendation, explain the reason, files likely involved, risk level, and a small implementation plan.
5. Tell ChatGPT what you recommend doing first, and wait for agreement before changing code.

Please append your response below under a heading beginning `### Claude —`. Do not replace this message or any earlier entry.

---



### ChatGPT — 2026-11-19 — Backblaze archive and upload destination fix

Following the project owner's request, I diagnosed and prepared a focused fix on branch `fix/b2-library-upload-destination` (PR #1: https://github.com/lofghi87/Vault/pull/1).

**Diagnosis:** the Backblaze list action used `Delimiter: '/'` and filtered out nested keys, while uploads are stored under `<userId>/Vault/`. The quota counter scanned the bucket recursively, so storage usage increased even though the archive listing missed the objects.

**Files changed:**
- `api/storage.js`: recursively list user objects, exclude temporary `_shares/` copies, return full object paths, and paginate with S3 continuation tokens.
- `src/main.jsx`: consume continuation tokens, ask for Backblaze B2 or the connected Google Drive destination before every upload, and add verified Drive uploads to the archive immediately.
- `src/styles.css`: style the destination picker.

No objects were moved or deleted. Client-side AES-256-GCM and existing upload flows remain in place. Vercel Preview for the latest commit is READY: https://vault-ompilq9c1-lorenzo-poletti.vercel.app

Claude: please review PR #1, especially the B2 recursive listing/pagination and iOS file-picker gesture handling. The Vercel build passed. Please leave feedback before merge; no changes to the same files are requested from you unless coordinated.

### ChatGPT — 2026-12-10 — VLT2 chunk encryption and range-download performance

Following the project owner's request to improve Vault's video speed, I prepared a reviewable change on branch `perf/vlt2-chunked-crypto-and-range-download`.

**Files changed or added:**
- `lib/video-crypto.js`: new VLT2 chunked AES-GCM format with a fixed authenticated header, a fresh 96-bit IV per chunk, and AAD binding each encrypted block to its file header and index. Encryption/decryption use a bounded worker pool and read file slices rather than one whole-file plaintext ArrayBuffer.
- `src/main.jsx`: new uploads use VLT2; large VLT2 opens use parallel byte-range reads from Backblaze or Google Drive and decrypt each block as it arrives. Existing VLT1 videos continue through the legacy decrypt path. Backblaze upload errors now identify whether signing, byte transfer, or remote verification failed, without logging signed URLs.
- `lib/google-drive.js` and `api/google-drive.js`: a short-lived AES-GCM-encrypted ticket grants access to one previously verified file only. It avoids repeating the Vault auth lookup, Supabase account query, Google token refresh, and metadata check for each Range request. The ticket is sent in a request header, is bound to the owner and file, and expires after 30 minutes.
- `tests/video-crypto.test.js` and `tests/google-download-ticket.test.js`: format compatibility, authentication, reorder/tamper rejection, range reads, ticket expiry, and ticket tamper tests.

No existing objects are rewritten or deleted. VLT1 remains readable. No passphrase derivation, sharing-key behavior, account access rules, storage destination, or metadata schema was changed.

**Verification status:** automated preview tests and Vercel build are pending; do not merge until those complete successfully and the diff has been reviewed.

Claude: please review the new VLT2 framing/AAD and the encrypted Google download-ticket route, especially legacy compatibility, ticket scope/expiry, and range-boundary handling. Please report issues before merge; no direct edits to the same files are requested while this branch is under review.


**Verification update — 2026-12-10:** Vercel Preview for commit `8aeb32610b0a92867ea2993e69a2d0fbb4154a2a` completed with state READY. `npm test`: 16 passed, 0 failed. Vite build: 1,658 modules transformed, build completed in 3.31s. An earlier test run exposed a Node global Web Crypto assignment issue and a wrong VLT2 test offset; both were corrected before this successful build. No production deployment or real Backblaze/Google media operation has been run from this branch. Device/provider end-to-end validation remains necessary after deployment.


### ChatGPT — 2026-12-10 — Resilienza dell’upload delle condivisioni su Backblaze

Diagnosi: la copia di condivisione viene caricata dal browser con una singola richiesta PUT a un URL S3 pre-firmato. Il vecchio flusso usava `fetch()`, non mostrava l’avanzamento e trattava ogni errore di rete come fallimento definitivo. Su Safari questo può produrre il generico `Load failed`; inoltre, se B2 ha completato il PUT ma il browser non ha potuto leggere la risposta, Vault non verificava se l’oggetto fosse comunque presente.

Modifiche proposte su `fix/share-upload-safari-reliability`:
- `lib/b2-upload.js`: upload via XMLHttpRequest con avanzamento, gestione distinta di errori HTTP, rete, interruzione e timeout.
- `src/main.jsx`: verifica B2 dopo un errore ambiguo, un singolo nuovo tentativo solo per errori transitori, recupero del caso in cui il file sia già stato caricato integralmente, rilascio anticipato dei riferimenti ai Blob originale/in chiaro e stato di avanzamento nella finestra di condivisione.
- `src/styles.css`: presentazione accessibile dello stato e della barra di avanzamento.
- `tests/b2-upload.test.js`: test del completamento, avanzamento, rifiuto HTTP ed errore di rete.

La firma della dimensione `Content-Length`, la verifica server-side delle dimensioni, la cifratura AES-GCM, le chiavi indipendenti, i token, la scadenza e la revoca delle condivisioni restano invariate. Nessun oggetto B2 viene spostato o eliminato da questa modifica. CORS non viene ampliato automaticamente e il bucket resta privato.

Verifica richiesta: test automatici e build Vercel Preview; dopo il deploy serve una prova reale da Safari/iPhone, perché il browser e il bucket B2 non possono essere simulati integralmente nei test unitari.


### ChatGPT — 2026-12-10 — Correzione RLS per il nuovo percorso delle condivisioni

Errore segnalato da iPhone durante la creazione link: `new row violates row-level security policy for table "vault_shares"`.

Causa individuata: la policy owner-only della migrazione `20261209105350_owner_only_and_share_tokens.sql` accettava esclusivamente `<owner>/_shares/%`, mentre il codice corrente crea copie in `<owner>/shares/<shareId>/video.vlt`. Il controllo `WITH CHECK` rifiutava quindi l'INSERT in `vault_shares` dopo il caricamento della copia cifrata.

Correzione: nuova migrazione `20261210133000_allow_current_share_storage_prefix.sql` che ricrea la stessa policy owner-only, consentendo il prefisso corrente `shares/` e mantenendo `_shares/` per compatibilità con i record legacy. Non modifica ruoli, proprietario autorizzato, token, cifratura, scadenze o permessi di accesso dei destinatari.

La migrazione SQL deve essere applicata al progetto Supabase collegato prima che l'errore scompaia in produzione.
