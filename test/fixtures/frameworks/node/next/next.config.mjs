import path from 'path';

export default {
  // The packages are in the folder above.
  turbopack: { root: path.resolve('..') },
  // Or the dev server asks npm whether there is a safer version of Next.js.
  experimental: { agentUpgrade: false },
};
