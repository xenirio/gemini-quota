# Makefile for Gemini Quota Status Bar (VS Code Extension)
# Compatible with GNU Make 3.81+ (macOS default)

SHELL := /bin/sh
.DEFAULT_GOAL := help

NODE ?= node
NPM ?= npm
CODE ?= code
GH ?= gh
VSCE ?= npx --yes @vscode/vsce
OVSX ?= npx --yes ovsx

NAME := $(shell $(NODE) -p "require('./package.json').name")
VERSION := $(shell $(NODE) -p "require('./package.json').version")
PUBLISHER := $(shell $(NODE) -p "require('./package.json').publisher")
DIST_DIR := dist
VSIX := $(DIST_DIR)/$(NAME)-$(VERSION).vsix
TAG := v$(VERSION)

# Version bump target for `make bump` (patch | minor | major | x.y.z)
BUMP ?= patch

# Optional: set DRY_RUN=1 to preview release/publish commands without mutating remotes
DRY_RUN ?= 0

.PHONY: help info check hooks build install rebuild clean bump bump-patch bump-minor \
        release publish publish-github publish-marketplace publish-ovsx publish-all \
        _check-clean _check-publisher

help: ## Show this help message
	@echo "Gemini Quota Status Bar ($(NAME) v$(VERSION))"
	@echo ""
	@echo "Usage: make <target> [VAR=value]"
	@echo ""
	@echo "Targets:"
	@awk 'BEGIN {FS = ":.*## "} /^[a-zA-Z0-9_-]+:.*## / {printf "  %-22s %s\n", $$1, $$2}' $(MAKEFILE_LIST)
	@echo ""
	@echo "Variables:"
	@echo "  BUMP=patch|minor|major|x.y.z  Version increment for 'make bump' (default: patch)"
	@echo "  DRY_RUN=1                     Preview release/publish steps without pushing or publishing"
	@echo "  VSCE_PAT=<token>              Personal Access Token for VS Code Marketplace"
	@echo "  OVSX_PAT=<token>              Access Token for Open VSX Registry"

info: ## Print extension metadata and artifact paths
	@echo "Name:      $(NAME)"
	@echo "Publisher: $(PUBLISHER)"
	@echo "Version:   $(VERSION)"
	@echo "Tag:       $(TAG)"
	@echo "VSIX:      $(VSIX)"

check: ## Run JS syntax checks and validate package.json
	@echo "Checking JavaScript syntax..."
	@$(NODE) --check extension.js
	@$(NODE) --check detailsView.js
	@$(NODE) --check scripts/package-vsix.js
	@$(NODE) --check scripts/hook-auto-rebuild.js
	@$(NODE) --check scripts/snapshot-quota.js
	@echo "Validating package.json..."
	@$(NODE) -e "const p = JSON.parse(require('fs').readFileSync('package.json','utf8')); if (!p.name || !p.version || !p.main) { throw new Error('Missing required manifest fields'); }"
	@echo "All checks passed."

hooks: ## Install repository git hooks (.githooks)
	@chmod +x .githooks/commit-msg
	@git config core.hooksPath .githooks
	@echo "Configured git core.hooksPath to .githooks."

build: check ## Validate and package the extension into dist/<name>-<version>.vsix
	@$(NODE) scripts/package-vsix.js

install: build ## Build and install the VSIX into VS Code
	@$(CODE) --install-extension "$(VSIX)" --force
	@echo "Installed $(VSIX). Reload VS Code window if not auto-reloaded."

rebuild: ## Rebuild, install into VS Code, and trigger in-place extension reload
	@$(NODE) scripts/hook-auto-rebuild.js --force

clean: ## Remove generated dist/ artifacts and root .vsix files
	@rm -rf "$(DIST_DIR)" *.vsix
	@echo "Cleaned build artifacts."

bump: ## Bump package.json version (usage: make bump BUMP=patch|minor|major|x.y.z)
	@$(NPM) version "$(BUMP)" --no-git-tag-version
	@echo "Updated package.json version. Remember to update CHANGELOG.md and commit before running 'make release'."

bump-patch: ## Bump patch version in package.json (x.y.Z)
	@$(MAKE) --no-print-directory bump BUMP=patch

bump-minor: ## Bump minor version in package.json (x.Y.0)
	@$(MAKE) --no-print-directory bump BUMP=minor

