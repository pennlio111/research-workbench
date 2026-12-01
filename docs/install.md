# Installing and running it

[← README](../README.md) · Install, the Mac app, a zip for testers, and reading it on an iPad.

On a desktop that has never run this, one command:

```bash
git clone https://github.com/pennlio111/research-workbench.git && cd research-workbench
make quickstart
```

It checks what the machine is missing before it spends any time — node and
either `uv` or a Python 3.12 — and tells you about all of it at once, because
being told about node four minutes into building a virtualenv is the version of
this that wastes your afternoon. Then it builds the environment, installs the
frontend, builds the bundle, starts one server on `:8420` and opens the window.
Two or three minutes on a cold machine, most of it npm.

Run it again and it does almost nothing: each step is skipped when it is
already current, and a workbench that is already serving just gets its window
raised. Ctrl+C stops it.

```bash
make quickstart                       # foreground; Ctrl+C stops it
scripts/quickstart.sh --detach        # leave it running; stop it with `make stop`
scripts/quickstart.sh --port 8421     # somewhere else
scripts/quickstart.sh --no-open       # start it, open nothing
```

It deliberately serves the built bundle from a single port rather than running
Vite alongside the API. Two servers are the right shape for editing the
frontend and the wrong one for using the workbench: one origin, one port, one
thing to stop. `make dev` is the other shape, below.

Nothing is required to start — no keys, no accounts. Add a provider in
**Settings → Providers** when you want the model to read anything.

## Sending it to someone to try

```bash
make dist        # build/dist/research-workbench-<version>.zip
```

The zip is built from the last commit, so uncommitted work is not in it. Your
library, PDFs and keys live in `~/.research-workbench`, which is outside the
checkout and never packaged. `scripts/privacy_check.py` then opens the zip and
refuses to ship it if it finds a database, a PDF, any key from your config,
your home path or your e-mail. Testers follow `TESTERS.md` inside the zip. On a Mac they double-click
`Start Workbench.command`, which fetches Node and Python into the folder (no
sudo, nothing system-wide) and opens the app. Linux uses `scripts/install.sh`,
Windows Docker. Then **Try the tutorial** on Home, and add their own key.

## The steps on their own

```bash
make setup          # Python 3.12 venv + backend deps + npm install
make dev            # two servers: API on :8420, Vite on http://localhost:5173
make serve          # one server: builds the bundle, serves everything from :8420
```

If you contribute, `make install-hooks` adds a pre-push check: every file a
push would publish is searched for your keys, home path, e-mail, the terms in
`~/.research-workbench/privacy_terms.txt`, and titles, authors, projects and
ideas from your own library, and a finding stops the push.

`make dev` is the one to use while changing the frontend — Vite reloads, the
API restarts on edit. Everything else is what `make quickstart` runs for you.

Everything lives in `~/.research-workbench/` — one SQLite database, the PDF
store, and `config.json` (chmod 600, holds your keys). Back that folder up and
you have backed up the whole portfolio. Override the location with
`RESEARCH_WORKBENCH_HOME`.

## As a Mac app

```bash
make install-app        # builds Workbench.app and puts it in /Applications
```

It lands in `/Applications`, so the icon is wherever you keep applications —
Launchpad, Spotlight for "Workbench", or Finder → Applications. Drag it to the
Dock or the Desktop if you want it closer; both are aliases to the same bundle.

Double-click it and the workbench opens in its own window — Chrome's app mode
if you have Chrome, your default browser otherwise. It behaves like an app you
already know: closing the window leaves it running, clicking the icon brings
the window back rather than starting a second server, and right-click → Quit
(or ⌘Q) stops the server. The Dock icon means "the workbench is up". Quitting
is a real stop, so a `make dev` you left running in a terminal goes down with
it; `make stop` still does the same thing from the command line.

Behind the icon is `make quickstart`, which is what makes it safe to reach for
on a machine you have not set up: the launcher hands the whole cold start to
the same script the terminal uses, so a missing virtualenv gets built instead
of refused, and a bundle that is merely *stale* — after a `git pull`, say — is
rebuilt rather than served as it was. The alternative was two copies of those
checks drifting apart, and a launcher that could only ever tell you to go open
a terminal. The first launch on a cold checkout says so with an alert and takes
a few minutes; every launch after it is instant.

The bundle's executable is a hundred lines of AppKit (`scripts/app_main.m`),
and that is the whole reason the icon can behave. It was a shell script once,
which is worth knowing if you are ever tempted to go back: a `.app`'s main
executable is expected to run a Cocoa event loop, a shell script has none, so
it never answers the "reopen" Apple Event a Dock click sends and macOS reports
the process as not responding. The script's only way out was to exit — and a
process that has exited has no icon, which is why closing the window used to
look like quitting. The fix was not a longer-lived script but the event loop
the platform was asking for. It still renders nothing; the window is your
browser. What it renders is the *app*.

