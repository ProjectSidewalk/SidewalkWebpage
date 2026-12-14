# Basemap test archive

`seattle-waterfront.pmtiles` is two tiles (zooms 14 and 15) of Seattle's waterfront, for
`test/e2e/basemap-tiles.spec.js`. It was cut from a city archive the app had built (Protomaps build `20261110`) with
the same `pmtiles` tool the app uses:

```bash
pmtiles extract <city archive> seattle-waterfront.pmtiles \
  --bbox=-122.3445,47.6088,-122.3440,47.6092 --minzoom=14 --maxzoom=15
```

Recut it only if a new tile schema breaks the spec; any spot with streets, water and names will do.

The data is © OpenStreetMap contributors, under the [ODbL](https://opendatacommons.org/licenses/odbl/), packaged by
[Protomaps](https://protomaps.com).
