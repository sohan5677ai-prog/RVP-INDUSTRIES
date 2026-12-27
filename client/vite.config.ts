import path from "node:path";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
  server: {
    // This computer only. Set DEV_LAN=true to open it from a phone on the same
    // network (and on the server too, if you point the phone straight at it).
    host: process.env.DEV_LAN === "true" ? "0.0.0.0" : "localhost",
    port: Number(process.env.PORT) || 5173,
    allowedHosts: process.env.DEV_LAN === "true" ? true : undefined,
    // Which API this dev client talks to. Overridable so a second checkout -
    // or a second agent session - can run its own server on another port
    // without editing a tracked file.
    proxy: {
      "/api": process.env.API_PROXY || "http://localhost:4000",
      "/uploads": process.env.API_PROXY || "http://localhost:4000",
    },
  },
});
