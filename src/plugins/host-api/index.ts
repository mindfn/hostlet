import { fileURLToPath } from 'node:url';
import { ArgsError, array, errorText, fillRequestSchema, HttpError, memberInput, object, OperationReceiptError, operationErrorCause, operationErrorText, OWNER_ID } from 'hostlet/sdk';
import type {
  Answered, ApprovalResult, Caller, Card, CardAnswer, CardItem, CardResult, ConsumerOutcome, Entry, FromSchema, Home, InputValues, Message, Op, Plugin, PreparedOp, Schema, Tool,
} from 'hostlet/sdk';
import { APPROVAL_NOTICE_GROUP, signing } from './signing.ts';

type Declared = ReturnType<Entry['ops']>['ops'][number];
/** `grant`: the key the approver was shown, checked again before the step runs. `tellWhen`: what the requester was promised. */
type Step = { op: string; args: unknown; targets?: string[]; subjects?: string[]; grant?: string | null } & Pick<Op, 'tellWhen'>;
const string = { type: 'string' } as const;
const argsObject = { type: 'object', description: '操作的参数，形式与单独调用相同' } as const;
const fill = array(fillRequestSchema);
const invokeInput = object({
  name: string, args: argsObject, fill,
  why: { ...string, description: '要批准时，写一句给人看的理由' },
  replyTo: { type: ['string', 'null'], description: 'replyTo 决定生成的审批卡放在哪个楼（msg_…），省略时按默认；传空字符串或 null 显式落主线' },
  title: { ...string, description: '提供 options 时，概括希望机主决定的事项' },
  options: array(object({
    label: string, detail: string,
    steps: array(object({ name: string, args: argsObject, fill }, ['name'])),
    open: { ...string, description: '此选项全部执行成功后在作答页面打开的 Hostlet 地址，例如 #chat-top_…' },
  }, ['label', 'steps'])),
});

function approvalItem({ op, args, asked, note, inputs }: PreparedOp, caller: Caller, why?: string) {
  const summary = op.approval?.(args, asked, caller) ?? {};
  const hasSummary = [summary.title, summary.target, summary.impact, summary.risk]
    .some((value) => typeof value === 'string' && value.trim());
  const target = summary.target?.trim() || note;
  const impact = summary.impact?.trim();
  const risk = [summary.risk?.trim(), target !== note && note].filter(Boolean).join('\n');
  const fields: NonNullable<CardItem['fields']> = [];
  if (why) fields.push({ label: '理由', value: why });
  if (target) fields.push({ label: '目标', value: target });
  if (impact) fields.push({ label: '影响', value: impact });
  if (risk) fields.push({ label: '风险', value: risk, tone: 'warn' });
  const title = summary.title?.trim() || `执行 ${op.name}`;
  const code = { label: '操作参数（JSON）', text: JSON.stringify(asked, null, 2), ...(!op.approval || !hasSummary ? { open: true } : {}) };
  return { title, fields, code, ...(inputs && { inputs }) };
}

function secretFields(schema: Schema, prefix = ''): string[] {
  return Object.entries(schema.properties ?? {}).flatMap(([key, field]) => {
    const path = prefix + '/' + key.replaceAll('~', '~0').replaceAll('/', '~1');
    return field.secret ? (field.type === 'string' ? [`${path} — ${field.description || key}`] : []) : secretFields(field, path);
  });
}

/** An operation that binds what it acts on always carries its snapshot, `null` when there was nothing to bind to. */
function approvalStep({ op, args, targets, subjects, grant, binding }: PreparedOp): Step {
  return {
    op: op.name, args, ...(targets ? { targets } : {}), ...(subjects ? { subjects } : {}),
    ...(op.grant || op.bind ? { grant: binding ?? grant?.key ?? null } : {}),
    ...(op.tellWhen ? { tellWhen: op.tellWhen } : {}),
  };
}

/** Every step on the card, whichever option it belongs to. */
const allSteps = (card: Card): Step[] =>
  [...(card.data?.steps as Step[] | undefined ?? []), ...Object.values(card.data?.options as Record<string, Step[]> | undefined ?? {}).flat()];

