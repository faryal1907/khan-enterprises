import type { NextConfig } from "next";
import { execSync } from "child_process";

// Every deployment must name its own API, so one instance never talks to another's.
if (process.env.VERCEL && !process.env.NEXT_PUBLIC_API_URL) {
  throw new Error("NEXT_PUBLIC_API_URL is not set for this Vercel project.");
}

// Generate service worker with embedded Firebase config
try {
  execSync('node scripts/generate-sw.js', { cwd: __dirname, stdio: 'inherit' });
} catch (error) {
  console.warn('Failed to generate service worker:', error);
}

const nextConfig: NextConfig = {
  /* config options here */
};

export default nextConfig;
