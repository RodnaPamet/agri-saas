# 2026-12-08 — the web app is dark unless the person chose otherwise (#3461)

Owner, 2026-12-08: "make the website default to the dark theme regardless of
the phone system theme". Reverses ADR 0002 OD8's "follow the system theme" for
a first visit; «Слънце» and the light theme stay, by explicit choice.

## Design

- Resolution is cookie → `inflect:theme` localStorage (only `setTheme` writes
  it, so it is a real choice) → **dark**. `prefers-color-scheme` is read
  nowhere: not by the pre-paint script, not by `ThemeProvider`.
- **The cookie is renamed** `agrent_theme` → `agrent_theme_v2`. The old
  pre-paint script wrote the cookie on every visit, from the phone's scheme
  when there was no choice, so an existing `agrent_theme=light` cannot be told
  apart from a phone in light mode. The new cookie starts empty everywhere and
  is rebuilt from a real choice or dark; the script expires the old one.
- `themeColor` is the dark page colour alone: a per-scheme pair painted an
  off-white status bar over the dark page on phones in light mode.

## Decisions

- A person who explicitly chose light keeps it (localStorage), on the devices
  where they chose it. Nobody is reset to dark against a choice they made.
- The a11y scans still force each palette they check; only their settle-wait
  now waits for the saved choice or dark.
