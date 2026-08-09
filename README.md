# WebBlurRemover

A browser extension that removes purely cosmetic blur and interaction-blocking overlays from webpages you already have access to — so you can actually see and click things that a stylesheet decided to hide.

If you've ever hit a page where a button is right there, visually, but a transparent `div` is sitting on top of it eating your clicks, this is for that.

## Why this exists

A lot of "locked" or "blurred" content on the web isn't actually protected by anything — it's just CSS. `filter: blur()` on a paragraph, an invisible overlay with a higher z-index than the button underneath it, `pointer-events: none` slapped onto something that should obviously be clickable. None of that is a security boundary; it's a presentation choice, and sometimes it gets in the way of people who are already allowed to be looking at the page (accessibility needs, a site's own broken CSS after an update, a dev who tunnel-visioned on desktop and never tested keyboard/touch users, whatever).

WebBlurRemover draws a hard line around what it will and won't touch. It will remove blur and relax overlays. It will **not** touch logins, paywalls, DRM, CAPTCHAs, or anything gated by the server — if a button is disabled because a form genuinely isn't valid yet, or because you haven't paid, WebBlurRemover leaves it alone and tells you why.

## What it actually does

- Detects `filter`/`backdrop-filter` blur and lets you strip it.
- Runs a real hit-test (`elementsFromPoint`) at your cursor position to figure out whether a click is being swallowed by an invisible overlay sitting on top of a real, clickable element — and if so, relaxes just that overlay, not the whole page.
- Catches `pointer-events: none` on things that look like they should be clickable, whether that property was set directly or inherited from a parent.
- Flags disabled buttons for your review instead of silently enabling them, and tells you when a disabled state looks like it's tied to real form validation or a payment flow.
- Ships a "Click Inspector" debug panel so you can see exactly what got diagnosed on any given click, and a "Fix This Element" picker for one-off manual fixes.
- Remembers the original CSS for everything it touches, so "Restore original page" actually restores it.

None of this happens over the network — everything runs in the content script, against the DOM that's already loaded in your tab.

## Installing it

This isn't on the Chrome Web Store (yet — PRs welcome if you want to help package it), so for now it's a "load unpacked" extension:

1. Clone the repo:
   ```bash
   git clone https://github.com/YOUR-USERNAME/WebBlurRemover-extension.git
   ```
2. Open `chrome://extensions` in Chrome, Edge, or Brave.
3. Turn on **Developer mode** (top right).
4. Click **Load unpacked** and select the cloned folder.
5. Pin the WebBlurRemover icon if you want quick access to it.

## Using it

Click the toolbar icon and you'll get toggles for blur removal and clickability restoration, plus a live list of whatever's been detected on the current page — each with a reason, so you're not guessing why something got flagged. "Restore original page" undoes everything in one click.

For a one-off fix, use **Fix This Element…** — it puts the page into a picking mode, you click the thing that isn't working, and it tells you what was blocking it (and fixes it, if it's safe to).

Turn on the **Click Inspector** toggle if you want to see the full diagnostic on every click as you browse — useful for figuring out *why* something isn't working before you decide to touch it.

Domain rules live in the Options page — you can either exclude specific sites (blacklist mode) or restrict WebBlurRemover to only run on a specific list (whitelist mode).

## How the clickability engine works

There are two genuinely different problems bundled under "make it clickable," so WebBlurRemover uses two different approaches:

**Elements the pointer literally can't reach** — `pointer-events: none`, whether set on the element or inherited from a parent — are found by a background scan and fixed with the smallest possible change: an inline override directly on the element, regardless of where in the ancestor chain the `none` came from.

**Elements blocked by something sitting on top of them** — an invisible overlay, a stray modal backdrop that never got cleaned up — can't be found by scanning styles alone, because from a pure CSS standpoint both the overlay and the real button look perfectly clickable. The only way to know is to actually ask the browser what's under the cursor, which is what `elementsFromPoint()` is for. WebBlurRemover runs this check on `pointerdown`, and if it finds an overlay sitting on a real target, it relaxes *only* that overlay's `pointer-events` before the native `click` event fires — so the click that actually lands is a completely normal browser click, not something synthesized with `.click()`.

Disabled controls are handled more conservatively than either of the above: WebBlurRemover will never auto-enable a `disabled` or `aria-disabled` element. There's no reliable way to tell from the DOM alone whether a disabled button is cosmetic or gating something real, so it always requires an explicit click on "Enable interaction," and even then it only strips the attribute — it can't grant you anything the server hasn't already agreed to.

## What it deliberately does not do

- Bypass logins, paywalls, subscriptions, or any auth flow.
- Defeat DRM or decrypt anything.
- Get around CAPTCHAs or anti-bot checks.
- Touch forms, payment fields, or anything that smells like `checkout`/`billing`/`auth` in its class names.
- Send anything — page content, cookies, DOM data — anywhere. It's local-only.

If you're looking for something to help you access content you're not authorized for, this genuinely isn't it, and I'm not interested in it becoming that.

## Project structure

```
manifest.json     Manifest V3 config
background.js     minimal service worker — just sets storage defaults on install
content.js        the actual engine: detection, hit-testing, fixes, restore
styles.css        highlight/crosshair styling injected into pages
popup.html/js     toolbar popup — toggles, detected-element list
options.html/js   domain whitelist/blacklist settings
```

## Contributing

Issues and PRs welcome. If you're adding a new detection heuristic, please keep the "at least two independent signals before flagging" spirit of the existing overlay detection — false positives that mess with real page UI are worse than a few missed cases.

## License

MIT — see [LICENSE](LICENSE).
