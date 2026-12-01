# Research Workbench: install and try it

A local app for reading papers and running research projects. It runs on
your computer, keeps everything in its own folder, and sends nothing anywhere
except to the AI provider you choose.

---

## Install on a Mac (5 minutes, one double-click)

1. **Unzip** the file you were sent (double-click it in Downloads).
2. **Move the folder** somewhere permanent, for example your **Documents**
   folder. The app runs from this folder, so don't leave it in Downloads.
3. **Double-click `Start Workbench.command`** inside the folder.
   - The first time, macOS may say it *cannot be opened because it is from an
     unidentified developer*. Instead, **right-click (or Control-click) the file
     → Open → Open**. You only need to do this once.
4. A Terminal window opens and sets everything up. The first run takes
   **3–5 minutes** and downloads about 150 MB:
   - Node and Python, into the folder's own `.tools/` subfolder. No password
     is needed and nothing else on your Mac is changed.
   - The app's packages.

   When it's done, the app opens in your browser at **http://127.0.0.1:8420**.
5. **Keep that Terminal window open** while you use the app. Closing it, or
   pressing Ctrl+C in it, stops the app.

**Next time**, double-click `Start Workbench.command` again. It opens within
seconds.

> **Optional: a Workbench app in the Dock.** Open Terminal in the folder and
> run `make install-app`. This needs Apple's command-line tools (run
> `xcode-select --install` first if it asks). The app starts and stops the
> server for you.

## Install on Linux

```bash
cd research-workbench-*
./scripts/install.sh
```

Same as the Mac: Node and Python are downloaded into the folder and nothing
is installed system-wide. You need `curl`, which almost every system has.

## Install on Windows

Install **Docker Desktop**, then in the unzipped folder run:

```bash
docker compose up --build
```

Open <http://127.0.0.1:8420>. Your data is kept in a Docker volume and
survives restarts. Ctrl+C stops it. (This also works on Mac and Linux if you
prefer Docker.)

---

## First steps in the app

1. **Take the tour.** On **Home**, press **Try the tutorial**. It loads a
   small made-up project, "teaching a tiny transformer to add". Its Overview
   page has an eight-step walk-through that takes about ten minutes. Delete
   the project when you're done (the last step shows how).
2. **Add your own AI key.** The app comes with **no API key**. Go to
   **Settings → Providers** and paste a key for any of these:
   - **DeepSeek**: cheap and good; get a key at platform.deepseek.com
   - **OpenAI** or **Anthropic**
   - **a local model** (Ollama, LM Studio), which is free and runs on your own computer

   Your key stays on your computer. You pay your provider directly for what
   you use, and each project's Overview shows what it has spent.

   Without a key, everything except the AI features still works: the library,
   reader, highlights, projects, trajectory and Studio board. The AI features
   are summaries, guided reading, *Brainstorm with AI* and stress-tests.
3. **Make it yours.** Start a project from **Home**, then add papers in the
   **Library** by arXiv id, DOI, link or PDF, or import a Zotero library.

## Telling us what you found

Useful to hear about:

- what confused you
- where you got stuck
- what you expected and what happened instead
- anything that broke

Send a screenshot and say which page you were on. If something failed, the
Terminal window shows the details (Docker: `docker compose logs`).

## Problems

| Problem | Fix |
|---|---|
| "unidentified developer" | Right-click `Start Workbench.command` → **Open** → **Open**. |
| "Port 8420 is taken" | The app is probably already running. Open http://127.0.0.1:8420. |
| The Terminal window shows an error | Run `Start Workbench.command` again; it picks up where it stopped. If it keeps failing, send the last lines of the window. |
| The AI features say "no API key" | Add one in **Settings → Providers**. |

## Uninstall

- **Delete the folder.** That removes the app, Node and Python.
- **Delete your data.** It lives in `~/.research-workbench`: your library,
  notes and key. In Finder, press Cmd+Shift+G and paste
  `~/.research-workbench`.
- **Docker:** run `docker compose down -v` instead.

---

*Not needed:* the optional `mcts-trajectory` Claude Code plugin. The app reads
and writes its trajectory files itself; the plugin only matters if you also
log experiments from your own code repos with Claude Code.
