import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // 1. Standalone deployment to drastically cut disk space usage
  output: "standalone",

  // 2. Disable heavy server-side image processing to prevent RAM/CPU crashes on cPanel
  images: {
    unoptimized: true,
  },

  // 3. Keep your custom server actions body limit for base64 uploads
  experimental: {
    serverActions: {
      bodySizeLimit: "10mb",
    },
  },

  // 4. Security headers for all routes
  async headers() {
    return [
      {
        source: "/(.*)",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "X-Frame-Options", value: "SAMEORIGIN" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
        ],
      },
    ];
  },
};

export default nextConfig;