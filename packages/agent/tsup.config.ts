import { defineConfig } from 'tsup';

// One install for an outside builder: @linkgate/core is a workspace package that is never published on its own,
// so its code and its types are bundled into this package. Every other dependency stays a dependency.
export default defineConfig({
    entry: { index: 'src/index.ts', cli: 'src/cli.ts' },
    format: ['esm'],
    platform: 'node',
    target: 'node20',
    noExternal: ['@linkgate/core'],
    dts: { entry: { index: 'src/index.ts' }, resolve: [/^@linkgate\/core$/], compilerOptions: { paths: { '@linkgate/core': ['../core/src/index.ts'] } } },
    splitting: true,
    clean: true,
});
