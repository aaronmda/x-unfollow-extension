# x-unfollow-extension

A Chrome (Manifest V3) extension that tells you who unfollowed you on X. It reads your followers page in your own signed-in Chrome. No API, no tokens, no login automation. It is read-only: it only scrolls and reads, and never clicks anything on X.

> Built with Grok.

## Install
1. Open `background.js` and set `HANDLE` to your X handle (no `@`), e.g. `const HANDLE = 'your_handle';`.
2. Open `chrome://extensions` and turn on **Developer mode**.
3. Click **Load unpacked** and pick this folder.
4. Pin the extension and make sure you are signed in to x.com in this Chrome profile.
5. Open the popup and click **Check now** to take the first snapshot (no unfollows are reported on the first run).

## How it works
- Every 8 hours (and on **Check now**) it opens `x.com/<handle>/followers` in a background tab, scrolls slowly, records name + handle, then compares against the previous snapshot.
- Potential unfollows (handles missing from the new snapshot) are **verified** by loading each candidate's profile and checking whether they still follow you or the account is gone. Only confirmed real unfollows are logged.
- If fewer than ~97% of the header count is collected, the run is treated as incomplete, nothing is logged, and it retries once in 30 minutes.
- Desktop notification on confirmed unfollows. **Export CSV** saves `x-unfollows.csv`.

## Limitations
- Chrome must be running (and the computer awake) for checks to happen; missed alarms run when Chrome next starts.
- Relies on X's page layout. X changes can break scraping or verification.
- Verification adds a little time (a few seconds per candidate) but eliminates false positives from incomplete harvests, suspended accounts, or handle changes.
- A background tab briefly appears in your tab strip during a check.
- Use it for your own account and respect X's terms of service.

## License
MIT
