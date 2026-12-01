.PHONY: install-hooks dist docker quickstart setup backend frontend dev build serve remote lan stop passcode icons app install-app clean check test install install-cli install-skill

PY      := .venv/bin/python
UV      := uv
PORT    ?= 8420
UI_PORT ?= 5173

## quickstart: fresh clone to a workbench you are looking at, in one command
quickstart:
	@./scripts/quickstart.sh --port $(PORT)

## setup: create the venv, install backend deps, install frontend deps
setup:
	$(UV) venv --python 3.12 .venv
	$(UV) pip install --python $(PY) -r requirements.txt
	cd frontend && npm install
	@echo ""
	@echo "  Ready. Start everything with:  make dev"
	@echo "  Add your own model API key in Settings → Providers once it is running."

## backend: API server only
backend:
	$(PY) -m uvicorn backend.main:app --reload --port $(PORT)

## frontend: Vite dev server only
frontend:
	cd frontend && npm run dev -- --port $(UI_PORT)

## dev: both servers, Ctrl+C stops both
dev:
	@./scripts/dev.sh $(PORT) $(UI_PORT)

## build: produce the static bundle so the API server can serve the whole app
build:
	cd frontend && npm run build

## serve: single-process mode — build first, then one server on $(PORT)
serve: build
	$(PY) -m uvicorn backend.main:app --port $(PORT)

## remote: serve it to your other devices — tailnet if there is one, LAN if not
remote:
	@PORT=$(PORT) ./scripts/remote.sh

## lan: same, but skip Tailscale and bind the local network directly
lan:
	@PORT=$(PORT) ./scripts/remote.sh --lan

## stop: stop whatever is serving on $(PORT)
stop:
	@PORT=$(PORT) ./scripts/stop.sh

## passcode: set (or clear) the passcode that guards the remote address
passcode:
	@$(PY) scripts/passcode.py

## app: build Workbench.app — double-clickable, and it is the server
app: build
	@./scripts/make_app.sh

## install-app: build it and put it in /Applications
install-app: app
	@rm -rf "/Applications/Workbench.app"
	@cp -R build/Workbench.app /Applications/
	@echo "  installed  /Applications/Workbench.app"
	@echo "  it points at $(CURDIR), so a git pull updates the app"

## icons: redraw the home-screen icons from the mark in the rail
icons:
	@$(PY) scripts/icons.py

## dist: a zip of the committed code for testers — privacy-checked, nothing of yours in it
dist:
	@./scripts/dist.sh

## docker: build the container image testers can run (see TESTERS.md)
docker:
	docker build -t research-workbench .

## install-hooks: look before every push — no key, path, e-mail or library content of yours gets published
install-hooks:
	@ln -sf ../../scripts/hooks/pre-push .git/hooks/pre-push
	@echo "  pre-push  .git/hooks/pre-push -> scripts/hooks/pre-push"

## install-cli: put `wb` on your PATH so any repo can talk to the workbench
install-cli:
	@mkdir -p $(HOME)/.local/bin
	@ln -sf $(CURDIR)/cli/wb.py $(HOME)/.local/bin/wb
	@chmod +x $(CURDIR)/cli/wb.py
	@echo "  linked $(HOME)/.local/bin/wb -> $(CURDIR)/cli/wb.py"
	@case ":$$PATH:" in *":$(HOME)/.local/bin:"*) echo "  already on PATH — try:  wb status" ;; \
	  *) echo "  add to your shell rc:  export PATH=\"\$$HOME/.local/bin:\$$PATH\"" ;; esac

## install-skill: teach Claude Code about the workbench, from any repo
install-skill:
	@mkdir -p $(HOME)/.claude/skills/research-workbench $(HOME)/.claude/commands
	@cp skills/research-workbench/SKILL.md $(HOME)/.claude/skills/research-workbench/SKILL.md
	@cp commands/wb.md $(HOME)/.claude/commands/wb.md
	@echo "  skill    $(HOME)/.claude/skills/research-workbench"
	@echo "  /wb      $(HOME)/.claude/commands/wb.md"

## install: everything that reaches outside this directory
install: install-cli install-skill

## check: types, wiring, and the regression suite
check:
	$(PY) -c "import backend.main; print('backend imports clean')"
	cd frontend && npx tsc --noEmit
	$(PY) -m pytest backend/tests -q

## test: the backend regression suite on its own
test:
	$(PY) -m pytest backend/tests -q

clean:
	rm -rf frontend/dist frontend/node_modules .venv