It is a launcher, not a copy. The bundle points at this checkout and uses its
virtualenv, so `git pull` updates the app and moving the repo breaks it — which
is the right trade for something you are also developing. An app that could
drift from the source it was built from is an app that eventually becomes a
mystery. Rebuild with `make app` after moving anything.

Deliberately not Electron and not a frozen Python: the first would ship a
second browser to render a page your browser already renders, and the second
would mean fighting pymupdf, numpy and scikit-learn's binary wheels forever.
Neither buys anything here.

Launching it while the workbench is already running — from `make dev`, or a
second double-click — opens the window and gets out of the way instead of
fighting for the port. Anything that goes wrong is shown as an alert and
written to `~/.research-workbench/app.log`, because a Finder-launched process
has no terminal to complain to.

`WORKBENCH_PORT` moves it off 8420; `WORKBENCH_BROWSER=default` forces your
default browser; `WORKBENCH_BROWSER=none` runs the server and opens nothing.

---

## Reading it on the iPad

The workbench binds loopback and answers only to the machine it runs on. Two
commands change that:

```bash
make passcode       # asked for once; nothing leaves the machine without it
make remote         # builds the bundle and prints the address to open
```

`make remote` prefers your tailnet, and there are two versions of that:

- **With HTTPS certificates enabled** for the tailnet, it hands the app to
  `tailscale serve` and you get `https://<machine>.<tailnet>.ts.net` — no port,
  nothing bound to the local network at all, and a secure origin, which the
  browser cares about more than it looks. It is one switch, once:
  [admin → DNS → Enable HTTPS](https://login.tailscale.com/admin/dns).
- **Without them**, it binds `0.0.0.0` and prints
  `http://<machine>.<tailnet>.ts.net:8420`, which MagicDNS resolves and which
  works from any network just the same — only over plain http.

Either way it is visible to your own devices and nothing else. If Tailscale
isn't running you get the LAN address, which works on the same Wi-Fi and moves
when the router says so; `make lan` skips Tailscale outright.

A `tailscale serve` config that is already in use is never overwritten — the
script sees it and leaves it alone rather than tearing down whatever else you
had published.

In Safari, **Share → Add to Home Screen**. It gets its own icon and opens
without browser chrome, which is most of the difference between a website you
visit and a thing you reach for.

### The lock

`make remote` refuses to start without a passcode, because the same binding
that lets the iPad in is the one a conference Wi-Fi sees, and this app has no
other door: the library, your marks, and a `PUT /api/config` that takes
provider keys are all behind the same port.

The passcode is held as a PBKDF2 digest and traded once for a cookie that
lasts three months, so the tablet is asked exactly once. Guesses are counted
per address and answered progressively more slowly. Changing the passcode
signs every device out — which is also how you evict a tablet you no longer
have. Settings → Access does all of this from inside the app.

Requests the server can see coming from itself are let straight through, so
`wb` and a browser at `localhost` never meet any of it. "From itself" means
loopback *and* no proxy headers: `tailscale serve` also arrives on loopback,
and trusting it for that would have exempted exactly the traffic the lock is
for.

### What changes on a touchscreen

Below 1080px — every iPad in portrait, and a desktop window dragged narrow —
the rail folds into a drawer and the reader's side panel overlays the page
with a button in the toolbar to put it away. Master/detail views stack instead
of sitting side by side.

Selecting text with a finger marks it: iOS sends no `mouseup` when you drag
selection handles, so the reader watches the selection settle instead. Pinch
zooms the document rather than the interface, which means a figure pinched
open is re-rendered sharp instead of magnified. Hover-only affordances are
simply present at rest, and form controls are 16px so focusing one does not
zoom the page sideways.

Presses answer instantly — a shrink and a darken on anything with an edge, a
background flash on rows — because a finger has no hover to say "this one"
before it commits, so the press itself has to. Long-pressing a control no
longer offers to copy it; long-pressing a paper's title, a DOI or a passage
still does. Scroll indicators are handed back to the system, which draws them
over the content rather than taking 9px of it.

The rail can be pulled out from the left edge and thrown back, following your
thumb the whole way — but only once the app is on the Home Screen. In an
ordinary Safari tab iOS has already spent that gesture on going back, and a
drawer that fights it reads as the app being broken; the button is always
there either way. Links out to arxiv.org open in Safari rather than replacing
the app, which in standalone has no back button to return with.

An iPad with a Magic Keyboard reports a real pointer and gets the desktop
behaviour, hover states and shortcuts included.
