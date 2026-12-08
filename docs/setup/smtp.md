# SMTP for the contact form

Status: waiting on Josh (questionnaire Q15). The contact form (`POST /v1/public/contact`, plan [contact-form](../plans/contact-form.md))
sends each message to `atc@playairplanegames.com` over SMTP, from Josh's account.

## What Josh supplies (Q15)

- the SMTP host;
- the port;
- the security mode: `starttls` or `tls`;
- the user (the sending account's login);
- the password;
- the From address.

## Where the password goes

Never in the repo, and not in a committed `.env`. Save it in a file outside the repo, or in the git-ignored `secrets/` folder of
`Backend/` (not allowed in production; the rule is in the README configuration table). Point `SMTP_PASSWORD_FILE` at that file. In `.env`
use forward slashes in the path. The server reads it with `readKeyFile`, and the password is never logged.

The other settings go in the same place: `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURITY`, `SMTP_USER` and `SMTP_FROM`, with `CONTACT_TO` set only if it
changes from the default. The README lists them all.

## TLS

- `starttls` (the default) uses port 587 and requires the upgrade (`requireTLS`) in every environment, local included: a server that
  does not offer STARTTLS is refused, never used in plain text.
- `tls` is implicit TLS, usually port 465. Set `SMTP_PORT` to match the mode.

## Messages that gave up

After 6 attempts a row stops being retried (the worker does not log this yet). Find them with:

```sql
SELECT id, created_at, attempts, last_error FROM contact_messages WHERE status <> 'sent' AND attempts >= 6;
```

## Until SMTP is set

- Every message is still stored in Postgres, with status `pending`. The visitor gets 202 `queued`.
- Once the server starts with all required SMTP settings, the worker sends the pending rows.
- Hosted dev and the live site stay `pending` until then.
- Production with SMTP set also needs `TRUST_PROXY` (the server refuses to start without it).

## Sign-off

Setting these values on the hosted dev or the live server is a hosted change. It does not happen without the user's sign-off.
