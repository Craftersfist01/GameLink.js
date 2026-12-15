# Plain HTML example

This example installs GameLink as a local package dependency and loads its IIFE bundle directly. No framework or bundler is required.

From the repository root:

```sh
npm run build
npm install --prefix examples/html --ignore-scripts
cd examples/html
python -m http.server 8080
```

Open http://localhost:8080. The page initializes GameLink, writes a local IndexedDB record and displays it. The example uses only the browser-facing `@gamelink-js/core` package; it does not start or require the optional GameLink backend.

For a real application, use the normal registry installation command instead of the local `file:../..` dependency.
