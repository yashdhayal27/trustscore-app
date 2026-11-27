import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  output: "standalone",
  typescript: {
    ignoreBuildErrors: true,
  },
  reactStrictMode: false,
  // native / wasm packages used by the bill OCR + image-fraud pipeline must stay external
  serverExternalPackages: ["sharp", "tesseract.js"],
  // make sure the OCR language data and wasm core ship inside the standalone build
  outputFileTracingIncludes: {
    "/api/bills/upload": [
      "./node_modules/@tesseract.js-data/eng/**/*",
      "./node_modules/tesseract.js/**/*",
      "./node_modules/tesseract.js-core/**/*",
    ],
  },
};

export default nextConfig;
