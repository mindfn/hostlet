// Both hosts of a card use the same draft and source-message lookup.
function draft(mid) { return HLC.draft[mid] || (HLC.draft[mid] = { picked: [], text: '' }); }

export default function () {
  return {
    actions: {
      pick({ card, v }) {
        const source = hlCardOf(hlCardMsg(card));
        if (!source || source.state !== 'pending') return;
        const choice = draft(card);
        const selected = choice.picked.includes(v);
        if (source.multi) {
          choice.picked = selected ? choice.picked.filter((id) => id !== v) : [...choice.picked, v];
        } else {
          choice.picked = selected ? [] : [v];
        }
        render(true);
      },
      send({ card }) {
        const source = hlCardOf(hlCardMsg(card));
        if (!source || source.kind.split('.')[0] === 'approval') return;
        const choice = draft(card);
        const el = document.getElementById('hl-card-' + card);
        const text = (el?.value || choice.text || '').trim();
        if (!choice.picked.length && !text) {
          toast(tc('hl.card.emptyAnswer'));
          return;
        }
        hlCardAnswer(card, source, { picked: choice.picked, ...(text ? { text } : {}) });
      },
      approve({ card, yes, remember, rev }) {
        const choice = draft(card);
        const el = document.getElementById('hl-card-' + card);
        const text = (el?.value || choice.text || '').trim();
        const source = hlCardOf(hlCardMsg(card));
        const approved = yes === true || yes === 'true';
        const picked = approved && source?.options ? choice.picked : undefined;
        const always = approved && (remember === true || remember === 'true');
        if (!source || (rev !== undefined && source.rev !== Number(rev))) { toast(tc('hl.card.changed')); return; }
        const inputs = {};
        if (approved) {
          try {
            for (const item of source.items || []) {
              if (!item.inputs?.length || item.option !== picked?.[0]) continue;
              const fields = cfValues(hlCardForm(card, source.rev, item)), values = {};
              item.inputs.forEach(function (field, index) {
                const raw = fields[String(index)];
                const value = field.format === 'key-value-lines' ? Object.entries(raw).map(([k, v]) => k + '=' + v).join('\n') : raw;
                if (value?.trim()) values[field.path] = value;
                else if (field.required) throw new Error(tc('hl.card.inputRequired', field.label));
              });
              inputs[item.id] = values;
            }
          } catch (error) { hlFail(error); return; }
        }
        hlCardAnswer(card, source, { approved, ...(Object.keys(inputs).length ? { inputs } : {}), ...(always ? { remember: true } : {}), ...(picked ? { picked } : {}), ...(text ? { text } : {}) });
      },
      permission(d) { hlCardAnswer(d.card, d, { picked: [d.option] }); },
      pic(d) {
        dialog({ kind: 'hlMedia', args: { name: d.name, media: { id: 'card:' + d.src, kind: 'image', src: d.src, label: d.name, marks: [], zoom: true } } });
      },
    },
    inputs: {
      type(e) { draft(actionArgs(e.target).card).text = e.target.value; },
    },
  };
}
