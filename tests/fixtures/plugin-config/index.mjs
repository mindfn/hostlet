import { revision } from './revision.mjs';

export default function (_home, ext) {
  return {
    name: ext.id,
    needs: ['entry'],
    start(ctx) {
      const state = {
        dir: ext.dir,
        version: ext.manifest.version,
        settings: ext.config.all(),
        endpoint: ext.config.get('endpoint'),
        configured: ext.secrets.get('token') === 'test-plugin-token',
        revision,
      };
      ctx.effect(ctx.get('entry').route('GET', '/api/plugins/' + ext.id + '/state', () => state));
      ctx.on('config.changed', ({ scope }) => { if (scope === 'plugin:' + ext.id) ext.reload(); });
    },
  };
}
