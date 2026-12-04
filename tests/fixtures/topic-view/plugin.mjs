const name = 'topic-view-sample';
function badge(props) {
  return '<span class="topic-sample-badge">' + h(props.label) + '</span>';
}
export default {
  name,
  needs: ['console'],
  start(ctx) {
    ctx.effect(ctx.get('console').register(name, {
      components: {
        js: [`PDL_COMPONENTS['plugin:${name}/badge'] = ${badge.toString()};`],
        css: ['.topic-sample-badge { color: var(--accent); font-weight: 600; }'],
      },
    }));
  },
};
