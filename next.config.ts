import type { NextConfig } from "next";
import packageJson from "./package.json";

// The Dockerfile passes the release name and commit. A build id that changes with
// every release lets Next reload pages from an older build instead of fetching
// chunks that are gone; without them the package version is used.
const release = (process.env.DATASETUI_RELEASE ?? "").trim();
const commit = (process.env.DATASETUI_COMMIT ?? "").trim();
const buildStamp =
  [release, commit]
    .filter(Boolean)
    .join("-")
    .replace(/[^A-Za-z0-9._-]/g, "-") || packageJson.version;

const nextConfig: NextConfig = {
  typescript: {
    ignoreBuildErrors: true,
  },
  eslint: {
    ignoreDuringBuilds: true,
  },
  transpilePackages: ["three"],
  async rewrites() {
    const apiOrigin = process.env.DATASETUI_API_ORIGIN;
    return apiOrigin
      ? [
          {
            source: "/api/v1/:path*",
            destination: `${apiOrigin}/api/v1/:path*`,
          },
        ]
      : [];
  },
  // Avoid the 200-800ms cold-start cost of barrel-file imports.
  // react-icons re-exports thousands of icon components from /fa, etc.;
  // recharts and @huggingface/hub also have wide entry surfaces.
  experimental: {
    optimizePackageImports: ["react-icons", "recharts", "@huggingface/hub"],
  },
  generateBuildId: () => buildStamp,
  env: {
    NEXT_PUBLIC_DATASETUI_BUILD: buildStamp,
    NEXT_PUBLIC_DATASETUI_RELEASE: release,
  },
};

export default nextConfig;
