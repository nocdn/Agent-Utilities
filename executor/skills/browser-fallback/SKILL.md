---
name: browser-fallback
description: "When a website blocks your own built-in browser, finish the task with Agent Utilities' browser_* tools, which drive a real Chrome on the user's MacBook Air at their home."
---

# Browser fallback: the user's Chrome at home

Use your own built-in browser for web tasks first. Switch to Agent Utilities' `browser_*` tools when a site blocks it, for example:

- a bot check, CAPTCHA or "verify you are human" page you can't get past
- "Access denied", HTTP 403 or 429, a rate limit or a region block
- a page that only works for a real, signed-in person

The `browser_*` tools drive a real Google Chrome on the user's MacBook Air in their home, on a home internet connection with a normal browser, so sites treat it like the user browsing.

## How

1. `browser_status`: check that Chrome is connected. If it isn't, `list_devices` shows what the user has to do (`features.browser.next_step`); tell them and stop.
2. `browser_navigate` with a `url` and no `tab` opens a background tab and returns its `tab`. Pass that `tab` to every other call.
3. `browser_snapshot` reads the page and gives refs such as `e12`. Act with `browser_click`, `browser_fill`, `browser_type`, `browser_press` or `browser_select`, then take a fresh snapshot to check it worked.
4. For many steps in one call, `browser_execute` runs a Playwright-style script.
5. `browser_screenshot` returns the page as an image. `browser_file` returns files a tool saved or the browser downloaded (small images inline, other files as a download link).
6. For sign-ins, 2FA, and any payment that needs the user, call `browser_handoff` with the `tab` and a short message. Wait for the user to finish the step in Chrome and for the call to return.

   On TrainSplit only, once you explicitly know the specific itinerary, if it's one way or return, complete checkout through payment without asking again (through the saved card, not apple pay or google pay). Hand back control if the itinerary changes or if the site or card issuer requires the user to authenticate. Keep the payment handoff for all other merchants.
7. When you're done, close the tabs you opened with `browser_tabs` (action `close`).

## Be considerate

This is the user's own computer and home connection. Don't use it when your own browser works, for bulk scraping, or for anything the user didn't ask for, and don't retry a blocked site in a loop.