/** One step that wants the result told is enough. An option without steps ran nothing, which nobody declared. */
const tells = (steps: readonly Pick<Op, 'tellWhen'>[], result: ApprovalResult) =>
  !steps.length || steps.some(({ tellWhen }) => !tellWhen || tellWhen.includes(result));

const resultNames: Record<ApprovalResult, string> = { succeeded: '批准并执行成功', failed: '批准但执行失败', rejected: '不批准' };
const results = Object.keys(resultNames) as ApprovalResult[];
/** Which results will not come back, said before the member decides what to do next. Empty when all of them do. */
const untold = (quiet: string[], when = '') => quiet.length
  ? `${when}${quiet.join('、')}时不会叫醒你，结果留在原卡上（机主在卡上写了话时除外）。其他情况会把审批卡结果交回给你。` : '';

/**
 * The host's own operations, for members: what the console does over HTTP is declared once (`entry.op`), and a
 * member reaches the ones meant for it through three tools — which groups there are, what one operation takes,
 * and calling it. The call goes to the same implementation the console's route does, as this member in its topic.
 */
export default function hostApiPlugin(home: Home): Plugin {
  return {
  name: 'host-api',
  title: '宿主接口',
  about: '成员查和改宿主本身的入口：host_apis 看有哪些接口，host_api_info 看一个接口的参数，host_invoke 调。接口和控制台用的是同一份声明。',
  group: '给成员的工具',
  start(ctx) {
    const { sender } = ctx.get('members').register(ctx, { name: '审批', handle: 'approval', icon: 'shieldCheck', color: { primary: '#626f9c' } });
    const entry = ctx.get('entry');
    const members = ctx.get('members');
    const tool = (decl: Tool) => ctx.when('tools', (tools) => tools.register('hostlet', { ...decl, plugin: 'host-api' }));

    // Overrides in the host settings that do not take effect as written are said once, and again when they change.
    const notices = ctx.get('notices');
    const noticeKey = 'host-api.rules';
    const reportOverrides = () => {
      const ignored = entry.overrideProblems();
      if (ignored.length) notices.add({ key: noticeKey, group: APPROVAL_NOTICE_GROUP, from: sender, text: `审批例外里有 ${ignored.length} 条不生效：\n${ignored.join('\n')}` });
      else notices.removeKey(noticeKey);
    };
    reportOverrides();
    ctx.on('config.changed', ({ scope, key }) => { if (scope === 'settings' && (key === undefined || key === 'approval.rules')) reportOverrides(); });

    const reason = (caller: Caller) => {
      const why = typeof caller.why === 'string' ? caller.why.trim() : '';
      if (!why) throw new ArgsError('要人批准的操作要带 why，写一句给人看的理由');
      return why;
    };
    const withdrawHint = '要发新卡取代自己之前还没答的卡时，先用 host_invoke 调 cards.withdraw 撤回旧卡。';
    const receipt = ({ id, parts }: Message) => {
      const card = parts[0] as Card;
      const byOption = card.data!.options as Record<string, Step[]> | undefined;
      const quiet = results.flatMap((result) => {
        if (!byOption || result === 'rejected') return tells(allSteps(card), result) ? [] : [resultNames[result]];
        const silent = card.options!.filter((option) => !tells(byOption[option.id]!, result));
        return silent.length ? [`${silent.map((option) => `「${option.label}」`).join('')}${resultNames[result]}`] : [];
      });
      const back = untold(quiet) || '无论批准还是不批准，都会把审批卡结果交回给你。';
      const follow = quiet.length && ctx.when('plans') ? '执行后还有后续工作的，用 plan_set 声明 waiting，where 填这条消息，执行完会叫醒负责人。' : '';
      return `已提请审批（消息 ${id}）。批准后宿主会自动执行。${back}${follow}可以接着做别的。${withdrawHint}`;
    };
    ctx.when('cards', (cards) => {
      const signer = signing(ctx, home, sender);
      /** One approval card for one prepared step (`data` is kept on it as well); an equal card waiting to be signed instead. */
      const sendApproval = (request: PreparedOp & { caller: Caller }, extra?: Record<string, unknown>): Message | { existing: string } => {
        const { op, caller } = request;
        const member = caller.member!;
        const topicId = caller.topicId!;
        const step = approvalStep(request);
        const why = reason(caller);
        const signed = signer.prepare(request);
        if (signed && 'existing' in signed) return { existing: signed.existing! };
        const { title, ...item } = approvalItem(request, caller, why);
        const { fields } = item;
        if (signed) fields.push({ label: '会签', value: signed.note });
        const standing = request.standing;
        const turnId = signed?.sign.turnId ?? signer.turnOf(topicId, member.id);
        const message = cards.send({
          topicId, from: sender,
          card: {
            kind: 'approval', title, by: member.id,
            items: [item],
            approve: '批准并执行', reject: '不批准',
            ...(standing ? { remember: `以后都允许：${standing.label}` } : {}),
            data: {
              steps: [step],
              ...(standing ? { standing: { ...(standing.key === undefined ? {} : { key: standing.key }), label: standing.label } } : {}),
              ...(signed ? { sign: signed.sign } : {}),
              ...(turnId ? { turnId } : {}),
              ...extra,
            },
            ...(signed ? { quorum: signed.quorum, expiresAt: signed.expiresAt } : {}),
          },
          ...(caller.replyTo !== undefined ? { replyTo: caller.replyTo } : {}),
          ...(signed?.inbox === false ? { inbox: false as const } : {}),
        });
        if (signed) signer.arm();
        ctx.runtime.emit('approval.requested', {
          card: message.id, topicId, op: op.name, args: step.args, by: member.id, ...(turnId ? { turnId } : {}),
        });
        return message;
      };
      ctx.effect(entry.approver((request) => {
        const sent = sendApproval(request);
        if ('existing' in sent) {
          return `同一件事已经有一张待签卡（消息 ${sent.existing}），不另发。要换内容，先用 host_invoke 调 cards.withdraw 撤回它再提请。`;
        }
        return receipt(sent);
      }));
      /** The owner hears what was answered on their words and by whom; what ran is on the card. */
      const consentNotice = (message: Message, answer: CardAnswer, relayer: string) => {
        const card = message.parts[0] as Card;
        const plan = answer.approved && answer.picked?.[0] ? `的方案「${card.options?.find((one) => one.id === answer.picked![0])?.label ?? answer.picked[0]}」` : '';
        notices.add({
          key: `approval.consent:${message.id}`, group: APPROVAL_NOTICE_GROUP, from: sender, open: `chat-${message.topicId}/${message.id}`,
          text: answer.approved ? `已按你的原话批准「${card.title}」${plan}（${relayer} 代办），执行结果见原卡。`
            : `已按你的原话拒绝「${card.title}」（${relayer} 代办），未执行。`,
        });
      };
      const selection = (card: Card, answer: CardAnswer) => {
        const choice = answer.picked?.[0];
        const steps = choice === undefined ? card.data!.steps as Step[] : (card.data!.options as Record<string, Step[]>)[choice]!;
        return { steps, items: card.items!.filter((item) => item.option === choice) };
      };
      const approvedCaller = (message: Message, answer: CardAnswer, member: NonNullable<Caller['member']>, step: Step): Caller => ({
        member, topicId: message.topicId, approved: answer.via === 'quorum' ? `card:${message.id}` : answer.by,
        approvedTargets: step.targets, ...(step.grant === undefined ? {} : { grant: step.grant }),
      });
      const submission = (item: CardItem, inputs?: InputValues) =>
        item.inputs?.length ? { fill: item.inputs, values: inputs?.[item.id] ?? {} } : undefined;
      /** Hands the card back to the requester unless its steps declare that this result need not be, and the owner wrote nothing. */
      const ended = (steps: Step[], answer: CardAnswer, result: ApprovalResult): ConsumerOutcome | undefined =>
        answer.text || tells(steps, result) ? undefined : { tell: false };
      const completeApproval = async ({ message, card, answer }: Answered, inputs?: InputValues) => {
        if (!answer.approved) return ended(allSteps(card), answer, 'rejected');
        const { steps, items } = selection(card, answer);
        if (!steps.length) return { ok: true, text: '未执行任何操作' };
        const member = members.get(card.by!);
        if (!member) return { ok: false, text: '提请的成员已经被移除' };
        for (const [i, step] of steps.entries()) {
          const { op, args } = step;
          // This very operation may switch off the tool server. Retain its journal for the receipt.
          const journal = ctx.when('tools');
          const item = items[i]!;
          const { id } = item;
          let result: CardResult;
          try {
            const caller = { ...approvedCaller(message, answer, member, step), approvalCard: message.id };
            await entry.invoke(op, args, caller, submission(item, inputs));
            result = { ok: true };
          } catch (error) {
            result = { ok: false, text: errorText(error) };
          }
          const outcome = !result.ok
            ? (steps.length === 1 ? result : { ok: false, text: `第 ${i + 1} 步「${items[i]!.title ?? step.op}」失败：${result.text}` })
            : i + 1 === steps.length ? { ok: true, text: steps.length === 1 ? '已执行' : `已完成全部 ${steps.length} 步` } : undefined;
          if (result.ok && outcome && answer.remember && answer.by === OWNER_ID) {
            // Only the key shown on the card and checked just now is kept: nothing is worked out again afterwards.
            const standing = card.data!.standing as { key?: string; label: string } | undefined;
            if (standing) {
              // The step ran either way; failing to keep the permission is said next to its result, not instead of it.
              try {
                entry.remember({ op, ...(standing.key === undefined ? {} : { key: standing.key }), label: standing.label, card: message.id });
                outcome.text = `${outcome.text}，以后${standing.label}不再需要批准（可在宿主设置的「审批例外」里撤回）`;
              } catch (error) {
                outcome.text = `${outcome.text}。以后都允许没有保存：${errorText(error)}，下次仍需批准`;
              }
            }
          }
          // A step may run for hours: what it did goes to the cards service there is now, not the one that approved it.
          const written = (ctx.when('cards') ?? cards).report(message.id, { results: { [id]: result }, outcome });
          if (outcome) signer.settled(written, outcome.ok ? outcome.text ?? '已执行' : `失败：${outcome.text}`);
          if (!result.ok) return ended(steps, answer, 'failed');
          const how = answer.via === 'quorum'
            ? `经 ${(answer.signs ?? []).filter((one) => one.approved).map((one) => members.get(one.by)?.name ?? one.by).join('、')} 会签`
            : '经批准';
          journal?.recordEvent('approval', `${member.name} 提请的 ${op} ${how}执行了（审批卡 ${message.id}）`);
        }
        return ended(steps, answer, 'succeeded');
      };
      ctx.on('card.answering', ({ message, answer, accept, acceptInputs, refuse }) => {
        if (message.from.kind !== sender.kind || message.from.id !== sender.id) return;
        // The owner's words relayed by a member answer like a click, except where named signers require an explicit card decision.
        if (answer.via === 'consent') {
          const card = message.parts[0] as Card;
          const steps = answer.approved ? selection(card, answer).steps : allSteps(card);
          for (const step of steps) {
            const op = entry.ops().ops.find((one) => one.name === step.op);
            if (op?.signers) { refuse?.(`${op.name} 指定了签名人，不能凭原话作答，请机主在卡上处理`); return; }
          }
          consentNotice(message, answer, members.get(answer.relayedBy ?? '')?.name ?? answer.relayedBy ?? '成员');
        }
        if (acceptInputs) {
          acceptInputs(ctx, (inputs) => {
            const card = message.parts[0] as Card;
            const member = members.get(card.by!);
            if (!member?.enabled) throw new HttpError(409, '提请的成员已停用或移除');
            const { steps, items } = selection(card, answer);
            for (const [i, step] of steps.entries()) {
              entry.prepare(step.op, step.args, approvedCaller(message, answer, member, step), submission(items[i]!, inputs));
            }
            return (answered) => completeApproval(answered, inputs);
          });
          return;
        }
        const refused = answer.via === 'quorum' ? signer.refusal(message, answer) : undefined;
        if (refused && refuse) refuse(refused);
        else accept(completeApproval);
      });
    });

    /** What a member can call, by group, in the order declared. */
    const open = (topicId: string) => {
      const { groups, ops } = entry.ops(topicId);
      return groups.map((group) => ({ ...group, ops: ops.filter((op) => op.agent && op.name.startsWith(`${group.name}.`)) })).filter((group) => group.ops.length);
    };
    /** The operation by its full name, when a member can call it; when it cannot, why, and what there is instead. */
    const find = (name: string, topicId: string): Declared => {
      const groups = open(topicId);
      const found = groups.flatMap((group) => group.ops).find((op) => op.name === name);
      if (found) return found;
      const group = groups.find((one) => one.name === name.split('.')[0]);
      const closed = entry.ops(topicId).ops.some((op) => op.name === name);
      throw new Error(`${closed ? `${name} 不给成员直接调：请人在控制台里做` : `没有 ${name}`}。${group ? `${group.name} 这一组有：${group.ops.map((op) => op.name).join('、')}` : `名字是 组.接口（比如 host.restart），有这些组：${groups.map((one) => one.name).join('、')}`}`);
    };
    /** The one line a caller needs before trying: which fields must be given (or one of which branches). */
    const requiredHint = (op: Declared) => {
      const schema = op.input;
      const names = schema.required ?? [];
      const branches = schema.anyOf?.map((branch) => branch.required ?? []).filter((required) => required.length);
      const text = names.length
        ? names.join('、')
        : branches?.length ? branches.map((required) => required.length > 1 ? `[${required.join('、')}]` : required[0]).join(' 或 ') : '';
      return text ? `（必填：${text}）` : '';
    };
    const alsoTool = (op: Declared) => (op.tool ? `它也是工具：${op.tool.server} 组的 ${op.tool.name}，直接调那个就行。` : '');
    const approvalMark = (op: Declared) => op.agent === 'approve' ? (entry.signPolicy(op.name) ? '（要批准，可由成员会签）' : '（要批准）') : '';
    /** What a member needs to call one: its arguments as a member gives them (the topic it is done to is the member's own). */
    const describe = (op: Declared) => {
      const sign = entry.signPolicy(op.name);
      return [
        `${op.name} — ${op.about}`,
        op.agent === 'approve' ? '要批准。调 host_invoke 时带上 why，写一句给人看的理由。' : '',
        sign ? `机主可随时决定；机主一段时间没处理时，宿主会邀请 ${sign.members} 位其他模型系列的成员会签。` : '',
        untold(results.filter((result) => !tells([op], result)).map((result) => resultNames[result]), '经审批执行时，'),
        `参数（JSON Schema）：${JSON.stringify(memberInput(op.input, op))}`,
        ...secretFields(op.input).map((field) => `可用 fill 请机主补填密钥：${field}`),
        `控制台调的是：${op.http.join(' ')}`, alsoTool(op),
      ].filter(Boolean).join('\n');
    };

    tool({
      name: 'host_apis', eager: true,
      description: '宿主自己有哪些接口可以调（查和改宿主本身和主题：现状、重启、插件、配置项、主题树……）。不带参数：每一组的用途和组里的接口名；带 group：这一组每个接口是干什么的。然后用 host_api_info 看参数，host_invoke 调。',
      input: object({ group: { type: 'string', description: '组名，比如 host' } }),
      run({ group }: { group?: string }, { topicId }) {
        const groups = open(topicId);
        if (group === undefined) return groups.map((one) => `${one.name} — ${one.about}\n  ${one.ops.map((op) => `${op.name.slice(one.name.length + 1)}${approvalMark(op)}`).join(' · ')}`).join('\n') || '（现在没有给成员的接口）';
        const found = groups.find((one) => one.name === group);
        if (!found) throw new Error(`没有 ${group} 这一组，有：${groups.map((one) => one.name).join('、')}`);
        return `${found.name} — ${found.about}\n${found.ops.map((op) => `- ${op.name}${approvalMark(op)}：${op.about}${op.tool ? `（也是工具 ${op.tool.name}）` : ''}${requiredHint(op)}`).join('\n')}`;
      },
    });
    tool({
      name: 'host_api_info', eager: true,
      description: '一个宿主接口的完整说明和参数。name 是 组.接口，比如 host.restart。',
      input: object({ name: { type: 'string' } }, ['name']),
      run: ({ name }: { name: string }, { topicId }) => describe(find(name, topicId)),
    });
    tool({
      name: 'host_invoke', eager: true,
      description: `调一个宿主接口时传 name 和 args，要批准时带 why。机主补填的文本或密钥用 fill: [{path, label?, description?, required?}]，如 /env。只填已知 args，机主在卡上补全后批准。方案用 title、why 和 options，每个选项的 steps 可各带 fill，空步骤表示保留原样。生成审批卡时，replyTo 决定放在哪个楼，省略时按默认（楼内回合当场发出跟当前楼，主线回合落主线）；传空字符串或 null 显式落主线。用 host_apis 查操作，用 host_api_info 查参数。调用始终沿用你在当前主题的身份。${withdrawHint}`,
      input: invokeInput,
      async run(input: FromSchema<typeof invokeInput>, caller) {
        const { name, args, fill, why, replyTo, title, options } = input;
        if (options !== undefined) {
          if (name !== undefined || args !== undefined || fill !== undefined) throw new ArgsError('提请方案用 options，字段声明随具体步骤填写');
          if (!title?.trim() || !options.length) throw new ArgsError('提请方案需要标题（title）和选项（options）');
          const requester = { ...caller, why, ...(replyTo !== undefined ? { replyTo } : {}) };
          const body = reason(requester);
          if (!options.some((option) => option.steps.length)) throw new ArgsError('至少一个选项需要有操作');
          if (!ctx.when('cards')) throw new ArgsError('请先启用卡片插件');
          const declaredOps = entry.ops(caller.topicId).ops;
          for (const { steps } of options) {
            for (const step of steps) {
              const found = declaredOps.find((one) => one.name === step.name);
              if (found?.agent && found.signers) throw new ArgsError(`${step.name} 指定了签名人，请单独提请`);
            }
          }
          const resolvedOptions: { id: string; label: string; detail?: string; open?: string; steps: typeof options[number]['steps']; finishers: (() => PreparedOp)[] }[] = [];
          for (const [index, { label, detail, steps, open }] of options.entries()) {
            const id = String(index + 1);
            const finishers: (() => PreparedOp)[] = [];
            for (const step of steps) {
              finishers.push(await entry.resolve(step.name, step.args, requester, { fill: step.fill }));
            }
            resolvedOptions.push({ id, label, detail, open, steps, finishers });
          }
          const cards = ctx.when('cards');
          if (!cards) throw new ArgsError('请先启用卡片插件');
          const stepsByOption: Record<string, Step[]> = {};
          const items: Omit<CardItem, 'id' | 'result'>[] = [];
          const offered = resolvedOptions.map(({ id, label, detail, open, steps, finishers }) => {
            stepsByOption[id] = finishers.map((finish, stepIndex) => {
              const prepared = finish();
              if (prepared.op.signers) throw new ArgsError(`${steps[stepIndex]!.name} 指定了签名人，请单独提请`);
              items.push({ ...approvalItem(prepared, requester), option: id });
              return approvalStep(prepared);
            });
            return { id, label, detail, open: steps.length ? open : undefined };
          });
          const message = cards.send({
            topicId: caller.topicId, from: sender,
            card: { kind: 'approval', title, by: caller.member.id, body, options: offered, items, data: { options: stepsByOption } },
            ...(replyTo !== undefined ? { replyTo } : {}),
          });
          return receipt(message);
        }
        if (!name) throw new ArgsError('缺少 name');
        try {
          return await entry.say(name, args ?? {}, { ...caller, why, ...(replyTo !== undefined ? { replyTo } : {}) }, { fill });
        } catch (error) {
          // Said so that it need not ask again: no such name, what there is; wrong arguments, what it takes. Anything
          // else (not for members, cannot be done now) is said by whoever refused.
          const op = entry.ops(caller.topicId).ops.find((one) => one.name === name);
          const original = operationErrorCause(error);
          if (!op && original instanceof HttpError && original.status === 404) find(name, caller.topicId);
          if (op && original instanceof ArgsError) {
            const diagnosed = new Error(`${operationErrorText(original)}\n${describe(op)}`);
            throw error instanceof OperationReceiptError ? new OperationReceiptError(diagnosed, error.suffix) : diagnosed;
          }
          throw error;
        }
      },
    });

    // Skills that ship with the host interface (host-ops, hostlet-plugin-dev, host-self-sense) and go with it.
    ctx.when('skills', (skills) => skills.registerDir(fileURLToPath(new URL('./skills', import.meta.url))));
  },
  };
}
