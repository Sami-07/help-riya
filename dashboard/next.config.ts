import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // At its usual place it covers the sign-out icon.
  devIndicators: { position: "bottom-right" },
  // Without these two, "next dev" writes a notes file into this folder.
  agentRules: false,
  experimental: { agentUpgrade: false },
  transpilePackages: ["database"],
  // `sslrootcert` in DATABASE_URL names it, so the build cannot see that it is needed.
  outputFileTracingIncludes: { "/*": ["../database/prod-ca-2021.crt"] },
  turbopack: {
    rules: {
      "*.css": { loaders: ["@tailwindcss/turbopack"], as: "*.css" },
    },
  },
};

export default nextConfig;
