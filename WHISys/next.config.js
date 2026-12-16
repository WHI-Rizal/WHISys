const path = require('path');

/** @type {import('next').NextConfig} */
const nextConfig = {
  // Penjaga kuota Firestore: pembacaan koleksi dari BROWSER lewat src/lib/fsShim.js (lihat berkas itu).
  // Sisi server (API routes) tidak terpengaruh.
  webpack(config, { isServer }) {
    if (!isServer) {
      config.resolve.alias = { ...(config.resolve.alias || {}), 'firebase/firestore$': path.resolve(__dirname, 'src/lib/fsShim.js') };
    }
    return config;
  },
};

module.exports = nextConfig;
