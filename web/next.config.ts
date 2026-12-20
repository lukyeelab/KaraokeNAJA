import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  // IMPORTANT: Do NOT set Cross-Origin-Embedder-Policy: require-corp globally!
  // Global COEP blocks YouTube IFrame MV embeds on /host/[roomCode].
  images: {
    unoptimized: true,
  },
};

export default nextConfig;
