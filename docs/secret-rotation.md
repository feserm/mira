# Rotating `BETTER_AUTH_SECRET` (S2.3)

Written for: an operator who has to replace the better-auth secret (suspected leak, a person with access leaving, or a
planned rotation) and has not read the code.

**Status: written from the code and better-auth's source; never run on staging or anywhere else.** Do the dry run on
staging first and correct this page with what you see. The behaviour claims below that are covered by automated tests
are marked (tested); the rest is reasoning.

## What the secret does, and so what breaks

`BETTER_AUTH_SECRET` (Secret `mira-auth`, key `BETTER_AUTH_SECRET`, read by the web app **and** the worker) is used for:

1. **Encrypting the OAuth tokens** in the `account` table (`access_token`, `refresh_token`): the key is derived from it.
   After a rotation the stored tokens cannot be decrypted. (tested: `token-encryption.test.ts`, "cannot read tokens stored
   under another BETTER_AUTH_SECRET".) The `id_token` column is not encrypted.
2. **Signing the session cookie.** After a rotation every existing session is invalid: everybody is signed out.
3. Signing short-lived OAuth state during login (only matters for a login in flight).

Consequences, all temporary and fixed by signing in again:

- **Every user is signed out** and must log in through PLANTdataHUB again. Logging in stores fresh tokens, encrypted with
  the new secret, over the old unreadable ones.
- **BrAPI clients lose access** (BrAPI is cookie-only until S2.4): they must sign in again too.
- **ETL jobs** queued or retried by a user who has not signed in again fail, once and without retries, with
  "PLANTdataHUB access could not be refreshed ... Sign in again and retry." The user signs in and clicks import again.
  A job that is running at the moment of the switch can fail the same way.
- Nothing else is lost: ARC data, jobs and users are untouched. The OIDC client secret (`OIDC_CLIENT_SECRET`) is a
  separate credential and does not change; rotating that is described in [infrastructure.md](infrastructure.md).

Web and worker **must hold the same secret**: a worker with the old secret cannot read tokens the new web app stored, and the
reverse. That is why the steps below stop the worker first.

## Steps

`ORIGIN` and namespace `mira` as in [oidc-setup.md](oidc-setup.md). `PG` is
`kubectl -n mira exec "$PRIMARY" -c postgres -- psql -d mira -At -c`.

1. [ ] **Announce** a short window in which everybody must sign in again. Pick a quiet time.
2. [ ] **Check for running imports:** `$PG "select state, count(*) from etl_job where state in ('queued','running') group by 1"`.
       Expected: nothing, or wait until it is. (A queued job will fail and be retried by hand.)
3. [ ] **Stop the worker:** `kubectl -n mira scale deploy/mira-worker --replicas=0`. Note its normal replica count
       (`worker.replicas` in your values) for step 7.
4. [ ] **Generate and store the new secret** (at least 32 characters, high entropy; it is never printed):
       `kubectl -n mira create secret generic mira-auth --from-literal=BETTER_AUTH_SECRET="$(openssl rand -base64 48)" --dry-run=client -o yaml | kubectl -n mira apply -f -`.
       Expected: `secret/mira-auth configured`. Keep the old value somewhere safe until step 8 (a rollback needs it).
5. [ ] **Restart the web app:** `kubectl -n mira rollout restart deploy/mira && kubectl -n mira rollout status deploy/mira`.
       Expected: rolled out; `kubectl -n mira logs deploy/mira | head` shows `Listening on` and no
       `Invalid server configuration`. (A Secret change alone does not restart pods: `envFrom` and `secretKeyRef` are read at start.)
6. [ ] **Clear the unreadable tokens** (optional but tidy; it makes the old state explicit instead of "undecryptable"):
       `$PG "update account set access_token = null, refresh_token = null, id_token = null"`. Expected: `UPDATE <n>`.
       Sessions need no cleanup: their cookies no longer verify; `$PG "delete from session"` removes the dead rows.
7. [ ] **Start the worker again:** `kubectl -n mira scale deploy/mira-worker --replicas=<normal count>`, then
       `kubectl -n mira logs deploy/mira-worker`. Expected: `etl: worker ... started`.
8. [ ] **Verify** with a test user: you are signed out; log in; open `ORIGIN/arcs` (list loads); import an ARC
       (succeeds); `$PG "select left(access_token, 4), length(access_token) > 60 from account order by updated_at desc limit 1"`
       shows a ciphertext, not a token starting `glpat-` or similar. Then tell everyone the window is over.
9. [ ] **Destroy the old secret** wherever you kept it.

**Rollback** (the new secret turned out wrong): put the old value back in `mira-auth`, restart web and worker. Tokens
that nobody has replaced since are readable again; users who already signed in under the new secret must sign in once more.

## Not tested

This procedure has not been run on staging. In particular: that `kubectl rollout restart` of the web app and the worker
scale-down behave as described with your Helm release (a later `helm upgrade` resets `replicas` to the values file), that
the OIDC login after a rotation works against a real PLANTdataHUB, and how long users see errors in the window. better-auth
also has a versioned `BETTER_AUTH_SECRETS` option that would let old and new secrets coexist and avoid signing everyone out;
MIRA does not use it (it passes one secret explicitly), and wiring it would need its own change and test.

# Rotating `WRITE_CREDENTIAL_KEY` (write-back, W4)

Written for: an operator who has to replace the key that encrypts the ARC write credentials. **Status: written from the
code; never run on staging.** Correct this section after the first dry run.

## What the key does, and so what breaks

`WRITE_CREDENTIAL_KEY` (Secret named in `secrets.writeCredentialKey`, read by the web pods and the worker, and only when
`writeBack.enabled`; the worker re-imports an ARC after a write with its write credential, W9) encrypts one thing: the GitLab service-account token each ARC Maintainer stores on the ARC page
(`arc_write_credential.secret_encrypted`). It is deliberately **not** `BETTER_AUTH_SECRET`, so rotating either one
leaves the other alone: rotating `BETTER_AUTH_SECRET` signs everyone out but keeps write-back working, and rotating this
key signs nobody out.

There is no re-encrypt step. After a rotation:

- **Every stored write credential is unreadable.** The ARC page says "The stored token can no longer be read: the server
  key that protects it was changed" (tested: `write-credential.test.ts`), and writes into that ARC are refused before any
  commit is attempted, until a Maintainer of the ARC stores the token again. The token itself is still valid on
  PLANTdataHUB; nobody has to create a new one unless the key was rotated because tokens may have leaked.
- Nothing else changes: sessions, API tokens, imports and BrAPI reads are untouched.

**If the key may have leaked together with a database dump, the tokens have leaked too.** Then rotating the key is not
enough: every ARC owner must also revoke the service account's token on PLANTdataHUB and store a new one. List the
affected ARCs and their bots first (step 2).

## Steps

`PG` as above.

1. [ ] **Announce** to the Maintainers of ARCs with write-back that they must store their token again (and, after a
       leak, create a new one first).
2. [ ] **List who is affected:**
       `$PG "select arc_id, bot_username, expires_at from arc_write_credential where removed_at is null order by arc_id"`.
       Keep the list for step 6.
3. [ ] **Generate and store the new key** (at least 32 characters, not the value of `BETTER_AUTH_SECRET`; it is never
       printed):
       `kubectl -n mira create secret generic mira-write-credential --from-literal=WRITE_CREDENTIAL_KEY="$(openssl rand -base64 48)" --dry-run=client -o yaml | kubectl -n mira apply -f -`.
4. [ ] **Restart the web app and the worker:** `kubectl -n mira rollout restart deploy/mira deploy/mira-worker && kubectl -n mira rollout status deploy/mira && kubectl -n mira rollout status deploy/mira-worker`.
       Expected: no `Invalid server configuration` in `kubectl -n mira logs deploy/mira | head` or
       `kubectl -n mira logs deploy/mira-worker | head`. Until a Maintainer stores the token again, a re-import after a
       write falls back to the writing user's PLANTdataHUB login.
5. [ ] **Optional, tidy:** clear the unreadable ciphertexts so the rows say what happened:
       `$PG "update arc_write_credential set removed_at = now(), secret_encrypted = null, last_error = 'key rotated' where removed_at is null"`.
       The ARC pages then show "No write credential is stored" instead of the key message.
6. [ ] **Verify** on one ARC from the list: a Maintainer stores the token on the ARC page, the panel says "Ready", and
       `$PG "select left(secret_encrypted, 8) from arc_write_credential where removed_at is null and arc_id = <id>"` is
       ciphertext, not a token starting `glpat-`.
7. [ ] **Destroy the old key** wherever you kept it.

**Rollback:** put the old key back and restart the web app. Credentials stored again under the new key in between become
unreadable and must be stored once more; skip step 5 if a rollback is likely.

Switching write-back off (`writeBack.enabled: false`) keeps the rows; switching it on again with the same key makes them
usable again.
