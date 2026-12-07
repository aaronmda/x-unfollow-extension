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
- Every 8 hours (and on **Check now**) it opens `x.com/<handle>/followers` in a background tab, scrolls slowly (1 to 2 s per scroll, stops after 6 scrolls with no new names), records name + handle, then closes the tab.
- It compares against the previous snapshot. Missing handles are logged with the window between the last check that saw them and the first check that didn't.
- If fewer than 90% of the previous count is collected, the run is treated as incomplete, nothing is logged, and it retries once in 30 minutes.
- Desktop notification on unfollows. **Export CSV** saves `x-unfollows.csv` (UTC ISO times; the popup shows local time).

## Limitations
- Chrome must be running (and the computer awake) for checks to happen; missed alarms run when Chrome next starts.
- Relies on X's page layout (`data-testid="UserCell"`). X changes can break it, and you would see "No follower cells found".
- X's followers list may not show every follower (suspended or restricted accounts, or capped long lists), which can cause false "unfollows". A renamed handle also shows as an unfollow.
- A background tab briefly appears in your tab strip during a check.
- Use it for your own account and respect X's terms of service.

## License
MIT
