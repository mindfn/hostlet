import type { ExternalPluginContext } from 'hostlet/sdk';

export interface OpsSettings {
  metrics: boolean;
  trace: boolean;
  otlpEndpoint?: string;
}

export type OpsSettingsReader = { readonly current: OpsSettings };

/** Reads the unified plugin configuration each time, so saving through /api/config takes effect without a reload. */
export function opsConfig(ext: ExternalPluginContext): OpsSettingsReader {
  return {
    get current() {
      const endpoint = ext.config.get('otlpEndpoint');
      return {
        metrics: ext.config.get('metrics') === true,
        trace: ext.config.get('trace') === true,
        ...(typeof endpoint === 'string' && endpoint ? { otlpEndpoint: endpoint } : {}),
      };
    },
  };
}