_check-clean:
	@if [ -n "$$(git status --porcelain)" ]; then \
		echo "Error: working tree is not clean. Commit or stash changes before releasing." >&2; \
		git status --short >&2; \
		exit 1; \
	fi

_check-publisher:
	@if [ -z "$(PUBLISHER)" ] || [ "$(PUBLISHER)" = "local" ]; then \
		echo "Error: package.json \"publisher\" is '$(PUBLISHER)'." >&2; \
		echo "Set a valid Marketplace / Open VSX publisher ID in package.json before publishing." >&2; \
		exit 1; \
	fi

release: _check-clean build ## Tag v<version>, push branch & tag, and create a GitHub Release with VSIX
	@if git rev-parse "$(TAG)" >/dev/null 2>&1; then \
		echo "Error: git tag '$(TAG)' already exists. Bump the version first (e.g. 'make bump BUMP=patch')." >&2; \
		exit 1; \
	fi
	@BRANCH="$$(git rev-parse --abbrev-ref HEAD)"; \
	if [ "$(DRY_RUN)" = "1" ]; then \
		echo "[dry-run] git tag -a $(TAG) -m \"Release $(TAG)\""; \
		echo "[dry-run] git push origin $$BRANCH"; \
		echo "[dry-run] git push origin $(TAG)"; \
		echo "[dry-run] $(GH) release create $(TAG) $(VSIX) --title \"$(NAME) $(TAG)\" --generate-notes"; \
	else \
		git tag -a "$(TAG)" -m "Release $(TAG)" && \
		git push origin "$$BRANCH" && \
		git push origin "$(TAG)" && \
		$(MAKE) publish-github; \
	fi

publish-github: build ## Create (or update) a GitHub Release for v<version> with the VSIX attached
	@command -v $(GH) >/dev/null 2>&1 || { echo "Error: GitHub CLI '$(GH)' not found." >&2; exit 1; }
	@if [ "$(DRY_RUN)" = "1" ]; then \
		echo "[dry-run] $(GH) release create $(TAG) $(VSIX) --title \"$(NAME) $(TAG)\" --generate-notes"; \
	elif $(GH) release view "$(TAG)" >/dev/null 2>&1; then \
		echo "GitHub Release $(TAG) already exists; uploading $(VSIX)..." && \
		$(GH) release upload "$(TAG)" "$(VSIX)" --clobber; \
	else \
		$(GH) release create "$(TAG)" "$(VSIX)" --title "$(NAME) $(TAG)" --generate-notes; \
	fi

publish-marketplace: _check-publisher build ## Publish pre-built VSIX to the VS Code Marketplace
	@if [ "$(DRY_RUN)" = "1" ]; then \
		echo "[dry-run] $(VSCE) publish --packagePath $(VSIX)"; \
	elif [ -n "$$VSCE_PAT" ]; then \
		$(VSCE) publish --packagePath "$(VSIX)" -p "$$VSCE_PAT"; \
	else \
		$(VSCE) publish --packagePath "$(VSIX)"; \
	fi

publish-ovsx: _check-publisher build ## Publish pre-built VSIX to the Open VSX Registry
	@if [ "$(DRY_RUN)" = "1" ]; then \
		echo "[dry-run] $(OVSX) publish $(VSIX)"; \
	elif [ -n "$$OVSX_PAT" ]; then \
		$(OVSX) publish "$(VSIX)" -p "$$OVSX_PAT"; \
	else \
		$(OVSX) publish "$(VSIX)"; \
	fi

publish: ## Bump patch version, build, and publish VSIX to GitHub Releases
	@command -v $(GH) >/dev/null 2>&1 || { echo "Error: GitHub CLI '$(GH)' not found." >&2; exit 1; }
	@if [ "$(DRY_RUN)" = "1" ]; then \
		echo "[dry-run] $(MAKE) --no-print-directory bump-patch"; \
		$(MAKE) --no-print-directory publish-github DRY_RUN=1; \
	else \
		$(MAKE) --no-print-directory bump-patch && \
		$(MAKE) --no-print-directory publish-github; \
	fi

publish-all: publish-github publish-marketplace publish-ovsx ## Publish VSIX to GitHub Releases, VS Code Marketplace, and Open VSX
