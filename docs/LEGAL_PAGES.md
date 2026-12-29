# Legal pages and acceptance

Three public pages, served at `/terms`, `/privacy` and `/acceptable-use` (files in `public/legal/`, shared style `public/css/legal.css`, support email filled in by `public/js/legal.js` from `/api/support/contact`). They use no inline scripts because the server sends a strict Content-Security-Policy.

Decisions behind the text: provider is NEXHOST run by its owner as an individual; governing law is left general ("where the operator is based"); no refunds once a server is delivered except for NEXHOST's own faults; serious abuse stops a server immediately, smaller breaches get a warning and 24 hours; unpaid servers get 1 day of grace, then 7 days before deletion (matches `server-lifecycle.service.js`); free tier 2 servers / 1 running / 0.25 vCPU / 256 MB / 1 GB.

Acceptance: `POST /api/auth/register` requires `acceptTerms: true` (otherwise 400 `TERMS_NOT_ACCEPTED`). `users.terms_accepted_at` and `users.terms_version` record it. Google/GitHub sign-in shows a notice and records acceptance when it creates the account.

**When you change the text** in a way that matters, bump the date and version in the pages and in `terms_version` (auth and OAuth controllers), and tell users.

**Before launch:** have a lawyer in your country read these pages. They are a sensible starting point, not legal advice. Check especially the liability limit, the refund wording, and the privacy rules that apply where your customers live. Also check the claims against reality at launch (for example, what your email and hosting providers see).

**Enforcement tools that exist today:** administrators can suspend and release accounts (support controller). There is no automatic abuse detection and no built-in warning workflow; warnings are sent by email or support reply.
