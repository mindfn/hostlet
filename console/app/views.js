/* Built-ins use the same view records as plugin contributions and temporary tabs. */
'use strict';
const HL_CONVERSATION = registerView({
  id: 'chat', view: 'view.stream', panelView: 'ws.chat', title: 't:hl.pdl.s082', about: 't:hl.pdl.s136', icon: 'chat', group: 'code',
  places: ['main', 'panel'], entry: true,
  mainTitle: function (id) { return hlTopic(id)?.title || HL.topic?.title; },
  badge: function () { return BADGES.hlPanelChat(); }
});
const HL_FILES = registerView({
  id: 'files', view: 'ws.files', title: 't:hl.pdl.s232', about: 't:hl.pdl.s214', icon: 'folder', group: 'code',
  places: ['main', 'panel'], entry: true, enterMain: function () { hlNavCollapseOnce(); }
});
const HL_PREVIEW = registerView({
  id: 'preview', view: 'ws.preview', title: 't:hl.pdl.s233', about: 't:hl.pdl.s114', icon: 'globe', group: 'code',
  places: ['main', 'panel'], entry: true
});
const HL_EXECUTION = registerView({
  id: 'run', view: 'ws.run', title: 't:hl.pdl.s109', about: 't:hl.pdl.s215', icon: 'trace', group: 'code',
  places: ['main', 'panel'], entry: true
});
registerView({
  id: 'overview', view: 'ws.overview', title: 't:hl.pdl.s144', about: 't:hl.pdl.s213', icon: 'home', group: 'code',
  places: ['main', 'panel'], entry: true
});
registerView({ id: 'trajectory', view: 'ws.trajectory', title: 't:hl.pdl.s202', about: 't:hl.pdl.s202', icon: 'trace', group: 'code' });
const HL_TOPIC_LOCAL = registerView({
  id: 'topic:local', view: 'view.topicLocal', title: 't:hl.topicLocal.title', about: 't:hl.topicLocal.about', icon: 'file', group: 'code',
  places: ['main', 'panel'], entry: true, available: function (id) { return hlTopicLocalReady(id); },
  mainTitle: function (id) { return hlTopicLocalTitle(id); },
  panelTitle: function (id) { return hlTopicLocalTitle(id); },
  problem: function (id, archived) { return hlTopicLocalProblem(id, archived); }
}).id;

function hlView(id, place, topicId = HL.topic?.id) {
  const view = VIEW_ENTRIES.get(id);
  return view?.places.includes(place) && (!view.available || view.available(topicId)) ? view : null;
}
function hlViewEntries(place, topicId = HL.topic?.id) {
  return Array.from(VIEW_ENTRIES.values()).filter(function (view) {
    return view.entry && hlView(view.id, place, topicId);
  });
}
function hlViewOpen(id) { return hlEffectiveMain() === id || S.panel === id; }
