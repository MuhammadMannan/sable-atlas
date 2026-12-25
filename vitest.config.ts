import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [react()],
  test: {
    environment: 'jsdom',
    // Vitest empties stylesheets by default. The contrast test reads this one.
    css: { include: [/packages\/ui\/src\/theme\.css/] },
    include: ['{apps,packages}/*/src/**/*.test.{ts,tsx}'],
  },
});
