// Minimal Vite config for the All In Tracker (gtracker) app.
//
// The Firebase SDK is loaded from Google's gstatic CDN (see src/firebase.js)
// rather than installed via npm, so it's marked "external" here — Rollup
// leaves those import statements as plain URL imports in the built output
// instead of trying to fetch and bundle them itself. The browser resolves
// them at runtime exactly like it does today.
export default {
  build: {
    outDir: 'dist',
    rollupOptions: {
      external: (id) => id.startsWith('https://www.gstatic.com/'),
    },
  },
};
