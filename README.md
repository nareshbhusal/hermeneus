# Hermeneus

A Firefox page translator that replaces TWP. It translates pages in place, one *block* at a
time (so a sentence with a link in it is translated as a sentence), and also translates
hover tooltips, image alt text, placeholders, aria-labels and button labels.

## Install (development)

1. Open `about:debugging#/runtime/this-firefox`
2. **Load Temporary Add-on...** and pick the project's `manifest.json` (no zip needed), or a zip made by `npm run build`.
   A zip must have `manifest.json` at its top level, not inside a folder; zipping the project folder
   by hand gives exactly that mistake.

`npm start` runs Firefox with the extension loaded and reloads it when files change.

Needs Firefox 140 or newer.

## Use

- **Toolbar button:** language, engine, **Translate page** / **Show original**, favourite-language buttons,
  "Always translate this site", "Never offer to translate this site".
- **Mixed-language sites** (YouTube feeds, for example): tick "Always translate this site". It applies whatever language the page is detected as. Text that Firefox's built-in detector is confident is already in your language is skipped locally and never sent to the engine; short or uncertain text is still sent.
- **Pages in another language:** a small card in the top-right corner asks once. *More…* saves an
  always/never rule for the site or the language. Switch it off under *Pages* in the options.
- **Selected text:** a small button appears next to a selection (or it translates at once, or does
  nothing: your choice). The panel has a language picker, **Copy**, and in text fields
  **Replace selection**. The right-click menu and **Alt+Shift+S** do the same.
- **Pointing at text:** hold **Ctrl** over text, an image with alt text, or anything with a
  tooltip to see it translated; hold **Shift** over translated text to see the original.
  Keys are configurable. The page is not changed.
- **Translated-from mark:** a small pill such as `JA` in front of a translated block, so in a mixed feed
  you can see which titles were translated and from what. On YouTube by default; choose every
  site or never in the options. A mark is only made when the text really changed (not just punctuation or case) and the source language
  is believable: a second, local detector agrees with the engine, or the text is long. Where a pill would break the layout (line-clamped titles often use
  such layouts), a short `JA · ` prefix is written into the text instead.
- **YouTube** (all of it switchable under *YouTube* in the options): marks only video titles by
  default, and leaves channel names untranslated. The channel-name rules follow YouTube's current
  markup; an "also never translate these elements" box takes extra CSS selectors if a layout
  slips through. A master switch turns all YouTube-specific behaviour off.
- **Which languages to translate:** under *Which languages to translate*, either exclude languages
  ("don't translate Spanish") or list the only ones to translate. It can be set everywhere, and
  per site (a site entry replaces the global one). Text the local detector recognises is never
  sent; short or unsure text is sent, and the engine's own language guess is applied to the
  result. It applies to pages being translated, not to text you select or point at yourself.
- **Following links:** on the same site, translation continues on the next page.
- **Dictionary:** `word => replacement` lines applied to translated text.
- **Hotkeys:** Alt+T toggle; Alt+Shift+S translate selection; unbound by default: translate to
  favourite 1/2/3 (pressing the same one again shows the original), switch engine. Change any of
  them in the options page.
- **Backup:** download or restore all settings, rules and the dictionary as one JSON file (the
  DeepL key is excluded unless you tick the box).
- **Diagnostics** (options page): shows whether Google's marker format is working or the plain
  fallback is in use, and the last error.

Not included, on purpose: PDF translation, text-to-speech, Firefox for Android.

## Engines

| Engine | Cost | Notes |
|---|---|---|
| Google | free | the same endpoint Google's own web widget uses; unofficial, may change or throttle |
| Bing / Edge | free | the endpoint Edge's built-in translator uses; unofficial |
| DeepL | your key | official API; free keys end in `:fx` |

## How it works

Each block of text is sent as one string with a numbered marker around every text node
(`<a i=0>Click </a><a i=1>here</a>`), and each translated piece is written back to the node it
came from. If a service mangles the markers, that block is retried piece by piece. If Google's
newer endpoint is unavailable, an older plain-text endpoint is used.

## Privacy

Text of pages you translate goes to the engine you pick. Nothing else leaves your browser.

## Development

`npm install && npm test` (jsdom tests against mocked services; no network needed).
`npm run lint` checks the extension, `npm run build` writes `dist/hermeneus-<version>.xpi` (git-ignored).

## Status

0.3.0 is tested against *simulated* Google/Bing/DeepL replies built from the services' known
wire formats, not against the live services.

## Credits

Written by Claude Sonnet 5.5 (Anthropic).
