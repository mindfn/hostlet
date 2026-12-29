/* Built-ins use the same view records as plugin contributions and temporary tabs. */
'use strict';
const HL_CONVERSATION = registerView({
  id: 'chat', view: 'view.stream', panelView: 'ws.chat', title: 't:hl.pdl.s082', about: 't:hl.pdl.s136', icon: 'chat', group: 'code',
  places: ['main', 'panel'], entry: true, requireOp: 'topics.get',
  mainTitle: function (id) { return hlTopic(id)?.title || HL.topic?.title; },
  badge: function () { return BADGES.hlPanelChat(); }
});
const HL_EXECUTION = registerView({
  id: 'run', view: 'ws.run', title: 't:hl.pdl.s109', about: 't:hl.pdl.s215', icon: 'trace', group: 'code',
  places: ['main', 'panel'], entry: true, requireOp: 'channel.turns'
});
registerView({
  id: 'overview', view: 'ws.overview', title: 't:hl.pdl.s144', about: 't:hl.pdl.s213', icon: 'home', group: 'code',
  places: ['main', 'panel'], entry: true, requireOp: 'topics.get'
});
registerView({ id: 'trajectory', view: 'ws.trajectory', title: 't:hl.pdl.s202', about: 't:hl.pdl.s202', icon: 'trace', group: 'code' });
const HL_TOPIC_LOCAL = registerView({
  id: 'topic:local', view: 'view.topicLocal', title: 't:hl.topicLocal.title', about: 't:hl.topicLocal.about', icon: 'file', group: 'code',
  places: ['main', 'panel'], entry: true, requireOp: 'topics.get', available: function (id) { return hlTopicLocalReady(id); },
  mainTitle: function (id) { return hlTopicLocalTitle(id); },
  panelTitle: function (id) { return hlTopicLocalTitle(id); },
  problem: function (id, archived) { return hlTopicLocalProblem(id, archived); }
}).id;

/* Why a view cannot be opened on a topic now: the operation it needs (`requireOp`) cannot be done there. One that names
   none shows something of this computer, whatever topic it is opened beside. */
function hlViewCant(id, topicId = HL.topic?.id) {
  const op = VIEW_ENTRIES.get(id)?.requireOp;
  return op ? hlCant(topicId, op) : '';
}
function hlViewFits(view, place, topicId) { return !!view && view.places.includes(place) && (!view.available || view.available(topicId)); }
function hlView(id, place, topicId = HL.topic?.id) {
  if (id && typeof VIEW_ENTRIES_VER !== 'undefined') VIEW_ENTRIES_VER.get(id);
  const view = VIEW_ENTRIES.get(id);
  return hlViewFits(view, place, topicId) && !hlViewCant(id, topicId) ? view : null;
}
/* What a menu of views lists. In an archived topic one that cannot be opened stays, greyed out with the reason
   (hlViewCant). In a topic of another host it is left out: what is open there is up to them. */
function hlViewMenu(place, topicId = HL.topic?.id) {
  const theirs = !!webAway(topicId ?? '');
  if (typeof VIEW_ENTRIES_VER !== 'undefined') VIEW_ENTRIES_VER.struct();
  return Array.from(VIEW_ENTRIES.values()).filter(function (view) {
    return view.entry && hlViewFits(view, place, topicId) && !(theirs && hlViewCant(view.id, topicId));
  });
}
function hlViewEntries(place, topicId = HL.topic?.id) {
  return hlViewMenu(place, topicId).filter(function (view) { return !hlViewCant(view.id, topicId); });
}
function hlViewOpen(id) { return hlEffectiveMain() === id || S.panel === id; }
