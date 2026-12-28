# Rules for AI agents in this repo (Staylo + StayLock)

Owner: Ramil (builds from his phone). Replies short and simple.

## Where things are
- staylo/index.html: Staylo PMS, ONE big file (about 1.1 MB). Never read it whole: grep for the function you need, edit only that part.
- staylo/short.html (short stay QR site), staylo/book.html (booking engine), staylo/site.html (website).
- staylock/admin.html, staylock/guest.html, staylock/doors-setup.html: StayLock.
- Edge Functions and SQL are NOT here: they are in the private repo 8hostel-marketing, folder staylo-server/ (staylo/fn/*.js and staylock/*.sql). Ramil pastes them in Supabase by hand. Never add them to this public repo.
- Database: Supabase project "staylo". Security is RLS with my_org().

## Never
- Never put keys, tokens or passwords in any file. Lock and SMS secrets live only in Supabase Edge Function secrets.
- Never show the word "TTLock" on any screen (white-label as StayLock).
- Never delete data or push to main without Ramil saying yes.

## How to code (lazy senior dev, from ponytail)
- The best code is the code never written. Smallest change that fully works.
- Reuse what is already in the file (helpers like esc, toast, lkSync, S.sb). No new libraries.
- Finish every place the change must reach. Never cut validation, security or error handling.
- After a change in a .html file, check the script still parses: node --check on the extracted script.
- End with one line: what you did not check.
