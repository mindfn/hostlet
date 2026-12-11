import { object } from 'hostlet/sdk';
import type { Plugin } from 'hostlet/sdk';

export default {
  name: 'ask-choice',
  title: '选项卡工具',
  about: '给成员的 ask_choice 工具，在当前主题发一张选项卡。',
  group: '给成员的工具',
  needs: ['cards', 'tools'],
  start(ctx) {
    const cards = ctx.get('cards');
    ctx.effect(ctx.get('tools').register('hostlet', {
      name: 'ask_choice', plugin: ctx.name, eager: true,
      description: '要人在几个做法里选时用它，不要在文字里列 A / B / C 等他打字：发一张选项卡，他在卡上点。title 是一句话，问的是什么；body 是来龙去脉（Markdown）；options 是选项，每个的 label 是短的一句，detail 是它的说明（Markdown，可以有代码、链接），image 是从主题目录起算的图片路径。聊天图片用 attachments/，一次性验收图用 tmp/，长期交付图片用 artifacts/。multi 填 true 是可以选几个。默认他也可以不选、自己写一句；只许在选项里选就把 other 填 false。replyTo 决定放在哪个楼，省略时按默认（楼内回合当场发出跟当前楼，主线回合落主线）；传空字符串或 null 显式落主线。发出就返回，不等他：他答了，这张卡会带着答复交回给你（你会被叫醒），现在接着做别的或结束这一轮。要发新卡取代自己之前还没答的卡时，先用 host_invoke 调 cards.withdraw 撤回旧卡。',
      input: object({
        title: { type: 'string' }, body: { type: 'string' },
        options: { type: 'array', items: object({ label: { type: 'string' }, detail: { type: 'string' }, image: { type: 'string', description: '主题相对路径，比如聊天图片 attachments/chat.png 或一次性验收图 tmp/check.png' } }, ['label']) },
        multi: { type: 'boolean' }, other: { type: 'boolean' },
        replyTo: { type: ['string', 'null'], description: 'replyTo 决定放在哪个楼（msg_…），省略时按默认；传空字符串或 null 显式落主线' },
      }, ['title', 'options']),
      run({ title, body, options, multi, other, replyTo }, caller) {
        const sent = cards.send({
          topicId: caller.topicId, from: { kind: 'member', id: caller.member.id },
          card: { kind: 'choice', title, body, options, multi, other },
          ...(replyTo !== undefined ? { replyTo: replyTo === null ? null : String(replyTo) } : {}),
        });
        return `卡发出去了（${sent.id}）。答了之后这张卡会带着答复交回给你，不用等。`;
      },
    }));
  },
} satisfies Plugin;
