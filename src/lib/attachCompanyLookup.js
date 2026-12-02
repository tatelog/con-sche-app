export function attachCompanyLookup(field, endpoint) {
  if (!field || field.list) return;
  const list = document.createElement('datalist');
  list.id = 'registration-company-options';
  field.after(list);
  field.setAttribute('list', list.id);
  field.autocomplete = 'off';
  let timer, version = 0;
  field.addEventListener('input', event => {
    const current = ++version;
    clearTimeout(timer);
    delete field.dataset.corporateNumber;
    const selected = Array.from(list.options).find(option => option.value === field.value);
    list.replaceChildren();
    if (selected) {
      field.value = selected.dataset.name;
      field.dataset.corporateNumber = selected.dataset.number;
      return;
    }
    const q = field.value.trim();
    if (!q || event.isComposing) return;
    timer = setTimeout(async () => {
      try {
        const res = await fetch(endpoint + '?q=' + encodeURIComponent(q));
        if (!res.ok) return;
        const rows = await res.json();
        if (current !== version || !field.isConnected) return;
        for (const row of rows) {
          const option = document.createElement('option');
          option.value = row.name + '　' + row.address + '　' + row.number;
          option.dataset.name = row.name;
          option.dataset.number = row.number;
          list.append(option);
        }
      } catch { /* 手入力で登録を続けられる */ }
    }, 250);
  });
}
