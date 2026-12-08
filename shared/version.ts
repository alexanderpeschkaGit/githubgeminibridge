/**
 * Single Source of Truth (SSOT) for the Gemini Git Bridge release version.
 *
 * Imported directly by the Cloudflare Edge Worker (/health, /api/release-status)
 * and read/bumped by the Userscript bundler, CI release workflow, local bump CLI,
 * smoke checks, and AI Studio dev console.
 *
 * Sub-package package.json manifests remain static ("0.0.0") so releases only
 * ever bump this single file plus rebuilt distribution bundles.
 */
export const BRIDGE_VERSION = '3.1.15';
