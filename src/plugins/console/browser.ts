import { fileURLToPath } from 'node:url';
import { HttpError, listBrowsers, log, ltext, object, openBrowser } from 'hostlet/sdk';
import type { Browser, ConfigField, Ctx, Disposer, ExternalPluginContext } from 'hostlet/sdk';

const SETTING = 'browser';
const SYSTEM = 'system';
const PATH = '/api/console/browser';

async function discover(): Promise<Map<string, Browser>> {
  const installed = new Map<string, Browser>();
  const htmlPath = fileURLToPath(new URL('../../../console/index.html', import.meta.url));
  const browsers = await listBrowsers(htmlPath).catch((error) => {
    // An installation without a desktop registry can still use its default handler.
    log('console', 'could not list registered browsers', error);
    return [];
  });
  for (const browser of browsers) if (!installed.has(browser.id)) installed.set(browser.id, browser);
  return installed;
}

export function registerBrowserOpening(ctx: Ctx, config: ExternalPluginContext['config']): void {
  const language = ctx.get('i18n');
  ctx.effect(language.register('host', {
    zh: {
      config: { browser_system: '跟随系统' },
      err: { browserUrl: '浏览器地址需要是 HTTP 或 HTTPS。', browserOpen: '打不开浏览器。', browserUnavailable: '这个浏览器已不在可选列表里。' },
    },
    en: {
      config: { browser_system: 'Follow system default' },
      err: { browserUrl: 'A browser address must use HTTP or HTTPS.', browserOpen: 'Could not open the browser.', browserUnavailable: 'This browser is no longer available.' },
    },
  }));
  const entry = ctx.get('entry');
  const systemOption = {
    value: SYSTEM,
    label: { default: '跟随系统', translations: { zh: '跟随系统', en: 'Follow system default' } },
  };
  let disposeDecl: Disposer | undefined;
  let declaredKey = '';
  const browserField = (browsers: Browser[]): ConfigField => ({
    key: SETTING,
    kind: 'select',
    label: { default: '外部链接浏览器', translations: { zh: '外部链接浏览器', en: 'External link browser' } },
    description: {
      default: '从控制台打开站外链接时使用的浏览器。',
      translations: { zh: '从控制台打开站外链接时使用的浏览器。', en: 'Browser used when opening external links from the console.' },
    },
    default: SYSTEM,
    hidden: true, // The local console renders this device-specific preference in General.
    managedBy: 'console.browser_set',
    options: [systemOption, ...browsers.map(({ id, label }) => ({ value: id, label }))],
  });
  const syncDeclaration = (available: Map<string, Browser>) => {
    const browsers = [...available.values()].sort((a, b) => a.label.localeCompare(b.label));
    const nextKey = browsers.map(({ id, label }) => `${id}\0${label}`).join('\n');
    if (disposeDecl && nextKey === declaredKey) return browsers;
    disposeDecl?.();
    disposeDecl = config.declare([browserField(browsers)]);
    declaredKey = nextKey;
    return browsers;
  };
  syncDeclaration(new Map());
  ctx.effect(() => { disposeDecl?.(); disposeDecl = undefined; });

  let catalogue: Promise<Map<string, Browser>> | undefined;
  const discoverAndSync = async () => {
    const available = await discover();
    syncDeclaration(available);
    return available;
  };
  const installed = () => catalogue ??= discoverAndSync();
  ctx.effect(entry.op({
    name: 'console.browser_options', about: '读取本机浏览器选项和当前设置。',
    http: ['POST', PATH + '/options'], localPage: true,
    async run() {
      const available = await (catalogue = discoverAndSync());
      const selected = config.get(SETTING);
      const value = typeof selected === 'string' && available.has(selected) ? selected : SYSTEM;
      const browsers = [...available.values()].sort((a, b) => a.label.localeCompare(b.label));
      return { value, options: [[SYSTEM, language.t('host.config.browser_system')], ...browsers.map(({ id, label }) => [id, label])] };
    },
  }));
  ctx.effect(entry.op({
    name: 'console.browser_set', about: '选择从本机控制台打开站外链接时使用的浏览器。',
    input: object({ browser: { type: 'string' } }, ['browser']),
    http: ['PUT', PATH], localPage: true,
    async run({ browser }) {
      if (browser !== SYSTEM && !(await installed()).has(browser)) {
        throw new HttpError(400, language.t('host.err.browserUnavailable'), undefined, ltext('host.err.browserUnavailable'));
      }
      config.set(SETTING, browser === SYSTEM ? null : browser);
    },
  }));
  ctx.effect(entry.op({
    name: 'console.open_browser',
    about: '从本机控制台在浏览器中打开 HTTP 或 HTTPS 地址。',
    input: object({ url: { type: 'string' } }, ['url']),
    http: ['POST', PATH + '/open'],
    localPage: true,
    maxBody: 16 * 1024,
    async run({ url }) {
      const address = URL.parse(url);
      if (!address || !/^https?:$/.test(address.protocol)) {
        throw new HttpError(400, language.t('host.err.browserUrl'), undefined, ltext('host.err.browserUrl'));
      }
      const choice = config.get(SETTING);
      const browser = typeof choice === 'string' && choice !== SYSTEM ? (await installed()).get(choice) : undefined;
      try {
        await openBrowser(address, browser?.target);
      } catch (error) {
        log('console', 'could not open the browser', (error as NodeJS.ErrnoException).code ?? '');
        throw new HttpError(502, language.t('host.err.browserOpen'), undefined, ltext('host.err.browserOpen'));
      }
    },
  }));
}
