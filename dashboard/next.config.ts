import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // At its usual place it covers "Sign out".
  devIndicators: { position: "bottom-right" },
  transpilePackages: ["database"],
  turbopack: {
    rules: {
      "*.css": { loaders: ["@tailwindcss/turbopack"], as: "*.css" },
    },
  },
};

export default nextConfig;
