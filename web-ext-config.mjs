// Used by `web-ext lint` and `web-ext build` (see package.json scripts).
export default {
  sourceDir: '.',
  artifactsDir: 'dist',
  ignoreFiles: ['tests/**', 'node_modules/**', 'dist/**', 'package.json', 'package-lock.json', 'web-ext-config.mjs', '.gitignore', '.git/**'],
  build: { overwriteDest: true, filename: 'hermeneus-{version}.xpi' },
};
