// Native form value with the same avatar, name and handle used by the console's member rows.
export function memberSelect(label, empty) {
  const select = document.createElement('select');
  select.className = 'identity-select';
  select.setAttribute('aria-label', label);
  const button = document.createElement('button');
  button.type = 'button';
  button.append(document.createElement('selectedcontent'));
  select.append(button);
  const setOptions = (members) => {
    select.replaceChildren(button, new Option(empty, ''), ...members.map(({ id, name, handle, avatarPath }) => {
      const option = document.createElement('option');
      option.value = id;
      const row = document.createElement('span');
      row.className = 'identity-choice';
      const avatar = document.createElement(avatarPath ? 'img' : 'span');
      avatar.className = 'identity-choice-avatar';
      if (avatarPath) { avatar.src = avatarPath; avatar.alt = ''; }
      else { avatar.textContent = name.slice(0, 1); avatar.setAttribute('aria-hidden', 'true'); }
      const who = document.createElement('span');
      who.textContent = name;
      const tag = document.createElement('span');
      tag.className = 'identity-choice-handle';
      tag.textContent = '@' + handle;
      row.append(avatar, who, ' ', tag);
      option.append(row);
      return option;
    }));
  };
  setOptions([]);
  return { select, setOptions };
}
