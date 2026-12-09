// Live working-day count on the leave form. The server recalculates on submit; this is only a preview.
document.addEventListener('DOMContentLoaded', () => {
  const form = document.querySelector('[data-leave-form]');
  const box = document.querySelector('[data-leave-preview]');
  if (!form || !box) return;

  const field = (name) => form.elements.namedItem(name);
  let timer;

  async function update() {
    const params = new URLSearchParams({
      leaveType: field('leaveType').value,
      startDate: field('startDate').value,
      endDate: field('endDate').value,
    });
    if (!params.get('leaveType') || !params.get('startDate') || !params.get('endDate')) {
      box.hidden = true;
      return;
    }
    try {
      const res = await fetch(`/leave/preview?${params}`, { headers: { Accept: 'application/json' } });
      const data = await res.json();
      box.hidden = false;
      if (!data.ok) {
        box.className = 'alert warn';
        box.textContent = data.message;
        return;
      }
      const days = `${data.workingDays} working day${data.workingDays === 1 ? '' : 's'}`;
      const balance = data.available === null ? '' : ` · ${data.available} available`;
      const hr = data.needsHr ? ' · needs HR approval too' : '';
      const holidays = data.holidays.length ? ` · skips ${data.holidays.join(', ')}` : '';
      box.className = data.enough ? 'alert info' : 'alert bad';
      box.textContent = `${days}${balance}${hr}${holidays}${data.enough ? '' : ' · not enough balance'}`;
    } catch {
      box.hidden = true;
    }
  }

  form.addEventListener('change', () => {
    if (field('startDate').value && !field('endDate').value) field('endDate').value = field('startDate').value;
    clearTimeout(timer);
    timer = setTimeout(update, 150);
  });
  update();
});
