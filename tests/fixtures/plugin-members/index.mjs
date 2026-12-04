import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mentions } from 'hostlet/sdk';

export default (home, ext) => ({
  name: ext.id,
  needs: ['members', 'a2a', 'entry', 'notices'],
  start(ctx) {
    const directory = home.path('data', ext.id);
    const file = home.path('data', ext.id, 'deliveries.json');
    mkdirSync(directory, { recursive: true });
    const deliveries = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : [];
    const held = new Map();
    ctx.effect(() => held.forEach((ack) => ack()));
    const receive = (account) => ({ message, credential }) => {
      const previous = deliveries.find((row) => row.account === account && row.messageId === message.id);
      if (previous) return;
      deliveries.push({ account, messageId: message.id, topicId: message.topicId, thread: message.thread, credential });
      writeFileSync(file, JSON.stringify(deliveries));
      if (account === 'east' && message.content.endsWith('[hold-east]')) {
        const { promise, resolve } = Promise.withResolvers();
        held.set(message.id, resolve);
        return promise;
      }
    };
    const identities = ctx.get('members');
    const members = new Map([
      ['east', identities.register(ctx, { namespace: 'east', name: 'East office', handle: 'east', color: { primary: '#395fb6' }, persona: true, receive: receive('east') })],
      ['west', identities.register(ctx, { namespace: 'west', name: 'West office', handle: 'west', color: { primary: '#ad5c74' }, persona: true, suggest: false, needsHandling: false, receive: receive('west') })],
      ['input', identities.register(ctx, { namespace: 'input', name: 'Incoming messages', handle: 'incoming', needsHandling: true, receive: receive('input') })],
    ]);
    const notifier = identities.register(ctx, { name: 'Connector notices', handle: 'account-notices', icon: 'bell', color: { primary: '#438068' } });
    const entry = ctx.get('entry');
    const a2a = ctx.get('a2a');
    ctx.effect(entry.route('GET', '/api/fixture/accounts/deliveries', () =>
      deliveries.map(({ credential: _credential, ...delivery }) => delivery)));
    ctx.effect(entry.route('POST', '/api/fixture/accounts/ack', ({ body: { messageId } }) => {
      held.get(messageId)();
      held.delete(messageId);
    }));
    const decodeAttachments = (items) => Array.isArray(items)
      ? items.map((item) => item && typeof item === 'object' && typeof item.base64 === 'string'
        ? { name: item.name, data: Buffer.from(item.base64, 'base64') }
        : item)
      : items;
    ctx.effect(entry.route('POST', '/api/fixture/accounts/send', ({ body: { account, parse, attachments, ...input } }) => {
      const member = members.get(account);
      if (parse) {
        const candidates = identities.list().filter(({ id }) =>
          id !== member.id && identities.canReceive(id) && a2a.worksIn(input.topicId, id));
        input.targets = mentions.parse(input.content, candidates.map(({ id, handle }) => ({ memberId: id, handle }))).targets;
      }
      return member.send({ ...input, ...(attachments !== undefined ? { attachments: decodeAttachments(attachments) } : {}) });
    }));
    ctx.effect(entry.route('POST', '/api/fixture/accounts/reply', ({ body: { account, using = account, messageId, content, targets, attachments } }) => {
      const record = deliveries.find((row) => row.account === account && row.messageId === messageId);
      return members.get(using).reply({
        credential: record.credential, content, targets,
        ...(attachments !== undefined ? { attachments: decodeAttachments(attachments) } : {}),
      });
    }));
    ctx.effect(entry.route('POST', '/api/fixture/accounts/notice', ({ body }) => {
      const message = notifier.send({ ...body, targets: ['owner'] }).message;
      ctx.get('notices').add({ from: notifier.sender, text: body.content });
      return message;
    }));
  },
});
