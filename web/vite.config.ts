import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { TanStackRouterVite } from "@tanstack/router-plugin/vite";
import { lingui } from "@lingui/vite-plugin";
import type { Plugin } from "vite";
import {
  EXTRA_PAGES,
  HOME_PAGE,
  pageFileName,
  withHeadTags,
} from "./src/lib/seo";

// Fills the head of index.html and writes a copy per page, so each address has its own title and canonical link.
const seoPages = (): Plugin => ({
  name: "metro-seo-pages",
  transformIndexHtml: {
    order: "pre",
    handler: (html) => withHeadTags(html, HOME_PAGE),
  },
  // After Vite's own plugin has written index.html into the bundle.
  generateBundle: {
    order: "post",
    handler(_, bundle) {
      const index = bundle["index.html"];
      if (index?.type !== "asset")
        this.error("index.html is missing from the build");
      for (const page of EXTRA_PAGES)
        this.emitFile({
          type: "asset",
          fileName: pageFileName(page),
          source: withHeadTags(String(index.source), page),
        });
    },
  },
});

// The API server (repository root, `npm start`) serves `/api/*`.
const api = { "/api": { target: "http://127.0.0.1:8789", changeOrigin: true } };

export default defineConfig({
  plugins: [
    TanStackRouterVite(),
    react({ babel: { plugins: ["@lingui/babel-plugin-lingui-macro"] } }),
    // Compiles the `.po` catalogs on import. The build fails if a Sinhala or
    // Tamil translation is missing or invalid.
    lingui({ failOnMissing: "catalog", failOnCompileError: true }),
    tailwindcss(),
    seoPages(),
  ],
  server: { port: 5173, strictPort: true, proxy: api },
  preview: { port: 5173, strictPort: true, proxy: api },
  test: { include: ["tests/**/*.test.{ts,tsx}"] },
});
