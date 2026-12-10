# XTEN Buyback Tracker

Community tracker of Extended's XTEN buyback. Not affiliated with Extended.

- `index.html` is the page. It reads `data.json`.
- `scripts/update.mjs` refreshes `data.json` from the public Extended explorer.
- `.github/workflows/update.yml` runs the refresh every 10 minutes.
- `index.src.html` plus `build.py` rebuild `index.html` with the current data as its built-in fallback.
- To show a logo next to the title, add a `logo.svg` file here.

Data sources: Extended's issuer disclosures for the daily totals up to Dec 9, 2026, and the buyback account on the Extended explorer after that.
