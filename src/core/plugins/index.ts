import { realpathSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Plugin } from '../../runtime/runtime.ts';
import type { Home } from '../home.ts';
import type { ExternalPluginContext } from 'hostlet/sdk';

let reads = 0;
let packageImports: ReturnType<typeof registerHooks> | undefined;
const commonJS = createRequire(import.meta.url);

/** Version the entrypoint and its package-local imports. The SDK and shared dependencies keep their normal URLs. */
function versionPackage(url: URL, dir: string): void {
  packageImports ??= registerHooks({
    resolve(specifier, context, next) {
      if (!context.parentURL?.includes('hostlet-read=')) return next(specifier, context);
      if (specifier === 'hostlet/sdk' || specifier === 'hostlet/adapter-kit') return next(specifier, { ...context, parentURL: import.meta.url });
      const result = next(specifier, context);
      const parent = new URL(context.parentURL);
      const root = parent.searchParams.get('hostlet-root');
      if (!root || !result.url.startsWith(root)) return result;
      const inside = new URL(result.url);
      inside.searchParams.set('hostlet-root', root);
      inside.searchParams.set('hostlet-read', parent.searchParams.get('hostlet-read')!);
      return { ...result, url: inside.href };
    },
  });
  const root = realpathSync(dir) + sep;
  for (const path of Object.keys(commonJS.cache)) if (path.startsWith(root)) delete commonJS.cache[path];
  url.searchParams.set('hostlet-root', pathToFileURL(root).href);
  url.searchParams.set('hostlet-read', String(++reads));
}

/** A package exports a plugin definition or a factory. Every read starts a fresh package module graph. */
export async function readPlugin(file: string, home: Home, ext: ExternalPluginContext): Promise<Plugin> {
  const url = pathToFileURL(file);
  versionPackage(url, ext.dir);
  const made = (await import(url.href)).default as Plugin | ((home: Home, ext: ExternalPluginContext) => Plugin) | undefined;
  const plugin = typeof made === 'function' ? made(home, ext) : made;
  if (typeof plugin?.start !== 'function' || typeof plugin.name !== 'string' || !plugin.name) throw new Error('the default export is not a plugin');
  return plugin;
}
