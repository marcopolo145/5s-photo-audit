# 5S Photo Audit (Marcopolo)

Take 4 to 5 photos, answer two questions about the Master Legend and rack list, press Submit. The app scores 1S to 4S (total out of 4), lists the actions, and saves one row in the Google Sheet and the PDF in the 5S Folder.

```
Web page (Netlify and GitHub Pages)  ->  Google Apps Script (sign-in, teams, scoring, saving)  ->  Gemini (scoring)
                                                                                              ->  Google Sheet + Drive
```

- **Page:** `index.html`, `runtime.js` (sign-in and server calls), `account.js` (account window, My Team), `manual.js` (steps), `save.js` (document number, saving), `hints.js`, `config.js` (public settings).
- **Google script:** `apps-script/App.gs` (sign-in, teams, scoring), `apps-script/Code.gs` (Sheet and Drive). `Secret.gs` holds the keys and is never committed.
- **People:** the `Users` tab of the Sheet. Admin sees every team, a Team lead adds people to their own department, a Member only submits audits. Passwords are stored only as salted hashes in Script properties.
- **Update the script:** `clasp push -f`, then `clasp deploy -i <existing deployment id>` so the address never changes.
- `supabase/` is the old backend. It is no longer used.
