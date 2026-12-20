# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and this project follows [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.1.0] - 2026-12-20

### Added

- Windows host plugin that injects `python/sitecustomize.py` into DSH child Python processes through `PYTHONPATH` and the `PYTHON_0O700_COMPAT` flag.
- Global `os.mkdir(..., 0o700)` compatibility wrapper on Windows that lets new directories inherit parent ACLs.
- Chaining to the next `sitecustomize` on `sys.path`.
- Node + Python regression tests, localized plugin metadata, and an original icon.
