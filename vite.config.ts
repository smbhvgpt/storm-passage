import { defineConfig } from 'vite';

// Relative asset paths: the built dist/ folder works from any host or sub-path
// (Netlify, Cloudflare Pages, GitHub Pages /repo-name/, or a plain static server).
export default defineConfig({
  base: './',
  build: { chunkSizeWarningLimit: 1500 },
});
