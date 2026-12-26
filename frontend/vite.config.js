import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  build: {
    // Vendor splitting (§20 bundle hygiene). Without this every dependency lands
    // in one ~300 KB `index-*.js`, so a one-line change to App.jsx invalidated the
    // cache for react, the router and the icon set as well — on a 4 Mbps
    // institute connection that is a visible multi-second reload.
    //
    // Groups are ordered most-stable first and are deliberate:
    //   react-vendor : react + react-dom + router  (changes only on an upgrade)
    //   icons        : lucide-react                 (hundreds of tiny modules)
    //   realtime     : socket.io / engine.io        (live class pages only)
    //   xlsx           : kept its own chunk; it is dynamically imported by the
    //                    bulk importer, so students/teachers never download it
    //   ui-vendor      : zustand + react-hot-toast  (small, app-wide)
    // Anything else in node_modules falls into `vendor`.
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes('node_modules')) return undefined;
          const p = id.split('node_modules/').pop() || id;

          if (/^(react|react-dom|react-router|react-router-dom|scheduler|use-sync-external-store)\//.test(p)) {
            return 'react-vendor';
          }
          if (/^lucide-react\//.test(p)) return 'icons';
          if (/^(socket\.io-|engine\.io|xmlhttprequest-ssl|ws)\//.test(p)) return 'realtime';
          if (/^xlsx\//.test(p)) return 'xlsx';
          if (/^(zustand|react-hot-toast)\//.test(p)) return 'ui-vendor';
          if (/^axios\//.test(p)) return 'http';
          return 'vendor';
        },
      },
    },
  },
})
