# X Unfollow Tracker

A Chrome extension (Manifest V3) that tells you who unfollowed you on X. It uses the browser you are already signed in with. It does not use an API key, it does not ask for a password, and it does not post or click anything on X.

Version 1.3.0 changes how a check decides that someone unfollowed you. It was marking people who had not unfollowed, and the number it showed did not match the follower count on your profile.

## Update (if you already installed it)

1. Replace this folder with the new code, or pull the latest version so the files on disk are the new ones.
2. Open Chrome and go to `chrome://extensions`.
3. Turn on **Developer mode** (the switch at the top right of that page).
4. Find **X Unfollow Tracker**.
5. Click **Reload**.

If Reload is missing, click **Load unpacked** and choose this folder.

6. Open the extension and click **Check now**.

The first full check after this update saves a new baseline and does **not** mark a pile of people as unfollows. That is on purpose. Your old unfollow log is kept. The old saved list was a set of @handles; the new one uses X's permanent account IDs, so a renamed handle is a rename, not an unfollow.

A check can also start on its own about a minute after you reload the extension. That first automatic check is also only a new baseline.

## First-time install

1. Open `background.js` and set `HANDLE` to your X username, without the `@`. Example: `const HANDLE = 'your_handle';`
2. Open `chrome://extensions` and turn on **Developer mode**.
3. Click **Load unpacked** and choose this folder.
4. Pin the extension. Stay signed in to x.com in this Chrome profile.
5. Open the popup and click **Check now**. The first check only saves a baseline.

## What a check does

- About every 8 hours, and whenever you click **Check now**, it opens your profile and then your followers page in a window.
- It reads the exact follower count from X's own profile response (the number on your profile). If that response is missing, it reads the Followers link on the profile.
- It reads the followers the page loads (the same list you would see scrolling). Accounts are stored by X's numeric user id (`rest_id`), with the current @handle and display name.
- If those responses cannot be read, it falls back to reading names off the screen. That fallback is less reliable, so it will not report an unfollow unless a separate profile check says the person does not follow you.
- It closes the window when the check is done.

## When someone is marked as an unfollow

Someone is marked only when a **finished** check no longer contains their account id, and one of these is also true:

- A relationship check, using the session you are already signed in with, says they do not follow you. The check looks up at most 12 accounts, with a short pause between each, and stops if X rate-limits it.
- Or they were missing from two finished checks, the profile count dropped by at least that many people, and the relationship check could not be completed after two tries.

These are **not** unfollows:

- The account is suspended, deactivated, deleted, or protected/hidden. Those are listed under **Not counted as unfollows**.
- The account was missing from only one check. It stays under **Waiting for confirmation**.
- The account still follows you, but X left them out of the list. They are labeled that way, and a later check can look again.
- The @handle changed. That is listed under **Renames**.

An unfinished check is not compared at all. That includes a rate limit, an error from X, a list that stopped early, or a list far shorter than your profile count. Nobody is marked as unfollowing on that run. The extension retries once after 30 minutes, then waits for the next scheduled check.

## Why the two counts differ

The popup shows both numbers:

- **Profile followers** is the count on your X profile.
- **Collected from the list** is how many accounts the followers list returned.

X's profile count includes accounts the followers list does not show (suspended, deactivated, or restricted). The extension does not treat that difference as unfollows.

## Export and reset

- **Export CSV** downloads `x-unfollows.csv` (times in UTC). The popup shows local time.
- **Reset baseline** clears the saved list. The unfollow log stays. The next check starts over and does not report unfollows.
- **Clear unfollow log** deletes recorded unfollows.

A desktop notification is sent only for confirmed unfollows.

## Limits

- Chrome has to be running. If the computer was asleep, a missed check runs the next time Chrome starts.
- A check opens a visible window for a while. Long follower lists take a while, because the page has to load them.
- X can change its page or its responses. If a check cannot read the list, it says so and does not invent unfollows.
- Very large gaps (the list is under about a quarter of the profile count, or scrolling stops under about 90% when the list never sent a clear "end") are treated as an unfinished check.
- Use it for your own account, and follow X's terms.

## Tests

The comparison rules live in `lib/logic.js` and do not need Chrome:

```bash
node --test tests/
```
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
