import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  transpilePackages: ["database"],
  turbopack: {
    rules: {
      "*.css": { loaders: ["@tailwindcss/turbopack"], as: "*.css" },
    },
  },
};

export default nextConfig;
