// Both hosts of a card use the same draft and source-message lookup.
export default function (ui) {
  const draft = (mid) => ui.cards.draft(mid);
  return {
    actions: {
      pick({ card, v }) {
        const source = ui.cards.of(ui.cards.msg(card));
        if (!source || source.state !== 'pending') return;
        const choice = draft(card);
        const selected = choice.picked.includes(v);
        if (source.multi) {
          choice.picked = selected ? choice.picked.filter((id) => id !== v) : [...choice.picked, v];
        } else {
          choice.picked = selected ? [] : [v];
        }
        ui.render();
      },
      send({ card }) {
        const source = ui.cards.of(ui.cards.msg(card));
        if (!source || source.kind.split('.')[0] === 'approval') return;
        const choice = draft(card);
        const el = document.getElementById('hl-card-' + card);
        const text = (el?.value || choice.text || '').trim();
        if (!choice.picked.length && !text) {
          ui.toast(ui.tc('hl.card.emptyAnswer'));
          return;
        }
        ui.cards.answer(card, source, { picked: choice.picked, ...(text ? { text } : {}) });
      },
      approve({ card, yes, remember, rev }) {
        const choice = draft(card);
        const el = document.getElementById('hl-card-' + card);
        const text = (el?.value || choice.text || '').trim();
        const source = ui.cards.of(ui.cards.msg(card));
        const approved = yes === true || yes === 'true';
        const picked = approved && source?.options ? choice.picked : undefined;
        const always = approved && (remember === true || remember === 'true');
        if (!source || (rev !== undefined && source.rev !== Number(rev))) { ui.toast(ui.tc('hl.card.changed')); return; }
        const inputs = {};
        if (approved) {
          try {
            for (const item of source.items || []) {
              if (!item.inputs?.length || item.option !== picked?.[0]) continue;
              const fields = ui.config.values(ui.cards.form(card, source.rev, item)), values = {};
              item.inputs.forEach(function (field, index) {
                const raw = fields[String(index)];
                const value = field.format === 'key-value-lines' ? Object.entries(raw).map(([k, v]) => k + '=' + v).join('\n') : raw;
                if (value?.trim()) values[field.path] = value;
                else if (field.required) throw new Error(ui.tc('hl.card.inputRequired', field.label));
              });
              inputs[item.id] = values;
            }
          } catch (error) { ui.fail(error); return; }
        }
        ui.cards.answer(card, source, { approved, ...(Object.keys(inputs).length ? { inputs } : {}), ...(always ? { remember: true } : {}), ...(picked ? { picked } : {}), ...(text ? { text } : {}) });
      },
      permission(d) { ui.cards.answer(d.card, d, { picked: [d.option] }); },
      pic(d) {
        ui.dialog({ kind: 'hlMedia', args: { name: d.name, media: { id: 'card:' + d.src, kind: 'image', src: d.src, label: d.name, marks: [], zoom: true } } });
      },
    },
    inputs: {
      type(e) { draft(ui.cards.actionArgs(e.target).card).text = e.target.value; },
    },
  };
}
