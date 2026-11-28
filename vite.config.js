import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { VitePWA } from "vite-plugin-pwa";

export default defineConfig({
  plugins: [
    react(),
    VitePWA({
      strategies: "injectManifest",
      srcDir: "src",
      filename: "sw.js",
      registerType: "autoUpdate",
      includeAssets: ["fieldmesh.svg"],
      manifest: {
        name: "FieldMesh Field Workspace",
        short_name: "FieldMesh",
        description: "Keep field work moving when the connection drops.",
        theme_color: "#132b25",
        background_color: "#f4f6f2",
        display: "standalone",
        start_url: "/",
        icons: [{ src: "/fieldmesh.svg", sizes: "any", type: "image/svg+xml", purpose: "any" }]
      },
      injectManifest: {
        globPatterns: ["**/*.{js,css,html,svg,woff2}"],
        maximumFileSizeToCacheInBytes: 5 * 1024 * 1024
      }
    })
  ],
  server: {
    proxy: { "/api": "http://localhost:5000" }
  }
});
